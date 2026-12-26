import crypto from "node:crypto";
import http from "node:http";
import path from "node:path";
import express, { type NextFunction, type Request, type Response } from "express";
import {
  CreatePrintJobRequestSchema,
  DeviceConfigPatchSchema,
  DeviceConfigSchema,
  LabelPayloadSchema,
  OtaChannelSchema,
  PairApproveRequestSchema,
  PairInitRequestSchema,
  PairPollRequestSchema,
  PlatformKeySchema,
  TokenRefreshRequestSchema,
  type BrokerPrintJobMessage,
  type PrintFormat,
} from "@alo-printer/shared";
import { loadBrokerConfig, type BrokerConfig } from "./config.js";
import {
  signBlobUrlParams,
  verifyBlobUrlParams,
  verifyJwt,
} from "./crypto.js";
import { InMemoryEventBus, type EventBus } from "./eventBus.js";
import { Esp32FirmwareStore } from "./esp32Firmware.js";
import { LiveVoiceBridge, type VoicePrintToolInput } from "./liveVoiceBridge.js";
import { generateLabelPdf } from "./labelGenerator.js";
import {
  generateLabelEscPos,
  generateLabelTspl,
  generateTsplCalibrateGap,
} from "./rawLabelGenerator.js";
import { LocalEncryptedObjectStore, type ObjectStore } from "./objectStore.js";
import { SlidingWindowRateLimiter } from "./rateLimit.js";
import { ReleaseService, ReleaseUnavailableError } from "./releases.js";
import { BrokerStore, type TenantRecord } from "./store.js";
import { processVoiceCommand } from "./voiceAssistant.js";
import { WsGateway } from "./wsGateway.js";

interface AuthedRequest extends Request {
  tenant?: TenantRecord;
}

export interface BrokerInstance {
  app: express.Express;
  server: http.Server;
  config: BrokerConfig;
  store: BrokerStore;
  objectStore: ObjectStore;
  eventBus: EventBus;
  wsGateway: WsGateway;
  releaseService: ReleaseService;
  listen(): Promise<{ port: number; baseUrl: string }>;
  close(): Promise<void>;
}

