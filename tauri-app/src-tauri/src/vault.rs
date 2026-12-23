use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredCredentials {
    pub agent_id: String,
    pub tenant_id: String,
    pub label: String,
    pub access_token: String,
    pub access_token_expires_at: i64,
    pub refresh_token: String,
}

#[cfg(any(target_os = "windows", target_os = "macos"))]
const SERVICE_NAME: &str = "alo-printer-agent";
#[cfg(any(target_os = "windows", target_os = "macos"))]
const ACCOUNT_NAME: &str = "credentials";

#[cfg(any(target_os = "windows", target_os = "macos"))]
pub fn load_credentials(_data_dir: &Path) -> Option<StoredCredentials> {
    let entry = keyring::Entry::new(SERVICE_NAME, ACCOUNT_NAME).ok()?;
    let raw = entry.get_password().ok()?;
    serde_json::from_str(&raw).ok()
}

#[cfg(any(target_os = "windows", target_os = "macos"))]
pub fn save_credentials(_data_dir: &Path, creds: &StoredCredentials) -> Result<(), String> {
    let entry =
        keyring::Entry::new(SERVICE_NAME, ACCOUNT_NAME).map_err(|e| format!("keyring init: {e}"))?;
    let raw = serde_json::to_string(creds).map_err(|e| format!("serialize creds: {e}"))?;
    entry
        .set_password(&raw)
        .map_err(|e| format!("keyring save: {e}"))
}

#[cfg(any(target_os = "windows", target_os = "macos"))]
pub fn clear_credentials(_data_dir: &Path) -> Result<(), String> {
    if let Ok(entry) = keyring::Entry::new(SERVICE_NAME, ACCOUNT_NAME) {
        let _ = entry.delete_credential();
    }
    Ok(())
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
pub fn load_credentials(data_dir: &Path) -> Option<StoredCredentials> {
    use std::process::Command;
    if let Ok(out) = Command::new("secret-tool")
        .args(["lookup", "service", "alo-printer-agent", "account", "credentials"])
        .output()
    {
        if out.status.success() {
            let raw = String::from_utf8_lossy(&out.stdout);
            if let Ok(parsed) = serde_json::from_str::<StoredCredentials>(raw.trim()) {
                return Some(parsed);
            }
        }
    }
    let fallback = data_dir.join("credentials.json");
    let raw = std::fs::read_to_string(fallback).ok()?;
    serde_json::from_str(&raw).ok()
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
pub fn save_credentials(data_dir: &Path, creds: &StoredCredentials) -> Result<(), String> {
    use std::io::Write;
    use std::os::unix::fs::PermissionsExt;
    use std::process::{Command, Stdio};

    let raw = serde_json::to_string(creds).map_err(|e| format!("serialize creds: {e}"))?;
    if let Ok(mut child) = Command::new("secret-tool")
        .args([
            "store",
            "--label=Alo Printer Credentials",
            "service",
            "alo-printer-agent",
            "account",
            "credentials",
        ])
        .stdin(Stdio::piped())
        .spawn()
    {
        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(raw.as_bytes());
        }
        if let Ok(status) = child.wait() {
            if status.success() {
                return Ok(());
            }
        }
    }

    std::fs::create_dir_all(data_dir).map_err(|e| format!("create data dir: {e}"))?;
    let fallback = data_dir.join("credentials.json");
    std::fs::write(&fallback, raw).map_err(|e| format!("write creds fallback: {e}"))?;
    let _ = std::fs::set_permissions(&fallback, std::fs::Permissions::from_mode(0o600));
    Ok(())
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
pub fn clear_credentials(data_dir: &Path) -> Result<(), String> {
    use std::process::Command;
    let _ = Command::new("secret-tool")
        .args(["clear", "service", "alo-printer-agent", "account", "credentials"])
        .output();
    let _ = std::fs::remove_file(data_dir.join("credentials.json"));
    Ok(())
}
