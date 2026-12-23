use futures_util::{SinkExt, StreamExt};
use rand::Rng;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::{mpsc, Mutex};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{
        client::IntoClientRequest,
        http::HeaderValue,
        protocol::{frame::coding::CloseCode, Message},
    },
};

use crate::config::{full_platform_arch, AppConfig, MAX_PDF_BYTES};
use crate::printers::{is_pdf_magic_valid, list_local_printers, print_pdf_silently, PrinterInfo};
use crate::updater::{check_and_stage_update, sha256_hex, UpdateStatus};
use crate::vault::{clear_credentials, load_credentials, save_credentials, StoredCredentials};

const WS_CLOSE_REVOKED: u16 = 4001;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobUiEvent {
    pub job_id: String,
    pub printer_name: String,
    pub copies: u32,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub ts: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopState {
    pub phase: String, // connecting | pairing | connected | reconnecting | revoked | error
    pub version: String,
    pub broker_url: String,
    pub hostname: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pair_expires_at: Option<i64>,
    pub printers: Vec<PrinterInfo>,
    pub selected_label_printer: Option<String>,
    pub auto_start_enabled: bool,
    pub auto_start_platform_label: String,
    pub recent_jobs: Vec<JobUiEvent>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub update_status: Option<UpdateStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
}

#[derive(Debug)]
pub enum AgentCommand {
    RefreshPrinters,
    SetDefaultPrinter(Option<String>),
    CheckUpdate,
    ReconnectNow,
    Stop,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PairInitResp {
    device_code: String,
    user_code: String,
    expires_in_sec: i64,
    poll_interval_sec: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PairPollApproved {
    status: String,
    agent_id: Option<String>,
    tenant_id: Option<String>,
    label: Option<String>,
    access_token: Option<String>,
    access_token_expires_at: Option<i64>,
    refresh_token: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RefreshResp {
    agent_id: String,
    tenant_id: String,
    label: String,
    access_token: String,
    access_token_expires_at: i64,
    refresh_token: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BrokerPrintJob {
    job_id: String,
    printer_name: String,
    download_url: String,
    sha256: String,
    copies: u32,
    scale_mode: String,
    expires_at: i64,
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn to_ws_url(http_url: &str) -> String {
    let base = http_url.trim_end_matches('/');
    if let Some(rest) = base.strip_prefix("https://") {
        format!("wss://{rest}/ws/agent")
    } else if let Some(rest) = base.strip_prefix("http://") {
        format!("ws://{rest}/ws/agent")
    } else {
        format!("wss://{base}/ws/agent")
    }
}

fn backoff_with_jitter_ms(attempt: u32) -> u64 {
    let base = (1_000_u64.saturating_mul(1_u64 << attempt.min(5))).min(30_000);
    let factor: f64 = rand::thread_rng().gen_range(0.7..=1.3);
    (base as f64 * factor).round() as u64
}

pub struct RuntimeContext {
    pub cfg: AppConfig,
    pub resource_dir: Option<PathBuf>,
    pub state: Arc<Mutex<DesktopState>>,
    pub on_state_change: Arc<dyn Fn(DesktopState) + Send + Sync>,
    pub on_restart_requested: Arc<dyn Fn() + Send + Sync>,
}

impl RuntimeContext {
    pub async fn patch<F>(&self, f: F)
    where
        F: FnOnce(&mut DesktopState),
    {
        let snapshot = {
            let mut st = self.state.lock().await;
            f(&mut st);
            st.clone()
        };
        (self.on_state_change)(snapshot);
    }

    pub async fn upsert_job(&self, ev: JobUiEvent) {
        self.patch(|st| {
            if let Some(existing) = st.recent_jobs.iter_mut().find(|j| j.job_id == ev.job_id) {
                *existing = ev;
            } else {
                st.recent_jobs.insert(0, ev);
                if st.recent_jobs.len() > 10 {
                    st.recent_jobs.truncate(10);
                }
            }
        })
        .await;
    }
}

async fn refresh_tokens(
    http: &reqwest::Client,
    cfg: &AppConfig,
    creds: &StoredCredentials,
) -> Result<StoredCredentials, bool> {
    let url = format!("{}/api/agents/token/refresh", cfg.broker_url);
    let res = http
        .post(&url)
        .json(&serde_json::json!({ "refreshToken": creds.refresh_token }))
        .send()
        .await
        .map_err(|_| false)?;

    let status = res.status().as_u16();
    if status == 401 || status == 403 {
        let _ = clear_credentials(&cfg.data_dir);
        return Err(true); // revoked
    }
    if !res.status().is_success() {
        return Err(false);
    }

    let body: RefreshResp = res.json().await.map_err(|_| false)?;
    let updated = StoredCredentials {
        agent_id: body.agent_id,
        tenant_id: body.tenant_id,
        label: body.label,
        access_token: body.access_token,
        access_token_expires_at: body.access_token_expires_at,
        refresh_token: body.refresh_token,
    };
    let _ = save_credentials(&cfg.data_dir, &updated);
    Ok(updated)
}

async fn run_pairing_flow(
    ctx: &Arc<RuntimeContext>,
    http: &reqwest::Client,
    cmd_rx: &mut mpsc::Receiver<AgentCommand>,
) -> Option<StoredCredentials> {
    let printers = tokio::task::spawn_blocking(list_local_printers)
        .await
        .unwrap_or_default();

    ctx.patch(|st| {
        st.phase = "connecting".to_string();
        st.user_code = None;
        st.pair_expires_at = None;
        st.error_message = None;
        st.printers = printers;
    })
    .await;

    let init_url = format!("{}/api/agents/pair/init", ctx.cfg.broker_url);
    let resp = match http
        .post(&init_url)
        .json(&serde_json::json!({
            "hostname": ctx.cfg.hostname,
            "platform": full_platform_arch(),
            "version": ctx.cfg.version,
        }))
        .send()
        .await
    {
        Ok(r) if r.status().is_success() => r,
        Ok(r) => {
            ctx.patch(|st| {
                st.phase = "error".to_string();
                st.error_message = Some(format!(
                    "Não foi possível conectar ao servidor (HTTP {}).",
                    r.status().as_u16()
                ));
            })
            .await;
            return None;
        }
        Err(e) => {
            ctx.patch(|st| {
                st.phase = "error".to_string();
                st.error_message = Some(format!("Sem conexão com o servidor ({e})."));
            })
            .await;
            return None;
        }
    };

    let init: PairInitResp = match resp.json().await {
        Ok(i) => i,
        Err(e) => {
            ctx.patch(|st| {
                st.phase = "error".to_string();
                st.error_message = Some(format!("Resposta inválida do servidor ({e})."));
            })
            .await;
            return None;
        }
    };

    let expires_at = now_ms() + init.expires_in_sec * 1000;
    ctx.patch(|st| {
        st.phase = "pairing".to_string();
        st.user_code = Some(init.user_code.clone());
        st.pair_expires_at = Some(expires_at);
    })
    .await;

    let poll_url = format!("{}/api/agents/pair/poll", ctx.cfg.broker_url);
    let interval = std::time::Duration::from_secs(init.poll_interval_sec.max(2));

    loop {
        tokio::select! {
            _ = tokio::time::sleep(interval) => {
                if now_ms() > expires_at {
                    ctx.patch(|st| {
                        st.phase = "error".to_string();
                        st.error_message = Some("O código expirou. Clique em \"Gerar novo código\".".to_string());
                    }).await;
                    return None;
                }
                if let Ok(poll_res) = http
                    .post(&poll_url)
                    .json(&serde_json::json!({ "deviceCode": init.device_code }))
                    .send()
                    .await
                {
                    let code = poll_res.status().as_u16();
                    if code == 410 {
                        ctx.patch(|st| {
                            st.phase = "error".to_string();
                            st.error_message = Some("O código expirou. Gere um novo código.".to_string());
                        }).await;
                        return None;
                    }
                    if code == 200 {
                        if let Ok(body) = poll_res.json::<PairPollApproved>().await {
                            if body.status == "approved" {
                                if let (Some(agent_id), Some(tenant_id), Some(label), Some(access_token), Some(exp), Some(refresh_token)) = (
                                    body.agent_id,
                                    body.tenant_id,
                                    body.label,
                                    body.access_token,
                                    body.access_token_expires_at,
                                    body.refresh_token,
                                ) {
                                    let creds = StoredCredentials {
                                        agent_id,
                                        tenant_id,
                                        label,
                                        access_token,
                                        access_token_expires_at: exp,
                                        refresh_token,
                                    };
                                    let _ = save_credentials(&ctx.cfg.data_dir, &creds);
                                    return Some(creds);
                                }
                            }
                        }
                    }
                }
            }
            Some(cmd) = cmd_rx.recv() => {
                match cmd {
                    AgentCommand::RefreshPrinters => {
                        let printers = tokio::task::spawn_blocking(list_local_printers).await.unwrap_or_default();
                        ctx.patch(|st| st.printers = printers).await;
                    }
                    AgentCommand::CheckUpdate => {
                        ctx.patch(|st| {
                            st.update_status = Some(UpdateStatus {
                                state: "checking".to_string(),
                                current_version: ctx.cfg.version.clone(),
                                staged_version: None,
                                last_checked_at: Some(now_ms()),
                                error: None,
                            });
                        }).await;
                        let status = check_and_stage_update(&ctx.cfg).await;
                        ctx.patch(|st| st.update_status = Some(status)).await;
                    }
                    AgentCommand::ReconnectNow | AgentCommand::Stop => {
                        return None;
                    }
                    AgentCommand::SetDefaultPrinter(p) => {
                        ctx.patch(|st| st.selected_label_printer = p).await;
                    }
                }
            }
        }
    }
}

async fn handle_print_job(
    ctx: Arc<RuntimeContext>,
    http: reqwest::Client,
    access_token: String,
    job: BrokerPrintJob,
    ws_tx: mpsc::Sender<String>,
) {
    let report = |status: &str, err: Option<String>| {
        let msg = serde_json::json!({
            "type": "job.status",
            "jobId": job.job_id,
            "status": status,
            "error": err,
        })
        .to_string();
        let tx = ws_tx.clone();
        async move {
            let _ = tx.send(msg).await;
        }
    };

    if now_ms() > job.expires_at {
        report("failed", Some("Job expirado antes da execução".to_string())).await;
        return;
    }

    report("downloading", None).await;
    ctx.upsert_job(JobUiEvent {
        job_id: job.job_id.clone(),
        printer_name: job.printer_name.clone(),
        copies: job.copies,
        status: "downloading".to_string(),
        error: None,
        ts: now_ms(),
    })
    .await;

    let download_result = http
        .get(&job.download_url)
        .bearer_auth(&access_token)
        .send()
        .await;

    let pdf_bytes = match download_result {
        Ok(res) if res.status().is_success() => match res.bytes().await {
            Ok(b) => b.to_vec(),
            Err(e) => {
                let err = format!("Falha ao baixar PDF: {e}");
                report("failed", Some(err.clone())).await;
                ctx.upsert_job(JobUiEvent {
                    job_id: job.job_id,
                    printer_name: job.printer_name,
                    copies: job.copies,
                    status: "failed".to_string(),
                    error: Some(err),
                    ts: now_ms(),
                })
                .await;
                return;
            }
        },
        Ok(res) => {
            let err = format!("Download recusado (HTTP {})", res.status().as_u16());
            report("failed", Some(err.clone())).await;
            ctx.upsert_job(JobUiEvent {
                job_id: job.job_id,
                printer_name: job.printer_name,
                copies: job.copies,
                status: "failed".to_string(),
                error: Some(err),
                ts: now_ms(),
            })
            .await;
            return;
        }
        Err(e) => {
            let err = format!("Erro de rede ao baixar PDF: {e}");
            report("failed", Some(err.clone())).await;
            ctx.upsert_job(JobUiEvent {
                job_id: job.job_id,
                printer_name: job.printer_name,
                copies: job.copies,
                status: "failed".to_string(),
                error: Some(err),
                ts: now_ms(),
            })
            .await;
            return;
        }
    };

    if pdf_bytes.len() > MAX_PDF_BYTES || !is_pdf_magic_valid(&pdf_bytes) {
        let err = "PDF inválido ou acima do limite permitido.".to_string();
        report("failed", Some(err.clone())).await;
        return;
    }

    if sha256_hex(&pdf_bytes) != job.sha256 {
        let err = "Falha de integridade SHA-256 (impressão bloqueada).".to_string();
        report("failed", Some(err.clone())).await;
        return;
    }

    let temp_path = std::env::temp_dir().join(format!("alo-print-{}.pdf", job.job_id));
    if let Err(e) = std::fs::write(&temp_path, &pdf_bytes) {
        report("failed", Some(format!("Erro ao salvar temp: {e}"))).await;
        return;
    }

    report("printing", None).await;
    ctx.upsert_job(JobUiEvent {
        job_id: job.job_id.clone(),
        printer_name: job.printer_name.clone(),
        copies: job.copies,
        status: "printing".to_string(),
        error: None,
        ts: now_ms(),
    })
    .await;

    let printer_name = job.printer_name.clone();
    let scale_mode = job.scale_mode.clone();
    let dry_run = ctx.cfg.dry_run;
    let res_dir = ctx.resource_dir.clone();
    let temp_for_print = temp_path.clone();

    let print_res = tokio::task::spawn_blocking(move || {
        print_pdf_silently(
            &printer_name,
            &temp_for_print,
            job.copies,
            &scale_mode,
            dry_run,
            res_dir.as_deref(),
        )
    })
    .await;

    // Guaranteed cleanup — zero customer data left on disk
    let _ = std::fs::remove_file(&temp_path);

    match print_res {
        Ok(Ok(())) => {
            report("printed", None).await;
            ctx.upsert_job(JobUiEvent {
                job_id: job.job_id,
                printer_name: job.printer_name,
                copies: job.copies,
                status: "printed".to_string(),
                error: None,
                ts: now_ms(),
            })
            .await;
        }
        Ok(Err(err)) => {
            report("failed", Some(err.clone())).await;
            ctx.upsert_job(JobUiEvent {
                job_id: job.job_id,
                printer_name: job.printer_name,
                copies: job.copies,
                status: "failed".to_string(),
                error: Some(err),
                ts: now_ms(),
            })
            .await;
        }
        Err(e) => {
            let err = format!("Falha interna: {e}");
            report("failed", Some(err.clone())).await;
        }
    }
}

pub async fn run_agent_loop(
    ctx: Arc<RuntimeContext>,
    mut cmd_rx: mpsc::Receiver<AgentCommand>,
) {
    let http = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .unwrap_or_default();

    let mut attempt: u32 = 0;

    loop {
        let mut creds = match load_credentials(&ctx.cfg.data_dir) {
            Some(c) => c,
            None => match run_pairing_flow(&ctx, &http, &mut cmd_rx).await {
                Some(c) => c,
                None => {
                    // Wait until user clicks "Gerar novo código"
                    loop {
                        if let Some(cmd) = cmd_rx.recv().await {
                            match cmd {
                                AgentCommand::ReconnectNow => break,
                                AgentCommand::Stop => return,
                                AgentCommand::RefreshPrinters => {
                                    let printers = tokio::task::spawn_blocking(list_local_printers)
                                        .await
                                        .unwrap_or_default();
                                    ctx.patch(|st| st.printers = printers).await;
                                }
                                AgentCommand::CheckUpdate => {
                                    let st = check_and_stage_update(&ctx.cfg).await;
                                    ctx.patch(|s| s.update_status = Some(st)).await;
                                }
                                AgentCommand::SetDefaultPrinter(p) => {
                                    ctx.patch(|s| s.selected_label_printer = p).await;
                                }
                            }
                        } else {
                            return;
                        }
                    }
                    continue;
                }
            },
        };

        // Proactive access token refresh (< 60s remaining)
        if now_ms() > creds.access_token_expires_at - 60_000 {
            match refresh_tokens(&http, &ctx.cfg, &creds).await {
                Ok(updated) => creds = updated,
                Err(true) => {
                    ctx.patch(|st| {
                        st.phase = "revoked".to_string();
                        st.error_message = Some(
                            "Este computador foi desconectado pelo painel administrativo."
                                .to_string(),
                        );
                    })
                    .await;
                    continue;
                }
                Err(false) => {
                    ctx.patch(|st| st.phase = "reconnecting".to_string()).await;
                    let delay = backoff_with_jitter_ms(attempt);
                    attempt = attempt.saturating_add(1);
                    tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
                    continue;
                }
            }
        }

        let ws_url = to_ws_url(&ctx.cfg.broker_url);
        let mut req = match ws_url.into_client_request() {
            Ok(r) => r,
            Err(_) => {
                tokio::time::sleep(std::time::Duration::from_secs(5)).await;
                continue;
            }
        };
        if let Ok(hdr) = HeaderValue::from_str(&format!("Bearer {}", creds.access_token)) {
            req.headers_mut().insert("Authorization", hdr);
        }

        let ws_stream = match connect_async(req).await {
            Ok((stream, _)) => {
                attempt = 0;
                stream
            }
            Err(tokio_tungstenite::tungstenite::Error::Http(resp)) => {
                let code = resp.status().as_u16();
                if code == 401 {
                    match refresh_tokens(&http, &ctx.cfg, &creds).await {
                        Ok(_) => continue,
                        Err(true) => {
                            ctx.patch(|st| {
                                st.phase = "revoked".to_string();
                                st.error_message = Some(
                                    "Este computador foi desconectado pelo painel administrativo."
                                        .to_string(),
                                );
                            })
                            .await;
                            continue;
                        }
                        Err(false) => {}
                    }
                } else if code == 403 {
                    let _ = clear_credentials(&ctx.cfg.data_dir);
                    ctx.patch(|st| {
                        st.phase = "revoked".to_string();
                        st.error_message = Some(
                            "Acesso revogado pelo painel. Conecte novamente se necessário."
                                .to_string(),
                        );
                    })
                    .await;
                    continue;
                }
                ctx.patch(|st| st.phase = "reconnecting".to_string()).await;
                let delay = backoff_with_jitter_ms(attempt);
                attempt = attempt.saturating_add(1);
                tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
                continue;
            }
            Err(_) => {
                ctx.patch(|st| st.phase = "reconnecting".to_string()).await;
                let delay = backoff_with_jitter_ms(attempt);
                attempt = attempt.saturating_add(1);
                tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
                continue;
            }
        };

        let (mut ws_sink, mut ws_read) = ws_stream.split();
        let (out_tx, mut out_rx) = mpsc::channel::<String>(64);

        let writer_task = tokio::spawn(async move {
            while let Some(txt) = out_rx.recv().await {
                if ws_sink.send(Message::Text(txt.into())).await.is_err() {
                    break;
                }
            }
        });

        let printers = tokio::task::spawn_blocking(list_local_printers)
            .await
            .unwrap_or_default();
        let (selected_printer, current_update_status) = {
            let mut st = ctx.state.lock().await;
            st.phase = "connected".to_string();
            st.label = Some(creds.label.clone());
            st.error_message = None;
            st.printers = printers.clone();
            (st.selected_label_printer.clone(), st.update_status.clone())
        };
        let snapshot = ctx.state.lock().await.clone();
        (ctx.on_state_change)(snapshot);

        let hello = serde_json::json!({
            "type": "agent.hello",
            "version": ctx.cfg.version,
            "hostname": ctx.cfg.hostname,
            "platform": full_platform_arch(),
            "arch": std::env::consts::ARCH,
            "printers": printers,
            "defaultLabelPrinter": selected_printer,
            "updateStatus": current_update_status,
        })
        .to_string();
        let _ = out_tx.send(hello).await;

        let mut last_printers_json = serde_json::to_string(&printers).unwrap_or_default();
        let mut heartbeat = tokio::time::interval(std::time::Duration::from_secs(25));
        let mut printer_tick = tokio::time::interval(std::time::Duration::from_secs(60));
        let mut update_tick = tokio::time::interval(std::time::Duration::from_secs(6 * 60 * 60));
        heartbeat.tick().await;
        printer_tick.tick().await;
        update_tick.tick().await;

        // Initial background update check after short jitter
        let ctx_upd = Arc::clone(&ctx);
        let out_upd = out_tx.clone();
        tokio::spawn(async move {
            let delay_secs = rand::thread_rng().gen_range(15..=40);
            tokio::time::sleep(std::time::Duration::from_secs(delay_secs)).await;
            let st = check_and_stage_update(&ctx_upd.cfg).await;
            ctx_upd.patch(|s| s.update_status = Some(st.clone())).await;
            let msg = serde_json::json!({
                "type": "agent.update_status",
                "updateStatus": st,
            })
            .to_string();
            let _ = out_upd.send(msg).await;
        });

        let mut revoked = false;
        let mut stop_requested = false;

        loop {
            tokio::select! {
                _ = heartbeat.tick() => {
                    let ping = serde_json::json!({ "type": "ping", "ts": now_ms() }).to_string();
                    if out_tx.send(ping).await.is_err() {
                        break;
                    }
                }
                _ = printer_tick.tick() => {
                    let next_printers = tokio::task::spawn_blocking(list_local_printers).await.unwrap_or_default();
                    let next_json = serde_json::to_string(&next_printers).unwrap_or_default();
                    if next_json != last_printers_json {
                        last_printers_json = next_json;
                        let sel = ctx.state.lock().await.selected_label_printer.clone();
                        ctx.patch(|st| st.printers = next_printers.clone()).await;
                        let msg = serde_json::json!({
                            "type": "agent.printers",
                            "printers": next_printers,
                            "defaultLabelPrinter": sel,
                        }).to_string();
                        let _ = out_tx.send(msg).await;
                    }
                }
                _ = update_tick.tick() => {
                    let st = check_and_stage_update(&ctx.cfg).await;
                    ctx.patch(|s| s.update_status = Some(st.clone())).await;
                    let msg = serde_json::json!({ "type": "agent.update_status", "updateStatus": st }).to_string();
                    let _ = out_tx.send(msg).await;
                }
                Some(cmd) = cmd_rx.recv() => {
                    match cmd {
                        AgentCommand::RefreshPrinters => {
                            let next_printers = tokio::task::spawn_blocking(list_local_printers).await.unwrap_or_default();
                            last_printers_json = serde_json::to_string(&next_printers).unwrap_or_default();
                            let sel = ctx.state.lock().await.selected_label_printer.clone();
                            ctx.patch(|st| st.printers = next_printers.clone()).await;
                            let msg = serde_json::json!({
                                "type": "agent.printers",
                                "printers": next_printers,
                                "defaultLabelPrinter": sel,
                            }).to_string();
                            let _ = out_tx.send(msg).await;
                        }
                        AgentCommand::SetDefaultPrinter(printer) => {
                            ctx.patch(|st| st.selected_label_printer = printer.clone()).await;
                            let msg = serde_json::json!({
                                "type": "agent.preferences",
                                "defaultLabelPrinter": printer,
                            }).to_string();
                            let _ = out_tx.send(msg).await;
                        }
                        AgentCommand::CheckUpdate => {
                            ctx.patch(|st| {
                                st.update_status = Some(UpdateStatus {
                                    state: "checking".to_string(),
                                    current_version: ctx.cfg.version.clone(),
                                    staged_version: None,
                                    last_checked_at: Some(now_ms()),
                                    error: None,
                                });
                            }).await;
                            let st = check_and_stage_update(&ctx.cfg).await;
                            ctx.patch(|s| s.update_status = Some(st.clone())).await;
                            let msg = serde_json::json!({ "type": "agent.update_status", "updateStatus": st }).to_string();
                            let _ = out_tx.send(msg).await;
                        }
                        AgentCommand::ReconnectNow => break,
                        AgentCommand::Stop => {
                            stop_requested = true;
                            break;
                        }
                    }
                }
                incoming = ws_read.next() => {
                    match incoming {
                        Some(Ok(Message::Text(text))) => {
                            if let Ok(val) = serde_json::from_str::<serde_json::Value>(&text) {
                                match val.get("type").and_then(|v| v.as_str()) {
                                    Some("print.job") => {
                                        if let Ok(job) = serde_json::from_value::<BrokerPrintJob>(val) {
                                            tokio::spawn(handle_print_job(
                                                Arc::clone(&ctx),
                                                http.clone(),
                                                creds.access_token.clone(),
                                                job,
                                                out_tx.clone(),
                                            ));
                                        }
                                    }
                                    Some("agent.check_update") => {
                                        let ctx_u = Arc::clone(&ctx);
                                        let out_u = out_tx.clone();
                                        tokio::spawn(async move {
                                            let st = check_and_stage_update(&ctx_u.cfg).await;
                                            ctx_u.patch(|s| s.update_status = Some(st.clone())).await;
                                            let msg = serde_json::json!({
                                                "type": "agent.update_status",
                                                "updateStatus": st,
                                            }).to_string();
                                            let _ = out_u.send(msg).await;
                                        });
                                    }
                                    Some("agent.restart") => {
                                        (ctx.on_restart_requested)();
                                        return;
                                    }
                                    Some("agent.revoked") => {
                                        let _ = clear_credentials(&ctx.cfg.data_dir);
                                        revoked = true;
                                        ctx.patch(|st| {
                                            st.phase = "revoked".to_string();
                                            st.error_message = Some(
                                                "Este computador foi desconectado pelo painel administrativo."
                                                    .to_string(),
                                            );
                                        }).await;
                                        break;
                                    }
                                    _ => {}
                                }
                            }
                        }
                        Some(Ok(Message::Close(Some(frame)))) => {
                            if frame.code == CloseCode::Library(WS_CLOSE_REVOKED) {
                                let _ = clear_credentials(&ctx.cfg.data_dir);
                                revoked = true;
                                ctx.patch(|st| {
                                    st.phase = "revoked".to_string();
                                    st.error_message = Some(
                                        "Este computador foi desconectado pelo painel administrativo."
                                            .to_string(),
                                    );
                                }).await;
                            }
                            break;
                        }
                        Some(Ok(_)) => {}
                        _ => break,
                    }
                }
            }
        }

        drop(out_tx);
        let _ = writer_task.await;

        if stop_requested {
            return;
        }

        if revoked {
            continue;
        }

        ctx.patch(|st| st.phase = "reconnecting".to_string()).await;
        let delay = backoff_with_jitter_ms(attempt);
        attempt = attempt.saturating_add(1);
        tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
    }
}
