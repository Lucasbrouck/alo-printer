use base64::Engine;
use ed25519_dalek::{pkcs8::DecodePublicKey, Signature, VerifyingKey};
use semver::Version;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::PathBuf;

use crate::config::{platform_key, AppConfig};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseArtifact {
    pub platform: String,
    pub label: String,
    pub filename: String,
    pub installer_type: String,
    pub url: String,
    pub sha256: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseManifest {
    pub version: String,
    pub released_at: String,
    pub notes: String,
    pub artifacts: HashMap<String, ReleaseArtifact>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStatus {
    pub state: String, // "up_to_date" | "checking" | "staged_for_restart" | "error"
    pub current_version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub staged_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_checked_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PendingUpdate {
    version: String,
    platform: String,
    filename: String,
    sha256: String,
    size: u64,
}

pub struct AppliedUpdate {
    pub version: String,
    pub artifact_path: PathBuf,
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

pub fn verify_ed25519_signature(
    manifest_bytes: &[u8],
    sig_base64: &str,
    public_key_pem: &str,
) -> bool {
    let Ok(sig_bytes) = base64::engine::general_purpose::STANDARD.decode(sig_base64.trim()) else {
        return false;
    };
    let Ok(sig_arr): Result<[u8; 64], _> = sig_bytes.try_into() else {
        return false;
    };
    let Ok(verifying_key) = VerifyingKey::from_public_key_pem(public_key_pem) else {
        return false;
    };
    let signature = Signature::from_bytes(&sig_arr);
    verifying_key.verify_strict(manifest_bytes, &signature).is_ok()
}

pub fn is_newer_version(candidate: &str, current: &str) -> bool {
    let c = Version::parse(candidate.trim_start_matches('v')).ok();
    let cur = Version::parse(current.trim_start_matches('v')).ok();
    match (c, cur) {
        (Some(a), Some(b)) => a > b,
        _ => false,
    }
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

pub fn apply_pending_update_on_startup(cfg: &AppConfig) -> Option<AppliedUpdate> {
    let updates_dir = cfg.updates_dir();
    let pending_path = updates_dir.join("pending.json");
    let manifest_path = updates_dir.join("manifest.json");
    let sig_path = updates_dir.join("manifest.json.sig");

    let raw_pending = std::fs::read_to_string(&pending_path).ok()?;
    let pending: PendingUpdate = serde_json::from_str(&raw_pending).ok()?;

    if !is_newer_version(&pending.version, &cfg.version) {
        let _ = std::fs::remove_file(&pending_path);
        return None;
    }

    let safe_name = std::path::Path::new(&pending.filename)
        .file_name()?
        .to_string_lossy()
        .to_string();
    let stage_dir = updates_dir.join("staging").join(&pending.version);
    let artifact_path = stage_dir.join(&safe_name);

    let manifest_bytes = match std::fs::read(&manifest_path) {
        Ok(b) => b,
        Err(_) => {
            let _ = std::fs::remove_file(&pending_path);
            return None;
        }
    };
    let sig_b64 = match std::fs::read_to_string(&sig_path) {
        Ok(s) => s,
        Err(_) => {
            let _ = std::fs::remove_file(&pending_path);
            return None;
        }
    };
    let artifact_bytes = match std::fs::read(&artifact_path) {
        Ok(b) => b,
        Err(_) => {
            let _ = std::fs::remove_file(&pending_path);
            return None;
        }
    };

    // Mandatory Ed25519 + SHA-256 + size re-verification on boot
    let valid_sig =
        verify_ed25519_signature(&manifest_bytes, &sig_b64, &cfg.update_public_key_pem);
    let parsed_manifest: Option<ReleaseManifest> = serde_json::from_slice(&manifest_bytes).ok();
    let valid_hash = sha256_hex(&artifact_bytes) == pending.sha256
        && (artifact_bytes.len() as u64) == pending.size;

    let manifest_ok = parsed_manifest
        .as_ref()
        .and_then(|m| {
            if m.version != pending.version {
                return None;
            }
            m.artifacts.get(&pending.platform).map(|a| {
                a.sha256 == pending.sha256 && a.size == pending.size
            })
        })
        .unwrap_or(false);

    if !valid_sig || !valid_hash || !manifest_ok {
        let _ = std::fs::remove_file(&pending_path);
        let _ = std::fs::remove_dir_all(&stage_dir);
        return None;
    }

    // Backup current -> previous (rollback safety)
    let current_dir = updates_dir.join("current");
    let previous_dir = updates_dir.join("previous");
    if current_dir.exists() {
        let _ = std::fs::remove_dir_all(&previous_dir);
        let _ = std::fs::rename(&current_dir, &previous_dir);
    }

    if std::fs::create_dir_all(&current_dir).is_err() {
        return None;
    }
    let promoted = current_dir.join(&safe_name);
    if std::fs::copy(&artifact_path, &promoted).is_err() {
        return None;
    }

    let _ = std::fs::remove_file(&pending_path);
    let _ = std::fs::remove_dir_all(&stage_dir);

    Some(AppliedUpdate {
        version: pending.version,
        artifact_path: promoted,
    })
}

pub async fn check_and_stage_update(cfg: &AppConfig) -> UpdateStatus {
    let client = match reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(60))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            return UpdateStatus {
                state: "error".to_string(),
                current_version: cfg.version.clone(),
                staged_version: None,
                last_checked_at: Some(now_ms()),
                error: Some(format!("HTTP client error: {e}")),
            }
        }
    };

    let manifest_url = format!("{}/api/releases/manifest.json", cfg.broker_url);
    let sig_url = format!("{}/api/releases/manifest.json.sig", cfg.broker_url);

    let (manifest_res, sig_res) = tokio::join!(client.get(&manifest_url).send(), client.get(&sig_url).send());

    let manifest_bytes = match manifest_res {
        Ok(r) if r.status().is_success() => match r.bytes().await {
            Ok(b) => b.to_vec(),
            Err(e) => {
                return UpdateStatus {
                    state: "error".to_string(),
                    current_version: cfg.version.clone(),
                    staged_version: None,
                    last_checked_at: Some(now_ms()),
                    error: Some(format!("Manifest read failed: {e}")),
                }
            }
        },
        _ => {
            return UpdateStatus {
                state: "error".to_string(),
                current_version: cfg.version.clone(),
                staged_version: None,
                last_checked_at: Some(now_ms()),
                error: Some("Não foi possível consultar atualizações agora.".to_string()),
            }
        }
    };

    let sig_b64 = match sig_res {
        Ok(r) if r.status().is_success() => r.text().await.unwrap_or_default(),
        _ => {
            return UpdateStatus {
                state: "error".to_string(),
                current_version: cfg.version.clone(),
                staged_version: None,
                last_checked_at: Some(now_ms()),
                error: Some("Assinatura de atualização indisponível.".to_string()),
            }
        }
    };

    // Mandatory Ed25519 signature check BEFORE trusting JSON
    if !verify_ed25519_signature(&manifest_bytes, &sig_b64, &cfg.update_public_key_pem) {
        return UpdateStatus {
            state: "error".to_string(),
            current_version: cfg.version.clone(),
            staged_version: None,
            last_checked_at: Some(now_ms()),
            error: Some("Assinatura Ed25519 inválida (update rejeitado).".to_string()),
        };
    }

    let manifest: ReleaseManifest = match serde_json::from_slice(&manifest_bytes) {
        Ok(m) => m,
        Err(e) => {
            return UpdateStatus {
                state: "error".to_string(),
                current_version: cfg.version.clone(),
                staged_version: None,
                last_checked_at: Some(now_ms()),
                error: Some(format!("Manifesto inválido: {e}")),
            }
        }
    };

    if !is_newer_version(&manifest.version, &cfg.version) {
        return UpdateStatus {
            state: "up_to_date".to_string(),
            current_version: cfg.version.clone(),
            staged_version: None,
            last_checked_at: Some(now_ms()),
            error: None,
        };
    }

    let pkey = platform_key();
    let Some(artifact) = manifest.artifacts.get(pkey) else {
        return UpdateStatus {
            state: "error".to_string(),
            current_version: cfg.version.clone(),
            staged_version: None,
            last_checked_at: Some(now_ms()),
            error: Some(format!("Sem instalador para {pkey}.")),
        };
    };

    let download_url = if artifact.url.starts_with("http") {
        artifact.url.clone()
    } else {
        format!(
            "{}{}",
            cfg.broker_url,
            if artifact.url.starts_with('/') {
                artifact.url.clone()
            } else {
                format!("/{}", artifact.url)
            }
        )
    };

    let artifact_bytes = match client.get(&download_url).send().await {
        Ok(r) if r.status().is_success() => match r.bytes().await {
            Ok(b) => b.to_vec(),
            Err(e) => {
                return UpdateStatus {
                    state: "error".to_string(),
                    current_version: cfg.version.clone(),
                    staged_version: None,
                    last_checked_at: Some(now_ms()),
                    error: Some(format!("Falha no download: {e}")),
                }
            }
        },
        _ => {
            return UpdateStatus {
                state: "error".to_string(),
                current_version: cfg.version.clone(),
                staged_version: None,
                last_checked_at: Some(now_ms()),
                error: Some("Falha ao baixar a nova versão.".to_string()),
            }
        }
    };

    if (artifact_bytes.len() as u64) != artifact.size || sha256_hex(&artifact_bytes) != artifact.sha256 {
        return UpdateStatus {
            state: "error".to_string(),
            current_version: cfg.version.clone(),
            staged_version: None,
            last_checked_at: Some(now_ms()),
            error: Some("Checksum SHA-256 inválido (update descartado).".to_string()),
        };
    }

    let safe_name = std::path::Path::new(&artifact.filename)
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "installer.bin".to_string());

    let updates_dir = cfg.updates_dir();
    let stage_dir = updates_dir.join("staging").join(&manifest.version);
    if let Err(e) = std::fs::create_dir_all(&stage_dir) {
        return UpdateStatus {
            state: "error".to_string(),
            current_version: cfg.version.clone(),
            staged_version: None,
            last_checked_at: Some(now_ms()),
            error: Some(format!("Erro ao preparar update: {e}")),
        };
    }

    let tmp_artifact = stage_dir.join(format!("{safe_name}.tmp"));
    let final_artifact = stage_dir.join(&safe_name);
    if std::fs::write(&tmp_artifact, &artifact_bytes).is_err()
        || std::fs::rename(&tmp_artifact, &final_artifact).is_err()
    {
        return UpdateStatus {
            state: "error".to_string(),
            current_version: cfg.version.clone(),
            staged_version: None,
            last_checked_at: Some(now_ms()),
            error: Some("Erro ao salvar atualização.".to_string()),
        };
    }

    let _ = std::fs::write(updates_dir.join("manifest.json"), &manifest_bytes);
    let _ = std::fs::write(updates_dir.join("manifest.json.sig"), sig_b64.trim());

    let pending = PendingUpdate {
        version: manifest.version.clone(),
        platform: pkey.to_string(),
        filename: safe_name,
        sha256: artifact.sha256.clone(),
        size: artifact.size,
    };
    if let Ok(json) = serde_json::to_string_pretty(&pending) {
        let tmp_p = updates_dir.join("pending.json.tmp");
        let _ = std::fs::write(&tmp_p, json);
        let _ = std::fs::rename(&tmp_p, updates_dir.join("pending.json"));
    }

    UpdateStatus {
        state: "staged_for_restart".to_string(),
        current_version: cfg.version.clone(),
        staged_version: Some(manifest.version),
        last_checked_at: Some(now_ms()),
        error: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{pkcs8::EncodePublicKey, Signer, SigningKey};

    #[test]
    fn semver_comparison_works() {
        assert!(is_newer_version("0.5.0", "0.4.0"));
        assert!(is_newer_version("v1.0.0", "0.9.9"));
        assert!(!is_newer_version("0.4.0", "0.4.0"));
        assert!(!is_newer_version("0.3.9", "0.4.0"));
    }

    #[test]
    fn ed25519_signature_accepts_valid_and_rejects_tamper() {
        use rand::RngCore;
        let mut seed = [0u8; 32];
        rand::thread_rng().fill_bytes(&mut seed);
        let signing = SigningKey::from_bytes(&seed);
        let pub_pem = signing
            .verifying_key()
            .to_public_key_pem(ed25519_dalek::pkcs8::spki::der::pem::LineEnding::LF)
            .unwrap();
        let msg = b"{\"version\":\"0.5.0\"}";
        let sig = signing.sign(msg);
        let sig_b64 = base64::engine::general_purpose::STANDARD.encode(sig.to_bytes());

        assert!(verify_ed25519_signature(msg, &sig_b64, &pub_pem));
        assert!(!verify_ed25519_signature(b"{\"version\":\"9.9.9\"}", &sig_b64, &pub_pem));
        assert!(!verify_ed25519_signature(msg, "invalid", &pub_pem));
    }
}
