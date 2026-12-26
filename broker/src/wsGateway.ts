import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import {
  AgentToBrokerMessageSchema,
  WS_CLOSE_REPLACED,
  WS_CLOSE_REVOKED,
  type BrokerPrintJobMessage,
  type BrokerToAgentMessage,
  type DeviceConfig,
} from "@alo-printer/shared";
import { verifyJwt } from "./crypto.js";
import type { EventBus } from "./eventBus.js";
import type { BrokerStore } from "./store.js";

interface ConnectedAgentSocket {
  ws: WebSocket;
  agentId: string;
  tenantId: string;
  unsubscribers: Array<() => void>;
}

function rejectUpgrade(socket: Duplex, statusLine: string): void {
  socket.write(
    `HTTP/1.1 ${statusLine}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${statusLine.length}\r\n\r\n${statusLine}`
  );
  socket.destroy();
}

export class WsGateway {
  private readonly wss: WebSocketServer;
  private readonly connections = new Map<string, ConnectedAgentSocket>();
  private readonly server: Server;

  constructor(
    server: Server,
    private readonly store: BrokerStore,
    private readonly eventBus: EventBus,
    private readonly jwtSecret: string
  ) {
    this.server = server;
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
    this.server.on("upgrade", this.handleUpgrade);
  }

  private readonly handleUpgrade = (
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer
  ): void => {
    const reqUrl = new URL(req.url ?? "/", "http://localhost");
    if (reqUrl.pathname === "/ws/voice") {
      return; // Handled by LiveVoiceBridge
    }
    if (reqUrl.pathname !== "/ws/agent") {
      rejectUpgrade(socket, "404 Not Found");
      return;
    }

    // Security rule: NEVER accept auth tokens in URL query strings (they leak to logs).
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      rejectUpgrade(socket, "401 Unauthorized");
      return;
    }

    const token = authHeader.slice("Bearer ".length).trim();
    const claims = verifyJwt(token, this.jwtSecret);
    if (!claims) {
      rejectUpgrade(socket, "401 Unauthorized");
      return;
    }

