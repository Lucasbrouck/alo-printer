#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod agent;
mod config;
mod printers;
mod updater;
mod vault;

use agent::{run_agent_loop, AgentCommand, DesktopState, JobUiEvent, RuntimeContext};
use config::{load_settings, platform_label, save_settings, AppConfig, DesktopSettings};
use printers::{create_test_label_pdf, list_local_printers, print_pdf_silently};
use std::sync::Arc;
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, State, WindowEvent,
};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};
use tauri_plugin_opener::OpenerExt;
use tokio::sync::{mpsc, Mutex};
use updater::apply_pending_update_on_startup;
use vault::clear_credentials;

struct AppShared {
    ctx: Arc<RuntimeContext>,
    cmd_tx: mpsc::Sender<AgentCommand>,
}

fn show_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

#[tauri::command]
async fn get_state(shared: State<'_, AppShared>) -> Result<DesktopState, String> {
    Ok(shared.ctx.state.lock().await.clone())
}

#[tauri::command]
async fn copy_code(shared: State<'_, AppShared>) -> Result<bool, String> {
    let code = shared.ctx.state.lock().await.user_code.clone();
    let Some(text) = code else {
        return Ok(false);
    };
    #[cfg(target_os = "windows")]
    {
        use std::io::Write;
        use std::os::windows::process::CommandExt;
        use std::process::{Command, Stdio};
        if let Ok(mut child) = Command::new("clip.exe")
            .creation_flags(0x0800_0000)
            .stdin(Stdio::piped())
            .spawn()
        {
            if let Some(mut stdin) = child.stdin.take() {
                let _ = stdin.write_all(text.as_bytes());
            }
            let _ = child.wait();
            return Ok(true);
        }
    }
    #[cfg(target_os = "macos")]
    {
        use std::io::Write;
        use std::process::{Command, Stdio};
        if let Ok(mut child) = Command::new("pbcopy").stdin(Stdio::piped()).spawn() {
            if let Some(mut stdin) = child.stdin.take() {
                let _ = stdin.write_all(text.as_bytes());
            }
            let _ = child.wait();
            return Ok(true);
        }
    }
    #[cfg(target_os = "linux")]
    {
        use std::io::Write;
        use std::process::{Command, Stdio};
        if let Ok(mut child) = Command::new("xclip")
            .args(["-selection", "clipboard"])
            .stdin(Stdio::piped())
            .spawn()
        {
            if let Some(mut stdin) = child.stdin.take() {
                let _ = stdin.write_all(text.as_bytes());
            }
            let _ = child.wait();
            return Ok(true);
        }
    }
    Ok(false)
}

#[tauri::command]
async fn open_dashboard(app: AppHandle, shared: State<'_, AppShared>) -> Result<(), String> {
    let _ = app.opener().open_url(&shared.ctx.cfg.broker_url, None::<&str>);
    Ok(())
}

#[tauri::command]
async fn refresh_printers(shared: State<'_, AppShared>) -> Result<(), String> {
    let _ = shared.cmd_tx.send(AgentCommand::RefreshPrinters).await;
    Ok(())
}

#[tauri::command]
async fn set_label_printer(
    shared: State<'_, AppShared>,
    printer_name: Option<String>,
) -> Result<(), String> {
    let cleaned = printer_name
        .map(|s| s.trim().chars().take(200).collect::<String>())
        .filter(|s| !s.is_empty());

    let auto_start_enabled = shared.ctx.state.lock().await.auto_start_enabled;
    let _ = save_settings(
        &shared.ctx.cfg,
        &DesktopSettings {
            selected_label_printer: cleaned.clone(),
            auto_start_enabled,
        },
    );
    let _ = shared
        .cmd_tx
        .send(AgentCommand::SetDefaultPrinter(cleaned))
        .await;
    Ok(())
}

#[derive(serde::Serialize)]
struct TestPrintResponse {
    ok: bool,
    error: Option<String>,
}

