import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import {
  BrokerToAgentMessageSchema,
  WS_CLOSE_REVOKED,
  type AgentToBrokerMessage,
  type AgentUpdateStatus,
  type BrokerPrintJobMessage,
  type PrinterInfo,
} from "@alo-printer/shared";
import type { AgentConfig } from "./config.js";
import { refreshAccessToken } from "./pairing.js";
import {
  isPdfMagicValid,
  listLocalPrinters,
  printPdfSilently,
  type PrintPdfResult,
} from "./printers.js";
import type { AgentUpdater } from "./updater.js";
import type { CredentialVault, StoredCredentials } from "./vault.js";

function toWsUrl(httpUrl: string): string {
  const url = new URL(httpUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = "/ws/agent";
  url.search = "";
  return url.toString();
}

function sha256Hex(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function computeBackoffWithJitter(attempt: number): number {
  const base = Math.min(30_000, 1_000 * Math.pow(2, attempt));
  const jitter = base * (0.7 + Math.random() * 0.6); // ±30%
  return Math.round(jitter);
}

export interface AgentJobUiEvent {
  jobId: string;
  printerName: string;
  copies: number;
  status: "downloading" | "printing" | "printed" | "failed";
  error?: string;
  ts: number;
}

export interface AgentEventHooks {
  onConnected?: (creds: StoredCredentials) => void;
  onDisconnected?: () => void;
  onPrintersChanged?: (printers: PrinterInfo[]) => void;
  onUpdateStatusChanged?: (status: AgentUpdateStatus) => void;
  onJobEvent?: (event: AgentJobUiEvent) => void;
  onJobCompleted?: (jobId: string, result: PrintPdfResult, tempPdfPath: string) => void;
  onRevoked?: (reason: string) => void;
  onRestartRequested?: (reason: string) => void;
}

export class AloPrinterAgent {
  private ws: WebSocket | null = null;
  private stopped = false;
  private revoked = false;
  private reconnectAttempt = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private printerTimer: NodeJS.Timeout | null = null;
  private updateInitialTimer: NodeJS.Timeout | null = null;
  private updateIntervalTimer: NodeJS.Timeout | null = null;
  private lastPrinterSnapshot = "";
  private activeCreds: StoredCredentials | null = null;
  private activeJobsCount = 0;
  private restartPending = false;
  private defaultLabelPrinter: string | null = null;

  constructor(
    private readonly config: AgentConfig,
    private readonly vault: CredentialVault,
    private readonly hooks: AgentEventHooks = {},
    private readonly updater?: AgentUpdater,
    initialDefaultLabelPrinter: string | null = null
  ) {
    this.defaultLabelPrinter = initialDefaultLabelPrinter;
  }

  async start(): Promise<void> {
    this.stopped = false;
    this.revoked = false;
    await this.connect();
  }

  private async connect(): Promise<void> {
    if (this.stopped || this.revoked) return;

    let creds = await this.vault.load();
    if (!creds) {
      this.revoked = true;
      this.hooks.onRevoked?.("no_credentials");
      return;
    }

    // Proactively rotate access token if near expiration (< 60s remaining)
    if (Date.now() > creds.accessTokenExpiresAt - 60_000) {
      const refreshed = await refreshAccessToken(this.config.brokerUrl, this.vault);
      if (!refreshed.ok) {
        if (refreshed.revoked) {
          this.revoked = true;
          this.hooks.onRevoked?.(refreshed.reason);
          return;
        }
        this.scheduleReconnect();
        return;
      }
      creds = refreshed.credentials;
    }

    this.activeCreds = creds;
    const wsUrl = toWsUrl(this.config.brokerUrl);

    // Zero inbound ports: outbound TLS/WS connection with Bearer token strictly in header
    const ws = new WebSocket(wsUrl, {
      headers: {
        Authorization: `Bearer ${creds.accessToken}`,
      },
      handshakeTimeout: 10_000,
    });
    this.ws = ws;

    ws.on("open", async () => {
      this.reconnectAttempt = 0;
      const printers = await this.safeListPrinters();
      this.lastPrinterSnapshot = JSON.stringify(printers);
      this.hooks.onPrintersChanged?.(printers);

      const updateStatus = this.updater?.getStatus();
      this.send({
        type: "agent.hello",
        version: this.config.version,
        hostname: this.config.hostname,
        platform: `${process.platform}-${process.arch}`,
        arch: process.arch,
        printers,
        defaultLabelPrinter: this.defaultLabelPrinter,
        updateStatus,
      });

      this.startTimers();
      this.hooks.onConnected?.(creds);
      if (updateStatus) {
        this.hooks.onUpdateStatusChanged?.(updateStatus);
      }
    });

    ws.on("message", (raw) => {
      let json: unknown;
      try {
        json = JSON.parse(raw.toString("utf8"));
      } catch {
        return;
      }

      const parsed = BrokerToAgentMessageSchema.safeParse(json);
      if (!parsed.success) return;

      const msg = parsed.data;
      if (msg.type === "print.job") {
        void this.handlePrintJob(msg);
      } else if (msg.type === "agent.revoked") {
        this.revoked = true;
        void this.vault.clear();
        this.hooks.onRevoked?.(msg.reason);
      } else if (msg.type === "agent.check_update") {
        void this.runUpdateCheck();
      } else if (msg.type === "agent.restart") {
        void this.handleGracefulRestart(msg.reason ?? "requested_by_admin");
      }
    });

    ws.on("unexpected-response", async (_req, res) => {
      if (res.statusCode === 401) {
        const refreshed = await refreshAccessToken(this.config.brokerUrl, this.vault);
        if (!refreshed.ok && refreshed.revoked) {
          this.revoked = true;
          this.hooks.onRevoked?.(refreshed.reason);
          return;
        }
      } else if (res.statusCode === 403) {
        this.revoked = true;
        await this.vault.clear();
        this.hooks.onRevoked?.("forbidden_by_broker");
        return;
      }
      this.scheduleReconnect();
    });

    ws.on("close", (code, reasonBuf) => {
      this.stopTimers();
      if (this.ws === ws) {
        this.ws = null;
      }
      if (code === WS_CLOSE_REVOKED) {
        this.revoked = true;
        void this.vault.clear();
        this.hooks.onRevoked?.(reasonBuf.toString("utf8") || "revoked");
        return;
      }
      this.hooks.onDisconnected?.();
      if (!this.stopped && !this.revoked) {
        this.scheduleReconnect();
      }
    });

    ws.on("error", () => {
      // Handled by `close` / `unexpected-response`
    });
  }

  private async handlePrintJob(job: BrokerPrintJobMessage): Promise<void> {
    if (Date.now() > job.expiresAt) {
      this.send({
        type: "job.status",
        jobId: job.jobId,
        status: "failed",
        error: "Job expired before execution",
      });
      return;
    }

    const tempPdfPath = path.join(os.tmpdir(), `alo-print-${job.jobId}.pdf`);
    this.activeJobsCount++;
    this.send({ type: "job.status", jobId: job.jobId, status: "downloading" });
    this.hooks.onJobEvent?.({
      jobId: job.jobId,
      printerName: job.printerName,
      copies: job.copies,
      status: "downloading",
      ts: Date.now(),
    });

    try {
      const creds = await this.vault.load();
      if (!creds) {
        throw new Error("Agent credentials unavailable");
      }

      const res = await fetch(job.downloadUrl, {
        headers: {
          Authorization: `Bearer ${creds.accessToken}`,
        },
      });
      if (!res.ok) {
        throw new Error(`PDF download failed (HTTP ${res.status})`);
      }

      const arrayBuf = await res.arrayBuffer();
      const pdfBytes = Buffer.from(arrayBuf);
      if (pdfBytes.length > this.config.maxPdfBytes) {
        throw new Error(`PDF exceeds max allowed size (${this.config.maxPdfBytes} bytes)`);
      }
      if (!isPdfMagicValid(pdfBytes)) {
        throw new Error("Downloaded payload is not a valid PDF");
      }

      const actualHash = sha256Hex(pdfBytes);
      if (actualHash !== job.sha256) {
        throw new Error("SHA-256 integrity mismatch; refusing to print");
      }

      // Write temp PDF outside workspace with restrictive permissions
      await fs.writeFile(tempPdfPath, pdfBytes, { mode: 0o600 });

      this.send({ type: "job.status", jobId: job.jobId, status: "printing" });
      this.hooks.onJobEvent?.({
        jobId: job.jobId,
        printerName: job.printerName,
        copies: job.copies,
        status: "printing",
        ts: Date.now(),
      });

      const result = await printPdfSilently({
        printerName: job.printerName,
        pdfPath: tempPdfPath,
        copies: job.copies,
        scaleMode: job.scaleMode,
        dryRun: this.config.dryRun,
      });

      this.send({ type: "job.status", jobId: job.jobId, status: "printed" });
      this.hooks.onJobEvent?.({
        jobId: job.jobId,
        printerName: result.printerName,
        copies: result.copies,
        status: "printed",
        ts: Date.now(),
      });
      this.hooks.onJobCompleted?.(job.jobId, result, tempPdfPath);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Unknown print error";
      this.send({
        type: "job.status",
        jobId: job.jobId,
        status: "failed",
        error: message.slice(0, 480),
      });
      this.hooks.onJobEvent?.({
        jobId: job.jobId,
        printerName: job.printerName,
        copies: job.copies,
        status: "failed",
        error: message.slice(0, 200),
        ts: Date.now(),
      });
    } finally {
      this.activeJobsCount = Math.max(0, this.activeJobsCount - 1);
      // Zero residue on disk (LGPD & compliance)
      await fs.rm(tempPdfPath, { force: true }).catch(() => undefined);
    }
  }

  private async runUpdateCheck(): Promise<void> {
    if (!this.updater) {
      const errStatus: AgentUpdateStatus = {
        state: "error",
        currentVersion: this.config.version,
        lastCheckedAt: Date.now(),
        error: "Updater public key not configured",
      };
      this.hooks.onUpdateStatusChanged?.(errStatus);
      this.send({ type: "agent.update_status", updateStatus: errStatus });
      return;
    }

    this.hooks.onUpdateStatusChanged?.({
      state: "checking",
      currentVersion: this.config.version,
      lastCheckedAt: Date.now(),
    });
    const status = await this.updater.checkAndStageUpdate();
    this.hooks.onUpdateStatusChanged?.(status);
    this.send({ type: "agent.update_status", updateStatus: status });
  }

  async refreshPrintersNow(): Promise<PrinterInfo[]> {
    const printers = await this.safeListPrinters();
    this.lastPrinterSnapshot = JSON.stringify(printers);
    this.hooks.onPrintersChanged?.(printers);
    this.send({
      type: "agent.printers",
      printers,
      defaultLabelPrinter: this.defaultLabelPrinter,
    });
    return printers;
  }

  setDefaultLabelPrinter(printerName: string | null): void {
    this.defaultLabelPrinter = printerName;
    this.send({
      type: "agent.preferences",
      defaultLabelPrinter: printerName,
    });
  }

  async triggerUpdateCheck(): Promise<void> {
    await this.runUpdateCheck();
  }

  private async handleGracefulRestart(reason: string): Promise<void> {
    if (this.restartPending) return;
    this.restartPending = true;

    // Wait cleanly for any in-flight print job before restarting (max 15s)
    const deadline = Date.now() + 15_000;
    while (this.activeJobsCount > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }

    await this.stop();
    this.hooks.onRestartRequested?.(reason);
  }

  private async safeListPrinters(): Promise<PrinterInfo[]> {
    try {
      return await listLocalPrinters();
    } catch {
      return [];
    }
  }

  private startTimers(): void {
    this.stopTimers();

    this.heartbeatTimer = setInterval(() => {
      this.send({ type: "ping", ts: Date.now() });
    }, this.config.heartbeatIntervalMs);
    this.heartbeatTimer.unref();

    this.printerTimer = setInterval(async () => {
      const printers = await this.safeListPrinters();
      const snapshot = JSON.stringify(printers);
      if (snapshot !== this.lastPrinterSnapshot) {
        this.lastPrinterSnapshot = snapshot;
        this.hooks.onPrintersChanged?.(printers);
        this.send({
          type: "agent.printers",
          printers,
          defaultLabelPrinter: this.defaultLabelPrinter,
        });
      }
    }, this.config.printerRefreshIntervalMs);
    this.printerTimer.unref();

    if (this.updater && this.config.autoUpdateEnabled) {
      const jitterMs = Math.round(this.config.updateInitialDelayMs * (0.8 + Math.random() * 0.4));
      this.updateInitialTimer = setTimeout(() => {
        void this.runUpdateCheck();
      }, jitterMs);
      this.updateInitialTimer.unref();

      this.updateIntervalTimer = setInterval(() => {
        void this.runUpdateCheck();
      }, this.config.updateCheckIntervalMs);
      this.updateIntervalTimer.unref();
    }
  }

  private stopTimers(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.printerTimer) {
      clearInterval(this.printerTimer);
      this.printerTimer = null;
    }
    if (this.updateInitialTimer) {
      clearTimeout(this.updateInitialTimer);
      this.updateInitialTimer = null;
    }
    if (this.updateIntervalTimer) {
      clearInterval(this.updateIntervalTimer);
      this.updateIntervalTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.revoked || this.reconnectTimer) return;
    const delay = computeBackoffWithJitter(this.reconnectAttempt++);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
    this.reconnectTimer.unref();
  }

  private send(msg: AgentToBrokerMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  getActiveAgentId(): string | null {
    return this.activeCreds?.agentId ?? null;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.stopTimers();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      const socket = this.ws;
      this.ws = null;
      await new Promise<void>((resolve) => {
        if (socket.readyState === WebSocket.CLOSED) {
          resolve();
          return;
        }
        socket.once("close", () => resolve());
        socket.close(1000, "Agent shutting down");
      });
    }
  }
}
