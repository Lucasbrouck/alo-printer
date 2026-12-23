use serde::{Deserialize, Serialize};
use std::path::PathBuf;

pub const APP_VERSION: &str = "0.4.0";

pub const DEFAULT_BROKER_URL: &str = "https://broker-production-8b375b1c.up.railway.app";

pub const DEFAULT_UPDATER_PUBLIC_KEY_PEM: &str = "\
-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAwBDQY5ScbbZQrClXAdlFmhy0aQIoRYOpUAS3fNKjtnU=
-----END PUBLIC KEY-----";

pub const MAX_PDF_BYTES: usize = 10 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct AppConfig {
    pub broker_url: String,
    pub update_public_key_pem: String,
    pub data_dir: PathBuf,
    pub hostname: String,
    pub dry_run: bool,
    pub version: String,
}

impl AppConfig {
    pub fn load() -> Self {
        let broker_url = std::env::var("ALO_PRINTER_BROKER_URL")
            .unwrap_or_else(|_| DEFAULT_BROKER_URL.to_string())
            .trim_end_matches('/')
            .to_string();

        let update_public_key_pem = std::env::var("ALO_PRINTER_UPDATE_PUBLIC_KEY")
            .map(|s| s.replace("\\n", "\n"))
            .unwrap_or_else(|_| DEFAULT_UPDATER_PUBLIC_KEY_PEM.to_string());

        let data_dir = std::env::var("ALO_PRINTER_DATA_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| {
                dirs::home_dir()
                    .unwrap_or_else(|| PathBuf::from("."))
                    .join(".alo-printer")
            });

        let host = std::env::var("ALO_PRINTER_HOSTNAME").unwrap_or_else(|_| {
            hostname::get()
                .ok()
                .and_then(|h| h.into_string().ok())
                .unwrap_or_else(|| "Computador".to_string())
        });

        let dry_run = matches!(
            std::env::var("ALO_PRINTER_DRY_RUN")
                .unwrap_or_default()
                .to_lowercase()
                .as_str(),
            "1" | "true"
        );

        Self {
            broker_url,
            update_public_key_pem,
            data_dir,
            hostname: host,
            dry_run,
            version: APP_VERSION.to_string(),
        }
    }

    pub fn settings_path(&self) -> PathBuf {
        self.data_dir.join("settings.json")
    }

    pub fn updates_dir(&self) -> PathBuf {
        self.data_dir.join("updates")
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSettings {
    pub selected_label_printer: Option<String>,
    pub auto_start_enabled: bool,
}

impl Default for DesktopSettings {
    fn default() -> Self {
        Self {
            selected_label_printer: None,
            auto_start_enabled: true,
        }
    }
}

pub fn load_settings(cfg: &AppConfig) -> DesktopSettings {
    std::fs::read_to_string(cfg.settings_path())
        .ok()
        .and_then(|raw| serde_json::from_str::<DesktopSettings>(&raw).ok())
        .unwrap_or_default()
}

pub fn save_settings(cfg: &AppConfig, settings: &DesktopSettings) -> Result<(), String> {
    std::fs::create_dir_all(&cfg.data_dir).map_err(|e| format!("create data dir: {e}"))?;
    let json = serde_json::to_string_pretty(settings).map_err(|e| format!("serialize: {e}"))?;
    std::fs::write(cfg.settings_path(), json).map_err(|e| format!("write settings: {e}"))
}

pub fn platform_key() -> &'static str {
    if cfg!(target_os = "windows") {
        "win32-x64"
    } else if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        "darwin-arm64"
    } else if cfg!(all(target_os = "macos", target_arch = "x86_64")) {
        "darwin-x64"
    } else {
        "linux-x64"
    }
}

pub fn platform_label() -> &'static str {
    if cfg!(target_os = "windows") {
        "Windows"
    } else if cfg!(target_os = "macos") {
        "macOS"
    } else {
        "Linux"
    }
}

pub fn full_platform_arch() -> String {
    format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH)
}