    const agent = this.store.getAgent(claims.sub);
    if (!agent || agent.tenantId !== claims.tid || agent.revokedAt) {
      rejectUpgrade(socket, "403 Forbidden");
      return;
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.onConnection(ws, agent.agentId, agent.tenantId);
    });
  };

  private onConnection(ws: WebSocket, agentId: string, tenantId: string): void {
    const existing = this.connections.get(agentId);
    if (existing) {
      this.cleanupConnection(existing, false);
      existing.ws.close(WS_CLOSE_REPLACED, "Replaced by new connection");
    }

    const unsubscribers: Array<() => void> = [];
    const conn: ConnectedAgentSocket = { ws, agentId, tenantId, unsubscribers };
    this.connections.set(agentId, conn);
    this.store.setAgentOnline(agentId, true);

    unsubscribers.push(
      this.eventBus.subscribe(`agent:${agentId}:job`, (payload) => {
        const msg = payload as BrokerPrintJobMessage;
        this.send(ws, msg);
      })
    );

    unsubscribers.push(
      this.eventBus.subscribe(`agent:${agentId}:revoke`, (payload) => {
        const { reason } = (payload as { reason?: string }) ?? {};
        this.send(ws, {
          type: "agent.revoked",
          reason: reason ?? "revoked_by_admin",
        });
        ws.close(WS_CLOSE_REVOKED, reason ?? "revoked");
      })
    );

    unsubscribers.push(
      this.eventBus.subscribe(`agent:${agentId}:check_update`, () => {
        this.send(ws, { type: "agent.check_update" });
      })
    );

    unsubscribers.push(
      this.eventBus.subscribe(`agent:${agentId}:restart`, (payload) => {
        const { reason } = (payload as { reason?: string }) ?? {};
        this.send(ws, {
          type: "agent.restart",
          reason: reason ?? "requested_by_admin",
        });
      })
    );

    unsubscribers.push(
      this.eventBus.subscribe(`agent:${agentId}:config`, (payload) => {
        const config = payload as DeviceConfig;
        this.send(ws, {
          type: "agent.config",
          config,
        });
      })
    );

    const agent = this.store.getAgent(agentId);
    this.send(ws, {
      type: "broker.welcome",
      agentId,
      tenantId,
      label: agent?.label ?? "Agent",
      serverTime: Date.now(),
      ...(agent?.deviceConfig ? { deviceConfig: agent.deviceConfig } : {}),
    });

    this.store.audit({
      tenantId,
      actor: `agent:${agentId}`,
      action: "AGENT_CONNECTED",
      agentId,
    });

    ws.on("message", (raw) => {
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(raw.toString("utf8"));
      } catch {
        ws.close(1003, "Invalid JSON");
        return;
      }

      const parsed = AgentToBrokerMessageSchema.safeParse(parsedJson);
      if (!parsed.success) {
        return;
      }

      const msg = parsed.data;
      switch (msg.type) {
        case "agent.hello": {
          this.store.updateAgentHello(agentId, {
            version: msg.version,
            hostname: msg.hostname,
            platform: msg.platform,
            printers: msg.printers,
            defaultLabelPrinter: msg.defaultLabelPrinter,
            supportedFormats: msg.supportedFormats,
            fwTarget: msg.fwTarget,
            updateStatus: msg.updateStatus,
          });
          break;
        }
        case "agent.preferences": {
          this.store.updateAgentDefaultPrinter(agentId, msg.defaultLabelPrinter);
          break;
        }
        case "agent.update_status": {
          this.store.updateAgentUpdateStatus(agentId, msg.updateStatus);
          if (msg.updateStatus.state === "staged_for_restart" || msg.updateStatus.state === "error") {
            this.store.audit({
              tenantId,
              actor: `agent:${agentId}`,
              action:
                msg.updateStatus.state === "staged_for_restart"
                  ? "AGENT_UPDATE_STAGED"
                  : "AGENT_UPDATE_ERROR",
              agentId,
              meta: {
                currentVersion: msg.updateStatus.currentVersion,
                stagedVersion: msg.updateStatus.stagedVersion,
                error: msg.updateStatus.error,
              },
            });
          }
          break;
        }
        case "agent.printers": {
          this.store.updateAgentPrinters(agentId, msg.printers);
          if (msg.defaultLabelPrinter !== undefined) {
            this.store.updateAgentDefaultPrinter(agentId, msg.defaultLabelPrinter);
          }
          break;
        }
        case "job.status": {
          const job = this.store.getJob(msg.jobId);
          // Zero-trust check: an agent may only update status of jobs assigned to itself & its tenant.
          if (!job || job.agentId !== agentId || job.tenantId !== tenantId) {
            return;
          }
          this.store.updateJobStatus(msg.jobId, msg.status, msg.error);
          this.store.touchAgent(agentId);
          this.store.audit({
            tenantId,
            actor: `agent:${agentId}`,
            action: `JOB_${msg.status.toUpperCase()}`,
            agentId,
            jobId: msg.jobId,
            meta: msg.error ? { error: msg.error } : undefined,
          });
          break;
        }
        case "ping": {
          this.store.touchAgent(agentId);
          this.send(ws, { type: "pong", ts: msg.ts });
          break;
        }
      }
    });

    ws.on("close", () => {
      const current = this.connections.get(agentId);
      if (current === conn) {
        this.cleanupConnection(conn, true);
      }
    });

    ws.on("error", () => {
      const current = this.connections.get(agentId);
      if (current === conn) {
        this.cleanupConnection(conn, true);
      }
    });
  }

  private cleanupConnection(
    conn: ConnectedAgentSocket,
    markOffline: boolean
  ): void {
    for (const unsub of conn.unsubscribers) {
      unsub();
    }
    conn.unsubscribers.length = 0;

    if (this.connections.get(conn.agentId) === conn) {
      this.connections.delete(conn.agentId);
    }
    if (markOffline) {
      this.store.setAgentOnline(conn.agentId, false);
      this.store.audit({
        tenantId: conn.tenantId,
        actor: `agent:${conn.agentId}`,
        action: "AGENT_DISCONNECTED",
        agentId: conn.agentId,
      });
    }
  }

  private send(ws: WebSocket, message: BrokerToAgentMessage): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(message));
    }
  }

  isAgentOnline(agentId: string): boolean {
    const conn = this.connections.get(agentId);
    return !!conn && conn.ws.readyState === WebSocket.OPEN;
  }

  async publishRevoke(agentId: string, reason: string): Promise<void> {
    await this.eventBus.publish(`agent:${agentId}:revoke`, { reason });
  }

  async publishJob(agentId: string, job: BrokerPrintJobMessage): Promise<void> {
    await this.eventBus.publish(`agent:${agentId}:job`, job);
  }

  async publishCheckUpdate(agentId: string): Promise<void> {
    await this.eventBus.publish(`agent:${agentId}:check_update`, {});
  }

  async publishRestart(agentId: string, reason?: string): Promise<void> {
    await this.eventBus.publish(`agent:${agentId}:restart`, { reason });
  }

  async publishConfig(agentId: string, config: DeviceConfig): Promise<void> {
    await this.eventBus.publish(`agent:${agentId}:config`, config);
  }

  close(): void {
    this.server.off("upgrade", this.handleUpgrade);
    for (const conn of this.connections.values()) {
      this.cleanupConnection(conn, false);
      conn.ws.terminate();
    }
    this.wss.close();
  }
}
