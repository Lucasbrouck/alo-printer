use chrono::Local;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Command;

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrinterInfo {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub driver: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
}

pub fn is_pdf_magic_valid(bytes: &[u8]) -> bool {
    bytes.len() >= 5 && &bytes[0..5] == b"%PDF-"
}

pub fn list_local_printers() -> Vec<PrinterInfo> {
    #[cfg(target_os = "windows")]
    {
        let mut cmd = Command::new("powershell.exe");
        cmd.args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "Get-Printer | Select-Object Name,DriverName,PrinterStatus | ConvertTo-Json -Compress",
        ])
        .creation_flags(CREATE_NO_WINDOW);

        if let Ok(output) = cmd.output() {
            if output.status.success() {
                let raw = String::from_utf8_lossy(&output.stdout).trim().to_string();
                if !raw.is_empty() {
                    if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
                        let items = match val {
                            serde_json::Value::Array(arr) => arr,
                            obj @ serde_json::Value::Object(_) => vec![obj],
                            _ => vec![],
                        };
                        let mut printers = Vec::new();
                        for item in items {
                            if let Some(name) = item.get("Name").and_then(|v| v.as_str()) {
                                let trimmed = name.trim();
                                if !trimmed.is_empty() {
                                    printers.push(PrinterInfo {
                                        name: trimmed.to_string(),
                                        driver: item
                                            .get("DriverName")
                                            .and_then(|v| v.as_str())
                                            .map(|s| s.to_string()),
                                        status: item.get("PrinterStatus").map(|v| match v {
                                            serde_json::Value::Number(n) if n.as_i64() == Some(0) => {
                                                "Ready".to_string()
                                            }
                                            other => other.to_string().trim_matches('"').to_string(),
                                        }),
                                    });
                                }
                            }
                        }
                        if !printers.is_empty() {
                            return printers;
                        }
                    }
                }
            }
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        if let Ok(output) = Command::new("lpstat").arg("-p").output() {
            if output.status.success() {
                let stdout = String::from_utf8_lossy(&output.stdout);
                let mut printers = Vec::new();
                for line in stdout.lines() {
                    let trimmed = line.trim();
                    if let Some(rest) = trimmed.strip_prefix("printer ") {
                        let mut parts = rest.splitn(2, ' ');
                        if let Some(name) = parts.next() {
                            printers.push(PrinterInfo {
                                name: name.to_string(),
                                driver: None,
                                status: parts.next().map(|s| s.trim().to_string()),
                            });
                        }
                    }
                }
                if !printers.is_empty() {
                    return printers;
                }
            }
        }
    }

    // Optional mock printers strictly for headless CI tests
    if let Ok(raw) = std::env::var("ALO_PRINTER_MOCK_PRINTERS") {
        let mocks: Vec<PrinterInfo> = raw
            .split(',')
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .map(|name| PrinterInfo {
                name: name.to_string(),
                driver: Some("Virtual CI Driver".to_string()),
                status: Some("Ready".to_string()),
            })
            .collect();
        if !mocks.is_empty() {
            return mocks;
        }
    }

    vec![]
}

#[cfg(target_os = "windows")]
fn find_sumatra_pdf(resource_dir: Option<&Path>) -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(res) = resource_dir {
        candidates.push(res.join("SumatraPDF-3.4.6-32.exe"));
        candidates.push(res.join("resources").join("SumatraPDF-3.4.6-32.exe"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("SumatraPDF-3.4.6-32.exe"));
            candidates.push(dir.join("resources").join("SumatraPDF-3.4.6-32.exe"));
        }
    }
    candidates.into_iter().find(|p| p.exists())
}

pub fn print_pdf_silently(
    printer_name: &str,
    pdf_path: &Path,
    copies: u32,
    scale_mode: &str,
    dry_run: bool,
    resource_dir: Option<&Path>,
) -> Result<(), String> {
    // 1. Strict allowlist verification against OS-enumerated printers (anti-command injection)
    let installed = list_local_printers();
    let matched = installed
        .iter()
        .find(|p| p.name == printer_name)
        .ok_or_else(|| format!("Impressora \"{}\" não encontrada neste computador.", printer_name))?;

    // 2. Verify %PDF- header
    let bytes = std::fs::read(pdf_path).map_err(|e| format!("read pdf: {e}"))?;
    if !is_pdf_magic_valid(&bytes) {
        return Err("Arquivo inválido (cabeçalho %PDF- ausente).".to_string());
    }

    let safe_copies = copies.clamp(1, 50);

    if dry_run {
        return Ok(());
    }

    #[cfg(target_os = "windows")]
    {
        let sumatra = find_sumatra_pdf(resource_dir)
            .ok_or_else(|| "Motor de impressão SumatraPDF não encontrado.".to_string())?;
        let scale = if scale_mode == "fit" { "fit" } else { "noscale" };
        let settings = format!("{scale},{safe_copies}x");
        let output = Command::new(sumatra)
            .args(["-print-to", &matched.name, "-silent", "-print-settings", &settings])
            .arg(pdf_path)
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|e| format!("Falha ao executar SumatraPDF: {e}"))?;
        if !output.status.success() {
            return Err(format!("Erro ao imprimir (código {:?}).", output.status.code()));
        }
        return Ok(());
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = resource_dir;
        let fit_opt = if scale_mode == "fit" {
            "fit-to-page"
        } else {
            "fit-to-page=false"
        };
        let output = Command::new("lp")
            .args([
                "-d",
                &matched.name,
                "-n",
                &safe_copies.to_string(),
                "-o",
                fit_opt,
            ])
            .arg(pdf_path)
            .output()
            .map_err(|e| format!("Falha ao executar lp (CUPS): {e}"))?;
        if !output.status.success() {
            let err = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(if err.is_empty() {
                "Erro ao enviar para impressão via CUPS.".to_string()
            } else {
                err
            });
        }
        Ok(())
    }
}

