import os from "node:os";
import path from "node:path";

export interface AgentConfig {
  brokerUrl: string;
  dataDir: string;
  dryRun: boolean;
  hostname: string;
  version: string;
  printerRefreshIntervalMs: number;
  heartbeatIntervalMs: number;
  maxPdfBytes: number;
  autoUpdateEnabled: boolean;
  updateCheckIntervalMs: number;
  updateInitialDelayMs: number;
  updatePublicKeyPem?: string;
}

export const DEFAULT_BROKER_URL = "https://broker-production-8b375b1c.up.railway.app";
export const DEFAULT_UPDATER_PUBLIC_KEY_PEM = [
  "-----BEGIN PUBLIC KEY-----",
  "MCowBQYDK2VwAyEAwBDQY5ScbbZQrClXAdlFmhy0aQIoRYOpUAS3fNKjtnU=",
  "-----END PUBLIC KEY-----",
].join("\n");

function unescapePem(raw?: string): string | undefined {
  return raw ? raw.replace(/\\n/g, "\n") : undefined;
}

export function loadAgentConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  const dryRunEnv = (process.env.ALO_PRINTER_DRY_RUN ?? "").toLowerCase();
  return {
    brokerUrl: (process.env.ALO_PRINTER_BROKER_URL ?? DEFAULT_BROKER_URL).replace(
      /\/$/,
      ""
    ),
    dataDir:
      process.env.ALO_PRINTER_DATA_DIR ??
      path.join(os.homedir(), ".alo-printer"),
    dryRun: dryRunEnv === "1" || dryRunEnv === "true",
    hostname: process.env.ALO_PRINTER_HOSTNAME ?? os.hostname(),
    version: "0.1.0",
    printerRefreshIntervalMs: 60_000,
    heartbeatIntervalMs: 25_000,
    maxPdfBytes: 10 * 1024 * 1024,
    autoUpdateEnabled: process.env.ALO_PRINTER_AUTO_UPDATE !== "0",
    updateCheckIntervalMs: Number(
      process.env.ALO_PRINTER_UPDATE_INTERVAL_MS ?? 6 * 60 * 60 * 1000
    ),
    updateInitialDelayMs: Number(
      process.env.ALO_PRINTER_UPDATE_INITIAL_DELAY_MS ?? 30_000
    ),
    updatePublicKeyPem:
      unescapePem(process.env.ALO_PRINTER_UPDATE_PUBLIC_KEY) ??
      DEFAULT_UPDATER_PUBLIC_KEY_PEM,
    ...overrides,
  };
}