#[tauri::command]
async fn print_test_label(shared: State<'_, AppShared>) -> Result<TestPrintResponse, String> {
    let target = shared.ctx.state.lock().await.selected_label_printer.clone();
    let Some(printer_name) = target else {
        return Ok(TestPrintResponse {
            ok: false,
            error: Some("Escolha uma impressora de etiquetas na lista acima primeiro.".to_string()),
        });
    };

    let job_id = uuid::Uuid::new_v4().to_string();
    let temp_path = std::env::temp_dir().join(format!("alo-test-{job_id}.pdf"));
    let pdf_bytes = create_test_label_pdf(&printer_name);

    shared
        .ctx
        .upsert_job(JobUiEvent {
            job_id: job_id.clone(),
            printer_name: printer_name.clone(),
            copies: 1,
            status: "printing".to_string(),
            error: None,
            ts: chrono::Utc::now().timestamp_millis(),
        })
        .await;

    if let Err(e) = std::fs::write(&temp_path, &pdf_bytes) {
        return Ok(TestPrintResponse {
            ok: false,
            error: Some(format!("Erro ao gerar etiqueta: {e}")),
        });
    }

    let p_clone = printer_name.clone();
    let t_clone = temp_path.clone();
    let dry_run = shared.ctx.cfg.dry_run;
    let res_dir = shared.ctx.resource_dir.clone();

    let result = tokio::task::spawn_blocking(move || {
        print_pdf_silently(&p_clone, &t_clone, 1, "noscale", dry_run, res_dir.as_deref())
    })
    .await;

    let _ = std::fs::remove_file(&temp_path);

    match result {
        Ok(Ok(())) => {
            shared
                .ctx
                .upsert_job(JobUiEvent {
                    job_id,
                    printer_name,
                    copies: 1,
                    status: "printed".to_string(),
                    error: None,
                    ts: chrono::Utc::now().timestamp_millis(),
                })
                .await;
            Ok(TestPrintResponse {
                ok: true,
                error: None,
            })
        }
        Ok(Err(err)) => {
            shared
                .ctx
                .upsert_job(JobUiEvent {
                    job_id,
                    printer_name,
                    copies: 1,
                    status: "failed".to_string(),
                    error: Some(err.clone()),
                    ts: chrono::Utc::now().timestamp_millis(),
                })
                .await;
            Ok(TestPrintResponse {
                ok: false,
                error: Some(err),
            })
        }
        Err(e) => Ok(TestPrintResponse {
            ok: false,
            error: Some(format!("Erro interno: {e}")),
        }),
    }
}

#[tauri::command]
async fn set_auto_start(
    app: AppHandle,
    shared: State<'_, AppShared>,
    enabled: bool,
) -> Result<bool, String> {
    let autolaunch = app.autolaunch();
    let applied = if enabled {
        autolaunch.enable().is_ok()
    } else {
        autolaunch.disable().is_ok()
    };

    let selected = shared.ctx.state.lock().await.selected_label_printer.clone();
    let _ = save_settings(
        &shared.ctx.cfg,
        &DesktopSettings {
            selected_label_printer: selected,
            auto_start_enabled: enabled,
        },
    );
    shared.ctx.patch(|st| st.auto_start_enabled = enabled).await;
    Ok(applied)
}

#[tauri::command]
fn minimize_to_tray(app: AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.hide();
    }
}

#[tauri::command]
async fn check_update(shared: State<'_, AppShared>) -> Result<(), String> {
    let _ = shared.cmd_tx.send(AgentCommand::CheckUpdate).await;
    Ok(())
}

#[tauri::command]
fn restart_now(app: AppHandle) {
    app.restart();
}

#[tauri::command]
async fn unpair_device(shared: State<'_, AppShared>) -> Result<(), String> {
    let _ = clear_credentials(&shared.ctx.cfg.data_dir);
    shared.ctx.patch(|st| {
        st.recent_jobs.clear();
        st.label = None;
    }).await;
    let _ = shared.cmd_tx.send(AgentCommand::ReconnectNow).await;
    Ok(())
}

