import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  DeviceConfigSchema,
  type AgentUpdateStatus,
  type DeviceConfig,
  type DeviceConfigPatch,
  type JobStatusValue,
  type PrintFormat,
  type PrinterInfo,
  type ScaleMode,
} from "@alo-printer/shared";
import {
  generateOpaqueToken,
  generateUserCode,
  normalizeUserCode,
  sha256Hex,
  signJwt,
} from "./crypto.js";

export interface TenantRecord {
  tenantId: string;
  name: string;
  demoToken: string;
  adminEmail: string;
}

export interface PairingSession {
  deviceCode: string;
  userCode: string;
  hostname: string;
  platform: string;
  version: string;
  hardwareId?: string;
  createdAt: number;
  expiresAt: number;
  status: "pending" | "approved" | "consumed";
  approvedTenantId?: string;
  approvedLabel?: string;
  approvedBy?: string;
  issuedAgentId?: string;
}

export interface PreApprovedPairing {
  userCode: string;
  tenantId: string;
  label: string;
  actor: string;
  createdAt: number;
  expiresAt: number;
}

export interface AgentRecord {
  agentId: string;
  tenantId: string;
  label: string;
  hostname: string;
  platform: string;
  version: string;
  hardwareId?: string;
  claimCode?: string;
  printers: PrinterInfo[];
  defaultLabelPrinter?: string | null;
  supportedFormats?: PrintFormat[];
  fwTarget?: string;
  deviceConfig?: DeviceConfig;
  updateStatus?: AgentUpdateStatus;
  online: boolean;
  createdAt: number;
  lastSeenAt: number;
  revokedAt?: number;
  revokeReason?: string;
  activeRefreshTokenHash: string;
  usedRefreshTokenHashes: Set<string>;
}

export interface PrintJobRecord {
  jobId: string;
  tenantId: string;
  agentId: string;
  printerName: string;
  copies: number;
  scaleMode: ScaleMode;
  format?: PrintFormat;
  sha256: string;
  status: JobStatusValue;
  title: string;
  widthMm: number;
  heightMm: number;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  error?: string;
}

export interface AuditLogEntry {
  id: string;
  ts: number;
  tenantId: string;
  actor: string;
  action: string;
  agentId?: string;
  jobId?: string;
  meta?: Record<string, string | number | boolean | undefined>;
}

export type PublicAgentView = Omit<
  AgentRecord,
  "activeRefreshTokenHash" | "usedRefreshTokenHashes"
>;

export interface IssuedCredentials {
  agentId: string;
  tenantId: string;
  label: string;
  accessToken: string;
  accessTokenExpiresAt: number;
  refreshToken: string;
}

export type RotateResult =
  | { ok: true; credentials: IssuedCredentials }
  | { ok: false; reason: "invalid" | "revoked" | "refresh_reuse"; agentId?: string; tenantId?: string };

interface PersistedAgentRecord extends Omit<AgentRecord, "usedRefreshTokenHashes"> {
  usedRefreshTokenHashes: string[];
}

interface PersistedBrokerState {
  version: 1;
  agents: PersistedAgentRecord[];
  preApproved: PreApprovedPairing[];
  jobs: PrintJobRecord[];
  auditLogs: AuditLogEntry[];
}

export class BrokerStore {
  private readonly tenantsByToken = new Map<string, TenantRecord>();
  private readonly tenantsById = new Map<string, TenantRecord>();
  private readonly pairingByDeviceCode = new Map<string, PairingSession>();
  private readonly pairingByUserCode = new Map<string, PairingSession>();
  private readonly preApprovedByUserCode = new Map<string, PreApprovedPairing>();
  private readonly claimedByCode = new Map<string, string>();
  private readonly claimedByHardwareId = new Map<string, string>();
  private readonly agents = new Map<string, AgentRecord>();
  private readonly agentIdByRefreshHash = new Map<string, string>();
  private readonly jobs = new Map<string, PrintJobRecord>();
  private readonly auditLogs: AuditLogEntry[] = [];