function formatBrazilDateOffset(offsetDays = 0): string {
  const dt = new Date(Date.now() + offsetDays * 86_400_000);
  return new Intl.DateTimeFormat("pt-BR", {
    timeZone: "America/Sao_Paulo",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(dt);
}

function getBaseUrl(req: Request, config: BrokerConfig): string {
  if (config.publicBaseUrl) {
    return config.publicBaseUrl.replace(/\/$/, "");
  }
  const proto =
    (req.headers["x-forwarded-proto"] as string | undefined)?.split(",")[0]?.trim() ||
    req.protocol ||
    "http";
  const host = req.headers.host || `127.0.0.1:${config.port}`;
  return `${proto}://${host}`;
}

export function createBrokerServer(
  configOverrides: Partial<BrokerConfig> = {}
): BrokerInstance {
  const config = loadBrokerConfig(configOverrides);
  const store = new BrokerStore(
    config.jwtSecret,
    config.accessTokenTtlSec,
    config.pairCodeTtlMs,
    config.stateFilePath
  );
  const objectStore = new LocalEncryptedObjectStore(config.blobEncryptionKey);
  const esp32Firmware = new Esp32FirmwareStore(
    config.stateFilePath
      ? path.join(path.dirname(config.stateFilePath), "esp32-firmware")
      : undefined
  );
  const eventBus = new InMemoryEventBus();
  const printRateLimiter = new SlidingWindowRateLimiter(
    config.rateLimitMaxJobs,
    config.rateLimitWindowMs
  );
  const pairRateLimiter = new SlidingWindowRateLimiter(
    config.pairRateLimitMaxPerMin,
    60_000
  );

  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "64kb" }));

  // Baseline security headers
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    next();
  });

  const server = http.createServer(app);
  const wsGateway = new WsGateway(server, store, eventBus, config.jwtSecret);
  const releaseService = new ReleaseService(config);

  const dispatchVoicePrintJob = async (params: {
    agent: NonNullable<ReturnType<BrokerStore["getAgent"]>>;
    tenantName: string;
    input: VoicePrintToolInput;
    reqHostHeader?: string;
    reqProto?: string;
  }): Promise<{
    jobId: string;
    copies: number;
    title: string;
    manipulatedAt: string;
    expiry: string;
  }> => {
    const { agent, tenantName, input, reqHostHeader, reqProto } = params;
    const dc = agent.deviceConfig;
    const defaultExpiryDays = dc?.defaultExpiryDays ?? 5;
    const manipulatedAt = formatBrazilDateOffset(0);
    let expiry: string;
    const rawExpiry = input.validade?.trim();
    if (rawExpiry && /\d{2}\/\d{2}\/\d{2,4}/.test(rawExpiry)) {
      expiry = rawExpiry.slice(0, 20);
    } else if (rawExpiry) {
      expiry = rawExpiry.slice(0, 20);
    } else if (
      typeof input.validadeDias === "number" &&
      Number.isFinite(input.validadeDias) &&
      input.validadeDias >= 1
    ) {
      expiry = formatBrazilDateOffset(Math.min(365, Math.round(input.validadeDias)));
    } else {
      expiry = formatBrazilDateOffset(defaultExpiryDays);
    }

    const labelParsed = LabelPayloadSchema.parse({
      title: input.produto.toUpperCase().slice(0, 36),
      subtitle: input.observacao ? input.observacao.slice(0, 60) : undefined,
      batch: input.lote ? input.lote.slice(0, 30) : undefined,
      manipulatedAt,
      expiry,
      widthMm: dc?.labelWidthMm ?? 60,
      heightMm: dc?.labelHeightMm ?? 40,
    });
    const copies = Math.max(1, Math.min(20, Math.round(input.copias ?? 1)));
    const effectivePrinterName =
      agent.defaultLabelPrinter ??
      agent.printers[0]?.name ??
      "Impressora Dedicada (ESP32)";
    const effectiveFormat: PrintFormat =
      dc?.printFormat && dc.printFormat !== "pdf"
        ? dc.printFormat
        : agent.supportedFormats?.includes("tspl") &&
            agent.supportedFormats[0] === "tspl"
          ? "tspl"
          : "escpos";

    const jobId = crypto.randomUUID();
    const payloadBuffer =
      effectiveFormat === "tspl"
        ? generateLabelTspl(labelParsed, {
            tenantName,
            jobRef: jobId,
            copies,
            gapMm: dc?.gapMm,
            density: dc?.density,
            speed: dc?.speed,
            tear: dc?.tear,
            tsplMode: dc?.tsplMode,
          })
        : generateLabelEscPos(labelParsed, {
            tenantName,
            jobRef: jobId,
            copies,
            mode: dc?.escposMode ?? "gap",
          });

    const { sha256 } = await objectStore.put({
      jobId,
      tenantId: agent.tenantId,
      agentId: agent.agentId,
      data: payloadBuffer,
      ttlMs: config.blobTtlMs,
    });

    const now = Date.now();
    const jobExpiresAt = now + config.jobTtlMs;
    const online = wsGateway.isAgentOnline(agent.agentId);

    store.createJob({
      jobId,
      tenantId: agent.tenantId,
      agentId: agent.agentId,
      printerName: effectivePrinterName,
      copies,
      scaleMode: "noscale",
      format: effectiveFormat,
      sha256,
      status: online ? "dispatched" : "queued",
      title: labelParsed.title,
      widthMm: labelParsed.widthMm,
      heightMm: labelParsed.heightMm,
      createdBy: "voice-assistant",
      createdAt: now,
      updatedAt: now,
      expiresAt: jobExpiresAt,
    });

    store.audit({
      tenantId: agent.tenantId,
      actor: "voice-assistant",
      action: online ? "VOICE_JOB_DISPATCHED" : "JOB_QUEUED_OFFLINE",
      agentId: agent.agentId,
      jobId,
      meta: {
        printerName: effectivePrinterName,
        copies,
        format: effectiveFormat,
        title: labelParsed.title,
      },
    });

    if (online) {
      const expSec = Math.floor(Date.now() / 1000) + config.signedUrlTtlSec;
      const sig = signBlobUrlParams(jobId, expSec, config.blobSigningSecret);
      const baseUrl = config.publicBaseUrl
        ? config.publicBaseUrl.replace(/\/$/, "")
        : `${reqProto ?? "http"}://${reqHostHeader ?? `127.0.0.1:${config.port}`}`;
      const downloadUrl = `${baseUrl}/api/blobs/${jobId}?exp=${expSec}&sig=${sig}`;

      const msg: BrokerPrintJobMessage = {
        type: "print.job",
        jobId,
        printerName: effectivePrinterName,
        downloadUrl,
        sha256,
        copies,
        scaleMode: "noscale",
        format: effectiveFormat,
        expiresAt: jobExpiresAt,
      };
      await wsGateway.publishJob(agent.agentId, msg);
    }

    return { jobId, copies, title: labelParsed.title, manipulatedAt, expiry };
  };

  const liveVoiceBridge = new LiveVoiceBridge(
    server,
    store,
    config,
    dispatchVoicePrintJob
  );

  // Tenant auth middleware (demo header; replace with SaaS OIDC/JWT in production)
  const requireTenant = (
    req: AuthedRequest,
    res: Response,
    next: NextFunction
  ): void => {
    const token = req.header("x-demo-tenant-token");
    if (!token) {
      res.status(401).json({ error: "Missing X-Demo-Tenant-Token header" });
      return;
    }
    const tenant = store.getTenantByToken(token);
    if (!tenant) {
      res.status(401).json({ error: "Invalid tenant credentials" });
      return;
    }
    req.tenant = tenant;
    next();
  };

  // --- Public / Health / Demo Metadata ---
  app.get("/api/health", (_req, res) => {
    res.json({ ok: true, ts: Date.now() });
  });

  app.get("/api/demo/tenants", (_req, res) => {
    res.json({
      tenants: store.listDemoTenants().map((t) => ({
        tenantId: t.tenantId,
        name: t.name,
        demoToken: t.demoToken,
      })),
    });
  });

  // --- Public Installer Distribution & Signed Auto-Update Manifest ---
  app.get("/api/releases/latest", async (req, res) => {
    try {
      const osHint =
        (typeof req.query.os === "string" ? req.query.os : undefined) ??
        req.header("sec-ch-ua-platform")?.replaceAll('"', "");
      const archHint =
        (typeof req.query.arch === "string" ? req.query.arch : undefined) ??
        req.header("sec-ch-ua-arch")?.replaceAll('"', "");
      const userAgent = req.header("user-agent") ?? "";

      const payload = await releaseService.getLatestWithRecommendation({
        os: osHint,
        arch: archHint,
        userAgent,
      });
      res.setHeader("Cache-Control", "no-cache");
      res.json(payload);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to load latest release";
      res.status(502).json({ error: msg });
    }
  });

  app.get("/api/releases/manifest.json", async (_req, res) => {
    try {
      const bundle = await releaseService.getSignedManifest();
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache");
      res.send(bundle.manifestJson);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to load manifest";
      res.status(502).json({ error: msg });
    }
  });

  app.get("/api/releases/manifest.json.sig", async (_req, res) => {
    try {
      const bundle = await releaseService.getSignedManifest();
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache");
      res.send(bundle.signatureBase64);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to load signature";
      res.status(502).json({ error: msg });
    }
  });

  app.get("/api/releases/download/:platformKey", async (req, res) => {
    const parsed = PlatformKeySchema.safeParse(req.params.platformKey);
    if (!parsed.success) {
      res.status(400).json({ error: "Unsupported platform key" });
      return;
    }

    try {
      const target = await releaseService.getDownloadTarget(parsed.data);
      if (!target) {
        res.status(404).json({ error: "Installer not available for this platform" });
        return;
      }
      if (target.type === "redirect") {
        res.redirect(302, target.url);
        return;
      }
      res.setHeader("Content-Type", "application/octet-stream");
      res.setHeader("Content-Disposition", `attachment; filename="${target.filename}"`);
      res.setHeader("X-Content-SHA256", target.sha256);
      res.setHeader("Cache-Control", "no-cache");
      res.send(target.data);
    } catch (err) {
      if (err instanceof ReleaseUnavailableError) {
        res.status(503).json({
          error:
            "Instalador oficial ainda está sendo compilado no GitHub Actions. Tente novamente em instantes.",
        });
        return;
      }
      const msg = err instanceof Error ? err.message : "Failed to download installer";
      res.status(502).json({ error: msg });
    }
  });

  // --- OAuth Device Flow Pairing (RFC 8628 style) ---
  app.post("/api/agents/pair/init", (req, res) => {
    const ip = req.ip ?? req.socket.remoteAddress ?? "unknown";
    const rl = pairRateLimiter.consume(`pair-init:${ip}`);
    if (!rl.allowed) {
      res.status(429).json({ error: "Too many pairing attempts" });
      return;
    }

    const parsed = PairInitRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid pairing payload", details: parsed.error.flatten() });
      return;
    }

    if (store.isHardwareOrCodeClaimed(parsed.data.preferredUserCode, parsed.data.hardwareId)) {
      res.status(409).json({
        error:
          "Aparelho já está vinculado a outra conta. Desvincule na conta anterior antes de vincular novamente.",
        code: "ALREADY_CLAIMED",
      });
      return;
    }

    const session = store.createPairingSession(parsed.data);
    res.status(201).json({
      deviceCode: session.deviceCode,
      userCode: session.userCode,
      expiresInSec: Math.round((session.expiresAt - Date.now()) / 1000),
      pollIntervalSec: 2,
    });
  });

  app.post("/api/agents/pair/poll", (req, res) => {
    const parsed = PairPollRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid deviceCode" });
      return;
    }

    const result = store.pollPairing(parsed.data.deviceCode);
    if (result.status === "pending") {
      res.status(202).json({ status: "pending" });
      return;
    }
    if (result.status === "expired") {
      res.status(410).json({ status: "expired", error: "Pairing code expired or invalid" });
      return;
    }

    res.json({
      status: "approved",
      ...result.credentials,
    });
  });

  app.post("/api/agents/token/refresh", async (req, res) => {
    const parsed = TokenRefreshRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid refreshToken" });
      return;
    }

    const result = store.rotateRefreshToken(parsed.data.refreshToken);
    if (!result.ok) {
      if (result.reason === "refresh_reuse" && result.agentId) {
        await wsGateway.publishRevoke(result.agentId, "security:refresh_token_reuse");
        res.status(401).json({
          error: "Refresh token reuse detected. Device has been revoked.",
          code: "REFRESH_REUSE_REVOKED",
        });
        return;
      }
      if (result.reason === "revoked") {
        res.status(403).json({ error: "Device has been revoked", code: "AGENT_REVOKED" });
        return;
      }
      res.status(401).json({ error: "Invalid refresh token" });
      return;
    }

    res.json(result.credentials);
  });

  // --- Authenticated Tenant Admin Endpoints ---
  app.post("/api/agents/pair/approve", requireTenant, (req: AuthedRequest, res) => {
    const parsed = PairApproveRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid approval request", details: parsed.error.flatten() });
      return;
    }

    const result = store.approvePairing({
      userCode: parsed.data.userCode,
      tenantId: req.tenant!.tenantId,
      label: parsed.data.label,
      actor: req.tenant!.adminEmail,
    });

    if (!result.ok) {
      if (result.reason === "already_claimed") {
        res.status(409).json({
          error:
            "Este código já está vinculado a outra conta. Desvincule na conta antiga antes de vincular novamente.",
          code: "ALREADY_CLAIMED",
        });
        return;
      }
      const status = result.reason === "not_found" ? 404 : 409;
      res.status(status).json({ error: `Pairing code ${result.reason}` });
      return;
    }

    res.json({
      ok: true,
      userCode: result.preApproved ? result.userCode : result.session.userCode,
      hostname: result.preApproved
        ? "Aguardando aparelho conectar..."
        : result.session.hostname,
      platform: result.preApproved ? "esp32-s3" : result.session.platform,
      label: result.preApproved ? result.label : result.session.approvedLabel,
      preApproved: result.preApproved,
    });
  });

  app.get("/api/agents", requireTenant, (req: AuthedRequest, res) => {
    const agents = store.listAgentsForTenant(req.tenant!.tenantId).map((agent) => ({
      ...agent,
      online: wsGateway.isAgentOnline(agent.agentId),
    }));
    res.json({ agents });
  });

  app.post("/api/agents/:agentId/revoke", requireTenant, async (req: AuthedRequest, res) => {
    const agentId = String(req.params.agentId);
    const reason =
      typeof req.body?.reason === "string" && req.body.reason.trim()
        ? req.body.reason.trim().slice(0, 120)
        : "revoked_by_admin";

    const revoked = store.revokeAgent(
      agentId,
      req.tenant!.tenantId,
      req.tenant!.adminEmail,
      reason
    );
    if (!revoked) {
      res.status(404).json({ error: "Agent not found in this tenant" });
      return;
    }

    await wsGateway.publishRevoke(agentId, reason);
    res.json({ ok: true, agent: store.toPublicAgent(revoked) });
  });

  app.post("/api/agents/:agentId/check-update", requireTenant, async (req: AuthedRequest, res) => {
    const agentId = String(req.params.agentId);
    const agent = store.getAgent(agentId);
    if (!agent) {
      res.status(404).json({ error: "Agent not found" });
      return;
    }
    if (agent.tenantId !== req.tenant!.tenantId) {
      res.status(403).json({ error: "Forbidden: agent belongs to another tenant" });
      return;
    }
    if (agent.revokedAt) {
      res.status(409).json({ error: "Agent has been revoked" });
      return;
    }
    store.audit({
      tenantId: req.tenant!.tenantId,
      actor: req.tenant!.adminEmail,
      action: "AGENT_CHECK_UPDATE_REQUESTED",
      agentId,
    });
    await wsGateway.publishCheckUpdate(agentId);
    res.json({ ok: true, online: wsGateway.isAgentOnline(agentId) });
  });

  app.post("/api/agents/:agentId/restart", requireTenant, async (req: AuthedRequest, res) => {
    const agentId = String(req.params.agentId);
    const agent = store.getAgent(agentId);
    if (!agent) {
      res.status(404).json({ error: "Agent not found" });
      return;
    }
    if (agent.tenantId !== req.tenant!.tenantId) {
      res.status(403).json({ error: "Forbidden: agent belongs to another tenant" });
      return;
    }
    if (agent.revokedAt) {
      res.status(409).json({ error: "Agent has been revoked" });
      return;
    }
    const reason =
      typeof req.body?.reason === "string" && req.body.reason.trim()
        ? req.body.reason.trim().slice(0, 120)
        : "requested_by_admin";
    store.audit({
      tenantId: req.tenant!.tenantId,
      actor: req.tenant!.adminEmail,
      action: "AGENT_RESTART_REQUESTED",
      agentId,
      meta: { reason },
    });
    await wsGateway.publishRestart(agentId, reason);
    res.json({ ok: true, online: wsGateway.isAgentOnline(agentId) });
  });

  // --- Remote Cloud Device Configuration (minimal hardware setup) ---
  app.get("/api/agents/:agentId/config", requireTenant, (req: AuthedRequest, res) => {
    const agentId = String(req.params.agentId);
    const agent = store.getAgent(agentId);
    if (!agent) {
      res.status(404).json({ error: "Agent not found" });
      return;
    }
    if (agent.tenantId !== req.tenant!.tenantId) {
      res.status(403).json({ error: "Forbidden: agent belongs to another tenant" });
      return;
    }
    const configView = DeviceConfigSchema.parse(agent.deviceConfig ?? {});
    res.json({ config: configView, customized: Boolean(agent.deviceConfig) });
  });

  app.patch("/api/agents/:agentId/config", requireTenant, async (req: AuthedRequest, res) => {
    const agentId = String(req.params.agentId);
    const tenant = req.tenant!;
    const agent = store.getAgent(agentId);
    if (!agent) {
      res.status(404).json({ error: "Agent not found" });
      return;
    }
    if (agent.tenantId !== tenant.tenantId) {
      store.audit({
        tenantId: tenant.tenantId,
        actor: tenant.adminEmail,
        action: "SECURITY_CROSS_TENANT_DENIED",
        agentId,
      });
      res.status(403).json({ error: "Forbidden: agent belongs to another tenant" });
      return;
    }
    if (agent.revokedAt) {
      res.status(409).json({ error: "Agent has been revoked" });
      return;
    }
    const parsed = DeviceConfigPatchSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Configuração inválida", details: parsed.error.flatten() });
      return;
    }
    const updated = store.updateAgentConfig(
      agentId,
      tenant.tenantId,
      parsed.data,
      tenant.adminEmail
    );
    if (!updated) {
      res.status(404).json({ error: "Agent not found" });
      return;
    }
    const online = wsGateway.isAgentOnline(agentId);
    if (online) {
      await wsGateway.publishConfig(agentId, updated.config);
    }
    res.json({ ok: true, config: updated.config, online });
  });

  // --- ESP32 OTA Firmware Distribution (Upload + Manifest + Download) ---
  app.post(
    "/api/firmware/esp32/upload",
    requireTenant,
    express.raw({ type: ["application/octet-stream"], limit: "4mb" }),
    async (req: AuthedRequest, res) => {
      const target = typeof req.query.target === "string" ? req.query.target.trim() : "";
      const version = typeof req.query.version === "string" ? req.query.version.trim() : "";
      const channelParsed = OtaChannelSchema.safeParse(
        typeof req.query.channel === "string" ? req.query.channel : "stable"
      );
      const notes = typeof req.query.notes === "string" ? req.query.notes : undefined;
      const rollout = String(req.query.rollout ?? "true") !== "false";

      if (!channelParsed.success) {
        res.status(400).json({ error: "Canal inválido (use 'stable' ou 'beta')" });
        return;
      }
      if (!Buffer.isBuffer(req.body)) {
        res.status(400).json({ error: "Envie o binário com Content-Type: application/octet-stream" });
        return;
      }

      try {
        const record = esp32Firmware.publish({
          target,
          channel: channelParsed.data,
          version,
          notes,
          data: req.body,
        });
        store.audit({
          tenantId: req.tenant!.tenantId,
          actor: req.tenant!.adminEmail,
          action: "ESP32_FIRMWARE_PUBLISHED",
          meta: {
            target: record.target,
            channel: record.channel,
            version: record.version,
            size: record.size,
          },
        });

        let notifiedAgents = 0;
        if (rollout) {
          const tenantAgents = store.listAgentsForTenant(req.tenant!.tenantId);
          for (const a of tenantAgents) {
            if (a.revokedAt) continue;
            if (!wsGateway.isAgentOnline(a.agentId)) continue;
            if (a.fwTarget !== record.target) continue;
            const agentChannel = a.deviceConfig?.otaChannel ?? "stable";
            if (agentChannel !== record.channel) continue;
            await wsGateway.publishCheckUpdate(a.agentId);
            notifiedAgents++;
          }
        }

        res.status(201).json({ ok: true, firmware: record, notifiedAgents });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Erro ao publicar firmware ESP32";
        res.status(400).json({ error: msg });
      }
    }
  );

  app.get("/api/firmware/esp32/list", requireTenant, (_req, res) => {
    res.json({ firmwares: esp32Firmware.listAll() });
  });

  app.get("/api/agents/firmware/latest", (req, res) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      res.status(401).json({ error: "Missing agent Bearer token" });
      return;
    }
    const claims = verifyJwt(
      authHeader.slice("Bearer ".length).trim(),
      config.jwtSecret
    );
    if (!claims) {
      res.status(401).json({ error: "Invalid or expired agent token" });
      return;
    }
    const agent = store.getAgent(claims.sub);
    if (!agent || agent.tenantId !== claims.tid || agent.revokedAt) {
      res.status(403).json({ error: "Agent revoked or not found" });
      return;
    }

    const target =
      (typeof req.query.target === "string" && req.query.target.trim()) ||
      agent.fwTarget ||
      "";
    const channelParsed = OtaChannelSchema.safeParse(
      (typeof req.query.channel === "string" && req.query.channel.trim()) ||
        agent.deviceConfig?.otaChannel ||
        "stable"
    );
    const channel = channelParsed.success ? channelParsed.data : "stable";

    if (!target) {
      res.json({ available: false, target: "", channel });
      return;
    }

    const record = esp32Firmware.getLatest(target, channel);
    if (!record) {
      res.json({ available: false, target, channel });
      return;
    }

    const baseUrl = getBaseUrl(req, config);
    const downloadUrl = `${baseUrl}/api/agents/firmware/download/${encodeURIComponent(record.target)}/${encodeURIComponent(record.channel)}`;
    res.setHeader("Cache-Control", "no-store");
    res.json({
      available: true,
      target: record.target,
      channel: record.channel,
      version: record.version,
      sha256: record.sha256,
      size: record.size,
      notes: record.notes,
      downloadUrl,
    });
  });

  app.get("/api/agents/firmware/download/:target/:channel", (req, res) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      res.status(401).json({ error: "Missing agent Bearer token" });
      return;
    }
    const claims = verifyJwt(
      authHeader.slice("Bearer ".length).trim(),
      config.jwtSecret
    );
    if (!claims) {
      res.status(401).json({ error: "Invalid or expired agent token" });
      return;
    }
    const agent = store.getAgent(claims.sub);
    if (!agent || agent.tenantId !== claims.tid || agent.revokedAt) {
      res.status(403).json({ error: "Agent revoked or not found" });
      return;
    }

    const target = String(req.params.target);
    const channelParsed = OtaChannelSchema.safeParse(String(req.params.channel));
    if (!channelParsed.success) {
      res.status(400).json({ error: "Invalid channel" });
      return;
    }

    const found = esp32Firmware.readBinary(target, channelParsed.data);
    if (!found) {
      res.status(404).json({ error: "Firmware not found" });
      return;
    }

    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("Content-Length", String(found.data.length));
    res.setHeader("X-Firmware-SHA256", found.record.sha256);
    res.setHeader("Cache-Control", "no-store");
    res.send(found.data);
  });

  app.post("/api/agents/:agentId/calibrate-gap", requireTenant, async (req: AuthedRequest, res) => {
    const agentId = String(req.params.agentId);
    const tenant = req.tenant!;
    const agent = store.getAgent(agentId);

    if (!agent) {
      res.status(404).json({ error: "Agent not found" });
      return;
    }
    if (agent.tenantId !== tenant.tenantId) {
      store.audit({
        tenantId: tenant.tenantId,
        actor: tenant.adminEmail,
        action: "SECURITY_CROSS_TENANT_DENIED",
        agentId,
      });
      res.status(403).json({ error: "Forbidden: agent belongs to another tenant" });
      return;
    }
    if (agent.revokedAt) {
      res.status(409).json({ error: "Agent has been revoked" });
      return;
    }

    const rawW = Number(req.body?.widthMm);
    const rawH = Number(req.body?.heightMm);
    const rawG = Number(req.body?.gapMm);
    const widthMm = Number.isFinite(rawW) ? Math.max(20, Math.min(210, rawW)) : 60;
    const heightMm = Number.isFinite(rawH) ? Math.max(15, Math.min(297, rawH)) : 40;
    const gapMm = Number.isFinite(rawG) ? Math.max(0, Math.min(20, rawG)) : 3;

    const jobId = crypto.randomUUID();
    const effectivePrinterName =
      agent.defaultLabelPrinter ?? agent.printers[0]?.name ?? "Impressora Dedicada (ESP32)";
    const payloadBuffer = generateTsplCalibrateGap(widthMm, heightMm, gapMm);

    const { sha256 } = await objectStore.put({
      jobId,
      tenantId: tenant.tenantId,
      agentId,
      data: payloadBuffer,
      ttlMs: config.blobTtlMs,
    });

    const now = Date.now();
    const jobExpiresAt = now + config.jobTtlMs;
    const online = wsGateway.isAgentOnline(agentId);

    const job = store.createJob({
      jobId,
      tenantId: tenant.tenantId,
      agentId,
      printerName: effectivePrinterName,
      copies: 1,
      scaleMode: "noscale",
      format: "tspl",
      sha256,
      status: online ? "dispatched" : "queued",
      title: "Calibração Sensor GAP",
      widthMm,
      heightMm,
      createdBy: tenant.adminEmail,
      createdAt: now,
      updatedAt: now,
      expiresAt: jobExpiresAt,
    });

    store.audit({
      tenantId: tenant.tenantId,
      actor: tenant.adminEmail,
      action: online ? "JOB_DISPATCHED" : "JOB_QUEUED_OFFLINE",
      agentId,
      jobId,
      meta: {
        printerName: effectivePrinterName,
        copies: 1,
        format: "tspl",
        size: `${widthMm}x${heightMm}mm`,
        gapMm,
      },
    });

    if (online) {
      const expSec = Math.floor(Date.now() / 1000) + config.signedUrlTtlSec;
      const sig = signBlobUrlParams(jobId, expSec, config.blobSigningSecret);
      const baseUrl = getBaseUrl(req, config);
      const downloadUrl = `${baseUrl}/api/blobs/${jobId}?exp=${expSec}&sig=${sig}`;

      const msg: BrokerPrintJobMessage = {
        type: "print.job",
        jobId,
        printerName: effectivePrinterName,
        downloadUrl,
        sha256,
        copies: 1,
        scaleMode: "noscale",
        format: "tspl",
        expiresAt: jobExpiresAt,
      };
      await wsGateway.publishJob(agentId, msg);
    }

    res.status(201).json({
      job,
      agentOnline: online,
    });
  });

  // --- Voice Assistant (Alô Voice: WAV in -> Gemini -> Print Job + 16kHz PCM TTS out) ---
  app.post(
    "/api/agents/voice/command",
    express.raw({ type: ["audio/wav", "application/octet-stream"], limit: "512kb" }),
    async (req, res) => {
      const authHeader = req.headers.authorization;
      if (!authHeader || !authHeader.startsWith("Bearer ")) {
        res.status(401).json({ error: "Missing agent Bearer token" });
        return;
      }
      const claims = verifyJwt(
        authHeader.slice("Bearer ".length).trim(),
        config.jwtSecret
      );
      if (!claims) {
        res.status(401).json({ error: "Invalid or expired agent token" });
        return;
      }

      const agent = store.getAgent(claims.sub);
      if (!agent || agent.revokedAt) {
        res.status(403).json({ error: "Agent revoked or not found" });
        return;
      }

      if (!config.geminiApiKey) {
        res.status(503).json({ error: "GEMINI_API_KEY não configurada no Broker" });
        return;
      }

      const wavAudio = req.body;
      if (
        !Buffer.isBuffer(wavAudio) ||
        wavAudio.length < 44 ||
        wavAudio.subarray(0, 4).toString("ascii") !== "RIFF"
      ) {
        res.status(400).json({ error: "Áudio WAV inválido" });
        return;
      }

      const tenantName =
        store.listDemoTenants().find((t) => t.tenantId === agent.tenantId)?.name ??
        agent.label ??
        "Alô Chefia";

      try {
        const result = await processVoiceCommand({
          wavAudio,
          tenantName,
          config,
        });

        let createdJobId: string | undefined;
        let createdCopies = 0;

        if (result.intent === "print_label" && result.print) {
          const reqProto =
            (req.headers["x-forwarded-proto"] as string | undefined)?.split(",")[0]?.trim() ||
            req.protocol ||
            "http";
          const created = await dispatchVoicePrintJob({
            agent,
            tenantName,
            reqHostHeader: req.headers.host,
            reqProto,
            input: {
              produto: result.print.title,
              observacao: result.print.subtitle,
              lote: result.print.batch,
              validade: result.print.expiry,
              copias: result.print.copies,
            },
          });
          createdJobId = created.jobId;
          createdCopies = created.copies;
        }

        res.setHeader("Content-Type", "audio/l16; rate=16000; channels=1");
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("X-Alo-Intent", result.intent);
        res.setHeader(
          "X-Alo-Transcript",
          encodeURIComponent(result.transcript.slice(0, 140))
        );
        res.setHeader(
          "X-Alo-Reply",
          encodeURIComponent(result.replyText.slice(0, 200))
        );
        if (createdJobId) {
          res.setHeader("X-Alo-Job-Id", createdJobId);
          res.setHeader("X-Alo-Copies", String(createdCopies));
        }
        res.setHeader("Content-Length", String(result.audioPcm16k.length));
        res.status(200).send(result.audioPcm16k);
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : "Erro ao processar comando de voz";
        console.error("[VOICE] Erro em /api/agents/voice/command:", msg);
        res.status(502).json({ error: msg });
      }
    }
  );

  app.post("/api/print-jobs", requireTenant, async (req: AuthedRequest, res) => {
    const parsed = CreatePrintJobRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid print job request", details: parsed.error.flatten() });
      return;
    }

    const {
      agentId,
      printerName,
      copies,
      scaleMode,
      format,
      escposMode,
      gapMm,
      density,
      speed,
      tear,
      tsplMode,
      label,
    } = parsed.data;
    const tenant = req.tenant!;
    const agent = store.getAgent(agentId);

    // Strict multi-tenant isolation: never allow cross-tenant routing
    if (!agent) {
      res.status(404).json({ error: "Agent not found" });
      return;
    }
    if (agent.tenantId !== tenant.tenantId) {
      store.audit({
        tenantId: tenant.tenantId,
        actor: tenant.adminEmail,
        action: "SECURITY_CROSS_TENANT_DENIED",
        agentId,
      });
      res.status(403).json({ error: "Forbidden: agent belongs to another tenant" });
      return;
    }
    if (agent.revokedAt) {
      res.status(409).json({ error: "Agent has been revoked" });
      return;
    }

    const effectivePrinterName = printerName ?? agent.defaultLabelPrinter ?? undefined;
    if (!effectivePrinterName) {
      res.status(400).json({
        error:
          "Nenhuma impressora selecionada. Escolha a impressora de etiquetas no app Alô Printer ou no painel.",
      });
      return;
    }

    // Validate printer strictly against OS-enumerated printers reported by the agent
    const knownPrinter = agent.printers.some((p) => p.name === effectivePrinterName);
    if (!knownPrinter) {
      res.status(400).json({
        error: "Printer name not found in agent's registered OS printers",
      });
      return;
    }

    // Per-printer rate limit
    const rl = printRateLimiter.consume(
      `${tenant.tenantId}:${agentId}:${effectivePrinterName}`
    );
    if (!rl.allowed) {
      res.status(429).json({
        error: "Print rate limit exceeded for this printer",
        retryAfterMs: rl.retryAfterMs,
      });
      return;
    }

    const dc = agent.deviceConfig;
    const jobId = crypto.randomUUID();
    const effectiveFormat: PrintFormat =
      format ??
      (dc?.printFormat &&
      (dc.printFormat !== "pdf" || agent.supportedFormats?.includes("pdf"))
        ? dc.printFormat
        : agent.supportedFormats?.length && !agent.supportedFormats.includes("pdf")
          ? agent.supportedFormats[0]!
          : "pdf");

    const payloadBuffer =
      effectiveFormat === "escpos"
        ? generateLabelEscPos(label, {
            tenantName: tenant.name,
            jobRef: jobId,
            copies,
            mode: escposMode ?? dc?.escposMode ?? "gap",
          })
        : effectiveFormat === "tspl"
          ? generateLabelTspl(label, {
              tenantName: tenant.name,
              jobRef: jobId,
              copies,
              gapMm: gapMm ?? dc?.gapMm,
              density: density ?? dc?.density,
              speed: speed ?? dc?.speed,
              tear: tear ?? dc?.tear,
              tsplMode: tsplMode ?? dc?.tsplMode,
            })
          : await generateLabelPdf(label, {
              tenantName: tenant.name,
              jobRef: jobId,
            });

    const { sha256 } = await objectStore.put({
      jobId,
      tenantId: tenant.tenantId,
      agentId,
      data: payloadBuffer,
      ttlMs: config.blobTtlMs,
    });

    const now = Date.now();
    const jobExpiresAt = now + config.jobTtlMs;
    const online = wsGateway.isAgentOnline(agentId);

    const job = store.createJob({
      jobId,
      tenantId: tenant.tenantId,
      agentId,
      printerName: effectivePrinterName,
      copies,
      scaleMode,
      format: effectiveFormat,
      sha256,
      status: online ? "dispatched" : "queued",
      title: label.title,
      widthMm: label.widthMm,
      heightMm: label.heightMm,
      createdBy: tenant.adminEmail,
      createdAt: now,
      updatedAt: now,
      expiresAt: jobExpiresAt,
    });

    store.audit({
      tenantId: tenant.tenantId,
      actor: tenant.adminEmail,
      action: online ? "JOB_DISPATCHED" : "JOB_QUEUED_OFFLINE",
      agentId,
      jobId,
      meta: {
        printerName: effectivePrinterName,
        copies,
        format: effectiveFormat,
        size: `${label.widthMm}x${label.heightMm}mm`,
      },
    });

    if (online) {
      const expSec = Math.floor(Date.now() / 1000) + config.signedUrlTtlSec;
      const sig = signBlobUrlParams(jobId, expSec, config.blobSigningSecret);
      const baseUrl = getBaseUrl(req, config);
      const downloadUrl = `${baseUrl}/api/blobs/${jobId}?exp=${expSec}&sig=${sig}`;

      const msg: BrokerPrintJobMessage = {
        type: "print.job",
        jobId,
        printerName: effectivePrinterName,
        downloadUrl,
        sha256,
        copies,
        scaleMode,
        format: effectiveFormat,
        expiresAt: jobExpiresAt,
      };
      await wsGateway.publishJob(agentId, msg);
    }

    res.status(201).json({
      job,
      agentOnline: online,
      warning: online
        ? undefined
        : "Agent is offline. Use fallback PDF download if needed.",
    });
  });

  app.post("/api/print-jobs/preview-pdf", requireTenant, async (req: AuthedRequest, res) => {
    const parsed = LabelPayloadSchema.safeParse(req.body?.label ?? req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid label payload", details: parsed.error.flatten() });
      return;
    }

    const ref = crypto.randomUUID();
    const pdf = await generateLabelPdf(parsed.data, {
      tenantName: req.tenant!.name,
      jobRef: ref,
    });

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="etiqueta-${ref.slice(0, 8)}.pdf"`);
    res.setHeader("Cache-Control", "no-store");
    res.send(pdf);
  });

  app.get("/api/print-jobs", requireTenant, (req: AuthedRequest, res) => {
    res.json({ jobs: store.listJobsForTenant(req.tenant!.tenantId) });
  });

  app.get("/api/audit-logs", requireTenant, (req: AuthedRequest, res) => {
    res.json({ logs: store.listAuditLogs(req.tenant!.tenantId) });
  });

  // --- Data Plane: Short-Lived, Signed, Single-Use PDF Download ---
  app.get("/api/blobs/:jobId", async (req, res) => {
    const jobId = String(req.params.jobId);
    const expSec = Number(req.query.exp);
    const sig = typeof req.query.sig === "string" ? req.query.sig : "";

    const sigCheck = verifyBlobUrlParams(
      jobId,
      expSec,
      sig,
      config.blobSigningSecret
    );
    if (!sigCheck.valid) {
      res
        .status(sigCheck.reason === "expired" ? 410 : 403)
        .json({ error: `Signed URL ${sigCheck.reason}` });
      return;
    }

    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      res.status(401).json({ error: "Missing agent Bearer token" });
      return;
    }
    const claims = verifyJwt(
      authHeader.slice("Bearer ".length).trim(),
      config.jwtSecret
    );
    if (!claims) {
      res.status(401).json({ error: "Invalid or expired agent token" });
      return;
    }

    const job = store.getJob(jobId);
    if (!job || job.agentId !== claims.sub || job.tenantId !== claims.tid) {
      res.status(403).json({ error: "Forbidden for this agent" });
      return;
    }

    const agent = store.getAgent(claims.sub);
    if (!agent || agent.revokedAt) {
      res.status(403).json({ error: "Agent revoked" });
      return;
    }

    const consumed = await objectStore.getAndConsume(jobId);
    if (!consumed.ok) {
      const code =
        consumed.reason === "not_found" ? 404 : 410;
      res.status(code).json({ error: `Blob ${consumed.reason}` });
      return;
    }

    const contentType =
      job.format === "escpos" || job.format === "tspl"
        ? "application/octet-stream"
        : "application/pdf";
    res.setHeader("Content-Type", contentType);
    res.setHeader("X-Content-SHA256", consumed.sha256);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Length", String(consumed.data.length));
    res.send(consumed.data);
  });

  // --- Serve Web Demo SaaS Console ---
  app.use(express.static(config.webDemoDir));

  return {
    app,
    server,
    config,
    store,
    objectStore,
    eventBus,
    wsGateway,
    releaseService,
    listen(): Promise<{ port: number; baseUrl: string }> {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(config.port, config.host, () => {
          server.off("error", reject);
          const addr = server.address();
          const actualPort = typeof addr === "object" && addr ? addr.port : config.port;
          resolve({
            port: actualPort,
            baseUrl: `http://127.0.0.1:${actualPort}`,
          });
        });
      });
    },
    close(): Promise<void> {
      liveVoiceBridge.close();
      wsGateway.close();
      objectStore.close();
      return new Promise((resolve) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close(() => resolve());
      });
    },
  };
}