#[tauri::command]
async fn request_new_code(shared: State<'_, AppShared>) -> Result<(), String> {
    let _ = shared.cmd_tx.send(AgentCommand::ReconnectNow).await;
    Ok(())
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "--version" || a == "-v") {
        println!("{}", config::APP_VERSION);
        return;
    }

    let cfg = AppConfig::load();
    let start_hidden = args.iter().any(|a| a == "--hidden");
    let saved_settings = load_settings(&cfg);

    // Check & apply any verified staged update automatically before starting UI
    if let Some(applied) = apply_pending_update_on_startup(&cfg) {
        #[cfg(target_os = "windows")]
        {
            if applied
                .artifact_path
                .extension()
                .and_then(|e| e.to_str())
                == Some("exe")
            {
                let _ = std::process::Command::new(&applied.artifact_path)
                    .arg("/S")
                    .spawn();
                return;
            }
        }
        let _ = applied;
    }

    let initial_printers = list_local_printers();
    let initial_state = DesktopState {
        phase: "connecting".to_string(),
        version: cfg.version.clone(),
        broker_url: cfg.broker_url.clone(),
        hostname: cfg.hostname.clone(),
        label: None,
        user_code: None,
        pair_expires_at: None,
        printers: initial_printers,
        selected_label_printer: saved_settings.selected_label_printer.clone(),
        auto_start_enabled: saved_settings.auto_start_enabled,
        auto_start_platform_label: platform_label().to_string(),
        recent_jobs: vec![],
        update_status: Some(updater::UpdateStatus {
            state: "up_to_date".to_string(),
            current_version: cfg.version.clone(),
            staged_version: None,
            last_checked_at: None,
            error: None,
        }),
        error_message: None,
    };

    let (cmd_tx, cmd_rx) = mpsc::channel::<AgentCommand>(32);

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            show_main_window(app);
        }))
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            Some(vec!["--hidden"]),
        ))
        .plugin(tauri_plugin_opener::init())
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                // Close-to-tray so non-technical users never accidentally stop printing
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .setup(move |app| {
            let app_handle = app.handle().clone();
            let resource_dir = app.path().resource_dir().ok();

            // Enable/sync OS autostart according to saved preference (ON by default)
            let autolaunch = app.autolaunch();
            if saved_settings.auto_start_enabled {
                let _ = autolaunch.enable();
            } else {
                let _ = autolaunch.disable();
            }

            // Build native System Tray icon & menu
            let open_i = MenuItem::with_id(app, "open", "Abrir Alô Printer", true, None::<&str>)?;
            let refresh_i =
                MenuItem::with_id(app, "refresh", "Atualizar impressoras", true, None::<&str>)?;
            let update_i =
                MenuItem::with_id(app, "update", "Verificar atualizações", true, None::<&str>)?;
            let site_i =
                MenuItem::with_id(app, "site", "Abrir painel no site", true, None::<&str>)?;
            let sep = PredefinedMenuItem::separator(app)?;
            let quit_i =
                MenuItem::with_id(app, "quit", "Encerrar Alô Printer", true, None::<&str>)?;

            let tray_menu = Menu::with_items(
                app,
                &[&open_i, &refresh_i, &update_i, &site_i, &sep, &quit_i],
            )?;

            let cmd_tx_menu = cmd_tx.clone();
            let broker_url_menu = cfg.broker_url.clone();

            let mut tray_builder = TrayIconBuilder::with_id("alo-printer-tray")
                .menu(&tray_menu)
                .tooltip("Alô Printer — Pronto em segundo plano")
                .on_menu_event(move |app, event| match event.id.as_ref() {
                    "open" => show_main_window(app),
                    "refresh" => {
                        let _ = cmd_tx_menu.try_send(AgentCommand::RefreshPrinters);
                    }
                    "update" => {
                        let _ = cmd_tx_menu.try_send(AgentCommand::CheckUpdate);
                    }
                    "site" => {
                        let _ = app.opener().open_url(&broker_url_menu, None::<&str>);
                    }
                    "quit" => {
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_main_window(tray.app_handle());
                    }
                });

            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }
            let _tray = tray_builder.build(app)?;

            let handle_for_emit = app_handle.clone();
            let handle_for_restart = app_handle.clone();

            let ctx = Arc::new(RuntimeContext {
                cfg: cfg.clone(),
                resource_dir,
                state: Arc::new(Mutex::new(initial_state)),
                on_state_change: Arc::new(move |next_state| {
                    let _ = handle_for_emit.emit("alo:state", next_state);
                }),
                on_restart_requested: Arc::new(move || {
                    handle_for_restart.restart();
                }),
            });

            app.manage(AppShared {
                ctx: Arc::clone(&ctx),
                cmd_tx: cmd_tx.clone(),
            });

            // Show window on manual launch; stay silently in tray on --hidden boot autostart
            if !start_hidden {
                show_main_window(&app_handle);
            }

            tauri::async_runtime::spawn(run_agent_loop(ctx, cmd_rx));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_state,
            copy_code,
            open_dashboard,
            refresh_printers,
            set_label_printer,
            print_test_label,
            set_auto_start,
            minimize_to_tray,
            check_update,
            restart_now,
            unpair_device,
            request_new_code
        ])
        .run(tauri::generate_context!())
        .expect("error while running Alô Printer");
}