fn escape_pdf_ascii(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        let mapped = match ch {
            'á' | 'à' | 'ã' | 'â' | 'ä' => 'a',
            'Á' | 'À' | 'Ã' | 'Â' | 'Ä' => 'A',
            'é' | 'è' | 'ê' | 'ë' => 'e',
            'É' | 'È' | 'Ê' | 'Ë' => 'E',
            'í' | 'ì' | 'î' | 'ï' => 'i',
            'Í' | 'Ì' | 'Î' | 'Ï' => 'I',
            'ó' | 'ò' | 'õ' | 'ô' | 'ö' => 'o',
            'Ó' | 'Ò' | 'Õ' | 'Ô' | 'Ö' => 'O',
            'ú' | 'ù' | 'û' | 'ü' => 'u',
            'Ú' | 'Ù' | 'Û' | 'Ü' => 'U',
            'ç' => 'c',
            'Ç' => 'C',
            '\\' => ' ',
            '(' => '[',
            ')' => ']',
            c if c.is_ascii() && (c as u8) >= 0x20 && (c as u8) <= 0x7e => c,
            _ => ' ',
        };
        out.push(mapped);
    }
    out
}

/// Pure-Rust zero-dependency 60x40mm PDF 1.4 test label generator.
pub fn create_test_label_pdf(printer_name: &str) -> Vec<u8> {
    let w = 170.08_f64; // 60mm
    let h = 113.39_f64; // 40mm
    let safe_printer: String = escape_pdf_ascii(printer_name).chars().take(32).collect();
    let stamp = Local::now().format("%d/%m/%Y %H:%M").to_string();

    let stream = format!(
        "0.8 w\n0 0 0 RG\n6 6 {:.2} {:.2} re S\n0 0 0 rg\nBT /F2 11 Tf 14 84 Td (ALO PRINTER) Tj ET\nBT /F1 8.5 Tf 14 68 Td (Etiqueta de Teste OK!) Tj ET\n0.5 w\n14 60 m {:.2} 60 l S\nBT /F1 7 Tf 14 44 Td ({}) Tj ET\nBT /F1 6.5 Tf 14 31 Td (Tamanho: 60 x 40 mm  |  Escala 100%) Tj ET\nBT /F1 6 Tf 14 18 Td ({}) Tj ET",
        w - 12.0,
        h - 12.0,
        w - 14.0,
        safe_printer,
        stamp
    );

    let objects = [
        "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n".to_string(),
        "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n".to_string(),
        format!(
            "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {:.2} {:.2}] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>\nendobj\n",
            w, h
        ),
        "4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n".to_string(),
        "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n".to_string(),
        format!(
            "6 0 obj\n<< /Length {} >>\nstream\n{}\nendstream\nendobj\n",
            stream.len(),
            stream
        ),
    ];

    let mut body = String::from("%PDF-1.4\n");
    let mut offsets = vec![0_usize];
    for obj in &objects {
        offsets.push(body.len());
        body.push_str(obj);
    }

    let xref_offset = body.len();
    body.push_str(&format!("xref\n0 {}\n", objects.len() + 1));
    body.push_str("0000000000 65535 f \n");
    for offset in offsets.iter().skip(1) {
        body.push_str(&format!("{:010} 00000 n \n", offset));
    }
    body.push_str(&format!(
        "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{}\n%%EOF\n",
        objects.len() + 1,
        xref_offset
    ));

    body.into_bytes()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_label_pdf_has_valid_header_and_eof() {
        let bytes = create_test_label_pdf("ELGIN L42PRO FULL");
        assert!(is_pdf_magic_valid(&bytes));
        let text = String::from_utf8_lossy(&bytes);
        assert!(text.contains("ELGIN L42PRO FULL"));
        assert!(text.ends_with("%%EOF\n"));
    }

    #[test]
    fn reject_non_pdf_bytes() {
        assert!(!is_pdf_magic_valid(b"MZfake"));
        assert!(!is_pdf_magic_valid(b""));
    }
}
