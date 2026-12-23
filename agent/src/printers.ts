import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import pdfToPrinter from "pdf-to-printer";
import type { PrinterInfo, ScaleMode } from "@alo-printer/shared";

const execFileAsync = promisify(execFile);

export interface PrintPdfOptions {
  printerName: string;
  pdfPath: string;
  copies: number;
  scaleMode: ScaleMode;
  dryRun: boolean;
}

export interface PrintPdfResult {
  ok: true;
  dryRun: boolean;
  printerName: string;
  copies: number;
  bytes: number;
}

function normalizePrinterStatus(raw: unknown): string {
  if (raw === undefined || raw === null) return "Unknown";
  if (typeof raw === "number") {
    return raw === 0 ? "Ready" : `Status ${raw}`;
  }
  return String(raw);
}

function getMockPrintersFromEnv(): PrinterInfo[] {
  const raw = process.env.ALO_PRINTER_MOCK_PRINTERS;
  if (!raw || !raw.trim()) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((name) => ({
      name,
      driver: "Virtual CI Driver",
      status: "Ready",
    }));
}

async function resolveSumatraPdfPath(): Promise<string | undefined> {
  const candidates: string[] = [];
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) {
    candidates.push(path.join(resourcesPath, "SumatraPDF-3.4.6-32.exe"));
  }
  candidates.push(path.join(path.dirname(process.execPath), "SumatraPDF-3.4.6-32.exe"));

  for (const candidate of candidates) {
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      // Try next candidate
    }
  }
  return undefined;
}

/**
 * Enumerates real printers installed in the host OS using argument-array
 * invocations (never shell string interpolation).
 */
export async function listLocalPrinters(): Promise<PrinterInfo[]> {
  if (process.platform === "win32") {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Get-Printer | Select-Object Name,DriverName,PrinterStatus | ConvertTo-Json -Compress",
      ],
      { windowsHide: true, maxBuffer: 2 * 1024 * 1024 }
    );

    const trimmed = stdout.trim();
    if (!trimmed) return getMockPrintersFromEnv();

    const parsed = JSON.parse(trimmed) as
      | { Name?: string; DriverName?: string; PrinterStatus?: unknown }
      | Array<{ Name?: string; DriverName?: string; PrinterStatus?: unknown }>;

    const items = Array.isArray(parsed) ? parsed : [parsed];
    const printers = items
      .filter((p) => typeof p.Name === "string" && p.Name.trim().length > 0)
      .map((p) => ({
        name: p.Name!.trim(),
        driver: typeof p.DriverName === "string" ? p.DriverName : undefined,
        status: normalizePrinterStatus(p.PrinterStatus),
      }));
    return printers.length > 0 ? printers : getMockPrintersFromEnv();
  }

  // macOS & Linux via CUPS `lpstat -p`
  try {
    const { stdout } = await execFileAsync("lpstat", ["-p"], {
      maxBuffer: 1024 * 1024,
    });
    const printers: PrinterInfo[] = [];
    for (const line of stdout.split(/\r?\n/)) {
      const match = /^printer\s+(\S+)\s+(.*)$/i.exec(line.trim());
      if (match) {
        printers.push({
          name: match[1]!,
          status: match[2]?.trim(),
        });
      }
    }
    return printers.length > 0 ? printers : getMockPrintersFromEnv();
  } catch {
    return getMockPrintersFromEnv();
  }
}

/**
 * Validates that a PDF buffer begins with the `%PDF-` signature.
 */
export function isPdfMagicValid(buf: Buffer): boolean {
  if (buf.length < 5) return false;
  return buf.subarray(0, 5).toString("ascii") === "%PDF-";
}

/**
 * Sends a PDF silently to a validated OS printer.
 *
 * Security controls:
 * 1. Exact allowlist match against `listLocalPrinters()` (prevents command/flag
 *    injection even if an attacker somehow reached the Broker).
 * 2. Strictly uses argument arrays (`execFile` / `pdf-to-printer`).
 * 3. Validates `%PDF-` magic header before invoking the print spooler.
 */
export async function printPdfSilently(
  options: PrintPdfOptions
): Promise<PrintPdfResult> {
  const installedPrinters = await listLocalPrinters();
  const matched = installedPrinters.find((p) => p.name === options.printerName);
  if (!matched) {
    throw new Error(
      `Printer "${options.printerName}" is not installed on this machine (allowlist rejected).`
    );
  }

  const stat = await fs.stat(options.pdfPath);
  const fh = await fs.open(options.pdfPath, "r");
  try {
    const header = Buffer.alloc(5);
    await fh.read(header, 0, 5, 0);
    if (!isPdfMagicValid(header)) {
      throw new Error("File is not a valid PDF (%PDF- header missing).");
    }
  } finally {
    await fh.close();
  }

  const safeCopies = Math.max(1, Math.min(50, Math.floor(options.copies)));

  if (options.dryRun) {
    return {
      ok: true,
      dryRun: true,
      printerName: matched.name,
      copies: safeCopies,
      bytes: stat.size,
    };
  }

  if (process.platform === "win32") {
    const sumatraPdfPath = await resolveSumatraPdfPath();
    await pdfToPrinter.print(options.pdfPath, {
      printer: matched.name,
      copies: safeCopies,
      scale: options.scaleMode === "noscale" ? "noscale" : "fit",
      silent: true,
      ...(sumatraPdfPath ? { sumatraPdfPath } : {}),
    });
  } else {
    await execFileAsync("lp", [
      "-d",
      matched.name,
      "-n",
      String(safeCopies),
      "-o",
      options.scaleMode === "noscale" ? "fit-to-page=false" : "fit-to-page",
      options.pdfPath,
    ]);
  }

  return {
    ok: true,
    dryRun: false,
    printerName: matched.name,
    copies: safeCopies,
    bytes: stat.size,
  };
}