  constructor(
    private readonly jwtSecret: string,
    private readonly accessTokenTtlSec: number,
    private readonly pairCodeTtlMs: number,
    private readonly stateFilePath?: string
  ) {
    this.seedDemoTenants();
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    if (!this.stateFilePath || !fs.existsSync(this.stateFilePath)) {
      return;
    }
    try {
      const raw = fs.readFileSync(this.stateFilePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedBrokerState>;
      if (!parsed || parsed.version !== 1) {
        return;
      }

      const now = Date.now();
      for (const a of parsed.agents ?? []) {
        const usedSet = new Set<string>(a.usedRefreshTokenHashes ?? []);
        const agent: AgentRecord = {
          ...a,
          online: false,
          usedRefreshTokenHashes: usedSet,
        };
        this.agents.set(agent.agentId, agent);
        if (agent.activeRefreshTokenHash) {
          this.agentIdByRefreshHash.set(agent.activeRefreshTokenHash, agent.agentId);
        }
        for (const oldHash of usedSet) {
          this.agentIdByRefreshHash.set(oldHash, agent.agentId);
        }
        if (!agent.revokedAt) {
          if (agent.claimCode) {
            this.claimedByCode.set(agent.claimCode, agent.agentId);
          }
          if (agent.hardwareId) {
            this.claimedByHardwareId.set(agent.hardwareId, agent.agentId);
          }
        }
      }

      for (const pre of parsed.preApproved ?? []) {
        if (pre && pre.userCode && now <= pre.expiresAt) {
          this.preApprovedByUserCode.set(pre.userCode, pre);
        }
      }

      for (const job of parsed.jobs ?? []) {
        if (job && job.jobId) {
          this.jobs.set(job.jobId, job);
        }
      }

      if (Array.isArray(parsed.auditLogs)) {
        this.auditLogs.push(...parsed.auditLogs.slice(0, 300));
      }
    } catch (err) {
      console.warn(
        `[BrokerStore] Failed to load state from ${this.stateFilePath}:`,
        err instanceof Error ? err.message : err
      );
    }
  }

  private persistToDisk(): void {
    if (!this.stateFilePath) {
      return;
    }
    try {
      const dir = path.dirname(this.stateFilePath);
      fs.mkdirSync(dir, { recursive: true });
      const recentJobs = [...this.jobs.values()]
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, 100);
      const snapshot: PersistedBrokerState = {
        version: 1,
        agents: [...this.agents.values()].map((a) => ({
          ...a,
          online: false,
          usedRefreshTokenHashes: [...a.usedRefreshTokenHashes],
        })),
        preApproved: [...this.preApprovedByUserCode.values()],
        jobs: recentJobs,
        auditLogs: this.auditLogs.slice(0, 300),
      };
      const tmpPath = `${this.stateFilePath}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(snapshot), "utf8");
      fs.renameSync(tmpPath, this.stateFilePath);
    } catch (err) {
      console.warn(
        `[BrokerStore] Failed to persist state to ${this.stateFilePath}:`,
        err instanceof Error ? err.message : err
      );
    }
  }

  private seedDemoTenants(): void {
    const demoTenants: TenantRecord[] = [
      {
        tenantId: "tenant-matriz",
        name: "Alô Chefia — Matriz",
        demoToken: "demo-admin-matriz",
        adminEmail: "admin@matriz.alochefia.demo",
      },
      {
        tenantId: "tenant-filial",
        name: "Alô Chefia — Filial Centro",
        demoToken: "demo-admin-filial",
        adminEmail: "admin@filial.alochefia.demo",
      },
    ];

    for (const t of demoTenants) {
      this.tenantsByToken.set(t.demoToken, t);
      this.tenantsById.set(t.tenantId, t);
    }
  }

  listDemoTenants(): TenantRecord[] {
    return [...this.tenantsById.values()];
  }

  getTenantByToken(token: string): TenantRecord | null {
    return this.tenantsByToken.get(token) ?? null;
  }

  getTenantById(tenantId: string): TenantRecord | null {
    return this.tenantsById.get(tenantId) ?? null;
  }

  audit(entry: Omit<AuditLogEntry, "id" | "ts">): AuditLogEntry {
    const record: AuditLogEntry = {
      id: crypto.randomUUID(),
      ts: Date.now(),
      ...entry,
    };
    this.auditLogs.unshift(record);
    if (this.auditLogs.length > 500) {
      this.auditLogs.length = 500;
    }
    return record;
  }

  listAuditLogs(tenantId: string, limit = 80): AuditLogEntry[] {
    return this.auditLogs
      .filter((entry) => entry.tenantId === tenantId)
      .slice(0, limit);
  }

  isHardwareOrCodeClaimed(preferredUserCode?: string, hardwareId?: string): boolean {
    if (hardwareId && this.claimedByHardwareId.has(hardwareId)) {
      return true;
    }
    if (preferredUserCode) {
      const normalized = normalizeUserCode(preferredUserCode);
      if (this.claimedByCode.has(normalized)) {
        return true;
      }
    }
    return false;
  }

  createPairingSession(input: {
    hostname: string;
    platform: string;
    version: string;
    preferredUserCode?: string;
    hardwareId?: string;
  }): PairingSession {
    this.sweepExpiredPairings();

    let userCode = "";
    if (input.preferredUserCode) {
      const normalized = normalizeUserCode(input.preferredUserCode);
      if (/^[A-Z0-9]{3}-[A-Z0-9]{3}$/.test(normalized)) {
        const existing = this.pairingByUserCode.get(normalized);
        if (existing && existing.status === "pending") {
          this.deletePairing(existing);
        }
        userCode = normalized;
      }
    }

    if (!userCode) {
      userCode = generateUserCode();
      while (this.pairingByUserCode.has(userCode) || this.claimedByCode.has(userCode)) {
        userCode = generateUserCode();
      }
    }

    const session: PairingSession = {
      deviceCode: generateOpaqueToken(32),
      userCode,
      hostname: input.hostname,
      platform: input.platform,
      version: input.version,
      hardwareId: input.hardwareId,
      createdAt: Date.now(),
      expiresAt: Date.now() + this.pairCodeTtlMs,
      status: "pending",
    };

    const preApproved = this.preApprovedByUserCode.get(userCode);
    if (preApproved && Date.now() <= preApproved.expiresAt) {
      this.preApprovedByUserCode.delete(userCode);
      session.status = "approved";
      session.approvedTenantId = preApproved.tenantId;
      session.approvedLabel = preApproved.label;
      session.approvedBy = preApproved.actor;

      this.audit({
        tenantId: preApproved.tenantId,
        actor: preApproved.actor,
        action: "PAIRING_PREAPPROVED_MATCHED",
        meta: {
          userCode: session.userCode,
          hostname: session.hostname,
          platform: session.platform,
          label: preApproved.label,
        },
      });
      this.persistToDisk();
    }

    this.pairingByDeviceCode.set(session.deviceCode, session);
    this.pairingByUserCode.set(session.userCode, session);
    return session;
  }

  approvePairing(input: {
    userCode: string;
    tenantId: string;
    label: string;
    actor: string;
  }):
    | { ok: true; preApproved: false; session: PairingSession }
    | { ok: true; preApproved: true; userCode: string; label: string }
    | { ok: false; reason: "not_found" | "expired" | "already_used" | "already_claimed" } {
    this.sweepExpiredPairings();
    const normalized = normalizeUserCode(input.userCode);

    // Claim Once protection: reject claiming a hardware code already owned by an active agent
    if (this.claimedByCode.has(normalized)) {
      this.audit({
        tenantId: input.tenantId,
        actor: input.actor,
        action: "SECURITY_CLAIM_ALREADY_OWNED",
        meta: { userCode: normalized },
      });
      return { ok: false, reason: "already_claimed" };
    }

    const session = this.pairingByUserCode.get(normalized);
    if (!session) {
      // Allow 10-minute pre-approval when a device displays its pairing code
      // before its Wi-Fi finishes connecting (e.g., ESP32 captive portal).
      if (/^[A-Z0-9]{3}-[A-Z0-9]{3}$/.test(normalized)) {
        const now = Date.now();
        this.preApprovedByUserCode.set(normalized, {
          userCode: normalized,
          tenantId: input.tenantId,
          label: input.label,
          actor: input.actor,
          createdAt: now,
          expiresAt: now + Math.max(this.pairCodeTtlMs, 600_000),
        });
        this.audit({
          tenantId: input.tenantId,
          actor: input.actor,
          action: "PAIRING_PREAPPROVED",
          meta: {
            userCode: normalized,
            label: input.label,
          },
        });
        this.persistToDisk();
        return { ok: true, preApproved: true, userCode: normalized, label: input.label };
      }
      return { ok: false, reason: "not_found" };
    }
    if (Date.now() > session.expiresAt) {
      this.deletePairing(session);
      return { ok: false, reason: "expired" };
    }
    if (session.status !== "pending") {
      return { ok: false, reason: "already_used" };
    }

    session.status = "approved";
    session.approvedTenantId = input.tenantId;
    session.approvedLabel = input.label;
    session.approvedBy = input.actor;

    this.audit({
      tenantId: input.tenantId,
      actor: input.actor,
      action: "PAIRING_APPROVED",
      meta: {
        userCode: session.userCode,
        hostname: session.hostname,
        platform: session.platform,
        label: input.label,
      },
    });

    return { ok: true, preApproved: false, session };
  }

  pollPairing(
    deviceCode: string
  ):
    | { status: "pending" }
    | { status: "expired" }
    | { status: "approved"; credentials: IssuedCredentials } {
    this.sweepExpiredPairings();
    const session = this.pairingByDeviceCode.get(deviceCode);
    if (!session) {
      return { status: "expired" };
    }
    if (Date.now() > session.expiresAt) {
      this.deletePairing(session);
      return { status: "expired" };
    }
    if (session.status === "pending") {
      return { status: "pending" };
    }
    if (session.status === "consumed" || !session.approvedTenantId || !session.approvedLabel) {
      return { status: "expired" };
    }

    session.status = "consumed";
    this.deletePairing(session);

    // Defensive Claim Once check at issuance time
    if (
      this.claimedByCode.has(session.userCode) ||
      (session.hardwareId && this.claimedByHardwareId.has(session.hardwareId))
    ) {
      return { status: "expired" };
    }

    const agentId = crypto.randomUUID();
    const refreshToken = generateOpaqueToken(32);
    const refreshHash = sha256Hex(refreshToken);

    const agent: AgentRecord = {
      agentId,
      tenantId: session.approvedTenantId,
      label: session.approvedLabel,
      hostname: session.hostname,
      platform: session.platform,
      version: session.version,
      hardwareId: session.hardwareId,
      claimCode: session.userCode,
      printers: [],
      online: false,
      createdAt: Date.now(),
      lastSeenAt: Date.now(),
      activeRefreshTokenHash: refreshHash,
      usedRefreshTokenHashes: new Set(),
    };

    this.agents.set(agentId, agent);
    this.agentIdByRefreshHash.set(refreshHash, agentId);
    this.claimedByCode.set(session.userCode, agentId);
    if (session.hardwareId) {
      this.claimedByHardwareId.set(session.hardwareId, agentId);
    }

    const { token: accessToken, expiresAtMs } = signJwt(
      { sub: agentId, tid: agent.tenantId, typ: "agent_access" },
      this.jwtSecret,
      this.accessTokenTtlSec
    );

    this.audit({
      tenantId: agent.tenantId,
      actor: `agent:${agentId}`,
      action: "AGENT_PAIRED",
      agentId,
      meta: { label: agent.label, hostname: agent.hostname, platform: agent.platform },
    });
    this.persistToDisk();

    return {
      status: "approved",
      credentials: {
        agentId,
        tenantId: agent.tenantId,
        label: agent.label,
        accessToken,
        accessTokenExpiresAt: expiresAtMs,
        refreshToken,
      },
    };
  }

  rotateRefreshToken(refreshToken: string): RotateResult {
    const hash = sha256Hex(refreshToken);
    const agentId = this.agentIdByRefreshHash.get(hash);
    if (!agentId) {
      return { ok: false, reason: "invalid" };
    }

    const agent = this.agents.get(agentId);
    if (!agent) {
      return { ok: false, reason: "invalid" };
    }

    // Reuse detection: if an already-rotated refresh token is presented again,
    // treat as compromised token theft and immediately revoke the device.
    if (agent.usedRefreshTokenHashes.has(hash)) {
      this.revokeAgent(agent.agentId, agent.tenantId, "security:refresh_token_reuse", "refresh_token_reuse");
      this.audit({
        tenantId: agent.tenantId,
        actor: "system:security",
        action: "SECURITY_REFRESH_REUSE",
        agentId: agent.agentId,
        meta: { reason: "Previously rotated refresh token replayed; device revoked." },
      });
      this.persistToDisk();
      return {
        ok: false,
        reason: "refresh_reuse",
        agentId: agent.agentId,
        tenantId: agent.tenantId,
      };
    }

    if (agent.revokedAt) {
      return {
        ok: false,
        reason: "revoked",
        agentId: agent.agentId,
        tenantId: agent.tenantId,
      };
    }

    if (agent.activeRefreshTokenHash !== hash) {
      return { ok: false, reason: "invalid" };
    }

    // Rotate refresh token atomically
    agent.usedRefreshTokenHashes.add(hash);
    const newRefreshToken = generateOpaqueToken(32);
    const newRefreshHash = sha256Hex(newRefreshToken);
    agent.activeRefreshTokenHash = newRefreshHash;
    this.agentIdByRefreshHash.set(newRefreshHash, agent.agentId);

    const { token: accessToken, expiresAtMs } = signJwt(
      { sub: agent.agentId, tid: agent.tenantId, typ: "agent_access" },
      this.jwtSecret,
      this.accessTokenTtlSec
    );

    this.audit({
      tenantId: agent.tenantId,
      actor: `agent:${agent.agentId}`,
      action: "TOKEN_ROTATED",
      agentId: agent.agentId,
    });
    this.persistToDisk();

    return {
      ok: true,
      credentials: {
        agentId: agent.agentId,
        tenantId: agent.tenantId,
        label: agent.label,
        accessToken,
        accessTokenExpiresAt: expiresAtMs,
        refreshToken: newRefreshToken,
      },
    };
  }

  getAgent(agentId: string): AgentRecord | null {
    return this.agents.get(agentId) ?? null;
  }

  listAgentsForTenant(tenantId: string): PublicAgentView[] {
    return [...this.agents.values()]
      .filter((a) => a.tenantId === tenantId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((a) => this.toPublicAgent(a));
  }

  toPublicAgent(agent: AgentRecord): PublicAgentView {
    const {
      activeRefreshTokenHash: _active,
      usedRefreshTokenHashes: _used,
      ...pub
    } = agent;
    return pub;
  }

  setAgentOnline(agentId: string, online: boolean): void {
    const agent = this.agents.get(agentId);
    if (!agent) return;
    agent.online = online;
    agent.lastSeenAt = Date.now();
  }

  touchAgent(agentId: string): void {
    const agent = this.agents.get(agentId);
    if (!agent) return;
    agent.lastSeenAt = Date.now();
  }

  updateAgentHello(
    agentId: string,
    info: {
      version: string;
      hostname: string;
      platform: string;
      printers: PrinterInfo[];
      defaultLabelPrinter?: string | null;
      supportedFormats?: PrintFormat[];
      fwTarget?: string;
      updateStatus?: AgentUpdateStatus;
    }
  ): void {
    const agent = this.agents.get(agentId);
    if (!agent) return;
    agent.version = info.version;
    agent.hostname = info.hostname;
    agent.platform = info.platform;
    agent.printers = info.printers;
    if (info.defaultLabelPrinter !== undefined) {
      agent.defaultLabelPrinter = info.defaultLabelPrinter;
    }
    if (info.supportedFormats !== undefined) {
      agent.supportedFormats = info.supportedFormats;
    }
    if (info.fwTarget !== undefined) {
      agent.fwTarget = info.fwTarget;
    }
    if (info.updateStatus) {
      agent.updateStatus = info.updateStatus;
    }
    agent.lastSeenAt = Date.now();
    agent.online = true;
    this.persistToDisk();
  }

  updateAgentConfig(
    agentId: string,
    tenantId: string,
    patch: DeviceConfigPatch,
    actor: string
  ): { agent: AgentRecord; config: DeviceConfig } | null {
    const agent = this.agents.get(agentId);
    if (!agent || agent.tenantId !== tenantId || agent.revokedAt) {
      return null;
    }
    const merged = DeviceConfigSchema.parse({
      ...(agent.deviceConfig ?? {}),
      ...patch,
    });
    agent.deviceConfig = merged;
    agent.lastSeenAt = Date.now();
    this.audit({
      tenantId,
      actor,
      action: "AGENT_CONFIG_UPDATED",
      agentId,
      meta: {
        printFormat: merged.printFormat,
        labelSize: `${merged.labelWidthMm}x${merged.labelHeightMm}mm`,
        defaultExpiryDays: merged.defaultExpiryDays,
        voiceEnabled: merged.voiceEnabled,
        wakeWordCutoff: merged.wakeWordCutoff,
        otaAutoUpdate: merged.otaAutoUpdate,
        otaChannel: merged.otaChannel,
      },
    });
    this.persistToDisk();
    return { agent, config: merged };
  }

  updateAgentDefaultPrinter(agentId: string, printerName: string | null): void {
    const agent = this.agents.get(agentId);
    if (!agent) return;
    agent.defaultLabelPrinter = printerName;
    agent.lastSeenAt = Date.now();
    this.persistToDisk();
  }

  updateAgentUpdateStatus(agentId: string, updateStatus: AgentUpdateStatus): void {
    const agent = this.agents.get(agentId);
    if (!agent) return;
    agent.updateStatus = updateStatus;
    agent.lastSeenAt = Date.now();
    this.persistToDisk();
  }

  updateAgentPrinters(agentId: string, printers: PrinterInfo[]): void {
    const agent = this.agents.get(agentId);
    if (!agent) return;
    agent.printers = printers;
    agent.lastSeenAt = Date.now();
    this.persistToDisk();
  }

  revokeAgent(
    agentId: string,
    tenantId: string,
    actor: string,
    reason = "revoked_by_admin"
  ): AgentRecord | null {
    const agent = this.agents.get(agentId);
    if (!agent || agent.tenantId !== tenantId) {
      return null;
    }
    if (!agent.revokedAt) {
      agent.revokedAt = Date.now();
      agent.revokeReason = reason;
      agent.online = false;
      // Release Claim Once locks so the device can be legitimately moved/re-claimed in another store
      if (agent.claimCode && this.claimedByCode.get(agent.claimCode) === agent.agentId) {
        this.claimedByCode.delete(agent.claimCode);
      }
      if (agent.hardwareId && this.claimedByHardwareId.get(agent.hardwareId) === agent.agentId) {
        this.claimedByHardwareId.delete(agent.hardwareId);
      }
      this.audit({
        tenantId,
        actor,
        action: "AGENT_REVOKED",
        agentId,
        meta: { reason, claimCode: agent.claimCode },
      });
      this.persistToDisk();
    }
    return agent;
  }

  createJob(job: PrintJobRecord): PrintJobRecord {
    this.jobs.set(job.jobId, job);
    this.persistToDisk();
    return job;
  }

  getJob(jobId: string): PrintJobRecord | null {
    return this.jobs.get(jobId) ?? null;
  }

  updateJobStatus(
    jobId: string,
    status: JobStatusValue,
    error?: string
  ): PrintJobRecord | null {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    job.status = status;
    job.updatedAt = Date.now();
    if (error !== undefined) {
      job.error = error;
    }
    this.persistToDisk();
    return job;
  }

  listJobsForTenant(tenantId: string, limit = 50): PrintJobRecord[] {
    return [...this.jobs.values()]
      .filter((j) => j.tenantId === tenantId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit);
  }

  private deletePairing(session: PairingSession): void {
    this.pairingByDeviceCode.delete(session.deviceCode);
    this.pairingByUserCode.delete(session.userCode);
  }

  private sweepExpiredPairings(): void {
    const now = Date.now();
    for (const session of this.pairingByDeviceCode.values()) {
      if (now > session.expiresAt) {
        this.deletePairing(session);
      }
    }
    for (const [code, pre] of this.preApprovedByUserCode.entries()) {
      if (now > pre.expiresAt) {
        this.preApprovedByUserCode.delete(code);
      }
    }
  }
}
