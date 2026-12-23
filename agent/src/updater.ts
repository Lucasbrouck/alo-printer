import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  compareSemver,
  PlatformKeySchema,
  ReleaseManifestSchema,
  verifyManifestSignature,
  type AgentUpdateStatus,
  type PlatformKey,
} from "@alo-printer/shared";

interface PendingUpdateMetadata {
  version: string;
  platform: PlatformKey;
  filename: string;
  sha256: string;
  size: number;
  stagedAt: number;
}

export interface ApplyUpdateResult {
  applied: boolean;
  fromVersion?: string;
  toVersion?: string;
  appliedArtifactPath?: string;
  rejectedReason?: string;
}

export interface AgentUpdaterOptions {
  brokerUrl: string;
  dataDir: string;
  currentVersion: string;
  publicKeyPem: string;
  platformKey?: PlatformKey;
}

function sha256Hex(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function resolvePlatformKey(): PlatformKey {
  const raw = `${process.platform}-${process.arch}`;
  const parsed = PlatformKeySchema.safeParse(raw);
  if (parsed.success) {
    return parsed.data;
  }
  return "win32-x64";
}

/**
 * Cryptographically verified background auto-updater:
 * - Periodically downloads `manifest.json` + `manifest.json.sig`
 * - Mandatory Ed25519 signature check before trusting any field
 * - Downloads installer artifact, verifies exact size & SHA-256, and stages
 *   it under `<dataDir>/updates/staging/<version>/`
 * - On next startup/restart, re-verifies BOTH Ed25519 signature and SHA-256,
 *   backs up `current/` to `previous/` for rollback safety, and promotes the update.
 */
export class AgentUpdater {
  private readonly updatesDir: string;
  private readonly stagingDir: string;
  private readonly pendingPath: string;
  private readonly manifestPath: string;
  private readonly sigPath: string;
  private readonly currentDir: string;
  private readonly previousDir: string;
  private readonly appliedPath: string;
  private readonly platformKey: PlatformKey;
  private status: AgentUpdateStatus;
  private checking = false;

  constructor(private readonly options: AgentUpdaterOptions) {
    this.updatesDir = path.join(options.dataDir, "updates");
    this.stagingDir = path.join(this.updatesDir, "staging");
    this.pendingPath = path.join(this.updatesDir, "pending.json");
    this.manifestPath = path.join(this.updatesDir, "manifest.json");
    this.sigPath = path.join(this.updatesDir, "manifest.json.sig");
    this.currentDir = path.join(this.updatesDir, "current");
    this.previousDir = path.join(this.updatesDir, "previous");
    this.appliedPath = path.join(this.updatesDir, "applied.json");
    this.platformKey = options.platformKey ?? resolvePlatformKey();
    this.status = {
      state: "up_to_date",
      currentVersion: options.currentVersion,
    };
  }

  getStatus(): AgentUpdateStatus {
    return { ...this.status };
  }

  getPaths() {
    return {
      updatesDir: this.updatesDir,
      stagingDir: this.stagingDir,
      pendingPath: this.pendingPath,
      currentDir: this.currentDir,
      previousDir: this.previousDir,
      appliedPath: this.appliedPath,
    };
  }

  /**
   * Checks for a staged pending update at agent boot and promotes it only if
   * both Ed25519 signature AND artifact SHA-256 still pass verification.
   */
  async applyPendingUpdateOnStartup(): Promise<ApplyUpdateResult> {
    let pending: PendingUpdateMetadata;
    try {
      const raw = await fs.readFile(this.pendingPath, "utf8");
      pending = JSON.parse(raw) as PendingUpdateMetadata;
    } catch {
      return { applied: false };
    }

    if (compareSemver(pending.version, this.options.currentVersion) <= 0) {
      await fs.rm(this.pendingPath, { force: true });
      return { applied: false };
    }

    const versionStageDir = path.join(this.stagingDir, pending.version);
    const artifactPath = path.join(versionStageDir, path.basename(pending.filename));

    try {
      const [manifestBytes, sigBase64, artifactBytes] = await Promise.all([
        fs.readFile(this.manifestPath),
        fs.readFile(this.sigPath, "utf8"),
        fs.readFile(artifactPath),
      ]);

      // Mandatory Ed25519 re-verification on startup
      if (!verifyManifestSignature(manifestBytes, sigBase64, this.options.publicKeyPem)) {
        throw new Error("invalid_signature");
      }

      const manifest = ReleaseManifestSchema.parse(
        JSON.parse(manifestBytes.toString("utf8"))
      );
      const manifestArtifact = manifest.artifacts[pending.platform];
      if (!manifestArtifact || manifest.version !== pending.version) {
        throw new Error("manifest_mismatch");
      }

      // Mandatory SHA-256 + byte-size verification on startup
      const actualHash = sha256Hex(artifactBytes);
      if (actualHash !== manifestArtifact.sha256 || artifactBytes.length !== manifestArtifact.size) {
        throw new Error("sha256_mismatch");
      }

      // Backup current -> previous (rollback safety)
      const hasCurrent = await fs
        .access(this.currentDir)
        .then(() => true)
        .catch(() => false);
      if (hasCurrent) {
        await fs.rm(this.previousDir, { recursive: true, force: true });
        await fs.rename(this.currentDir, this.previousDir);
      }

      // Promote staged artifact into current/
      await fs.mkdir(this.currentDir, { recursive: true });
      const promotedPath = path.join(this.currentDir, path.basename(pending.filename));
      await fs.copyFile(artifactPath, promotedPath);

      await fs.writeFile(
        this.appliedPath,
        JSON.stringify(
          {
            version: pending.version,
            previousVersion: this.options.currentVersion,
            filename: path.basename(pending.filename),
            sha256: actualHash,
            appliedAt: Date.now(),
          },
          null,
          2
        ),
        "utf8"
      );

      // Clear pending & staging
      await fs.rm(this.pendingPath, { force: true });
      await fs.rm(versionStageDir, { recursive: true, force: true });

      this.status = {
        state: "up_to_date",
        currentVersion: pending.version,
        lastCheckedAt: Date.now(),
      };

      return {
        applied: true,
        fromVersion: this.options.currentVersion,
        toVersion: pending.version,
        appliedArtifactPath: promotedPath,
      };
    } catch (err) {
      // Tampered or corrupted staging bundle: wipe it immediately and refuse to apply
      await fs.rm(this.pendingPath, { force: true }).catch(() => undefined);
      await fs.rm(versionStageDir, { recursive: true, force: true }).catch(() => undefined);
      const reason = err instanceof Error ? err.message : "integrity_check_failed";
      this.status = {
        state: "error",
        currentVersion: this.options.currentVersion,
        lastCheckedAt: Date.now(),
        error: `Rejected staged update: ${reason}`,
      };
      return { applied: false, rejectedReason: reason };
    }
  }

  /**
   * Checks Broker for a newer signed release and stages it silently for the
   * next agent restart.
   */
  async checkAndStageUpdate(): Promise<AgentUpdateStatus> {
    if (this.checking) {
      return this.getStatus();
    }
    this.checking = true;
    this.status = {
      ...this.status,
      state: "checking",
      error: undefined,
    };

    try {
      const base = this.options.brokerUrl.replace(/\/$/, "");
      const [manifestRes, sigRes] = await Promise.all([
        fetch(`${base}/api/releases/manifest.json`),
        fetch(`${base}/api/releases/manifest.json.sig`),
      ]);

      if (!manifestRes.ok || !sigRes.ok) {
        throw new Error(
          `Release endpoint error (manifest=${manifestRes.status}, sig=${sigRes.status})`
        );
      }

      const manifestBytes = Buffer.from(await manifestRes.arrayBuffer());
      const sigBase64 = (await sigRes.text()).trim();

      // Mandatory Ed25519 signature verification BEFORE trusting any JSON field
      if (!verifyManifestSignature(manifestBytes, sigBase64, this.options.publicKeyPem)) {
        throw new Error("Invalid Ed25519 manifest signature");
      }

      const manifest = ReleaseManifestSchema.parse(
        JSON.parse(manifestBytes.toString("utf8"))
      );

      if (compareSemver(manifest.version, this.options.currentVersion) <= 0) {
        this.status = {
          state: "up_to_date",
          currentVersion: this.options.currentVersion,
          lastCheckedAt: Date.now(),
        };
        return this.getStatus();
      }

      const artifact = manifest.artifacts[this.platformKey];
      if (!artifact) {
        throw new Error(`No artifact available for platform ${this.platformKey}`);
      }

      const downloadUrl = artifact.url.startsWith("http")
        ? artifact.url
        : `${base}${artifact.url.startsWith("/") ? "" : "/"}${artifact.url}`;

      const artifactRes = await fetch(downloadUrl);
      if (!artifactRes.ok) {
        throw new Error(`Artifact download failed (HTTP ${artifactRes.status})`);
      }

      const artifactBytes = Buffer.from(await artifactRes.arrayBuffer());
      if (artifactBytes.length !== artifact.size) {
        throw new Error(
          `Artifact size mismatch (expected ${artifact.size}, got ${artifactBytes.length})`
        );
      }

      const actualHash = sha256Hex(artifactBytes);
      if (actualHash !== artifact.sha256) {
        throw new Error("Artifact SHA-256 mismatch; refusing to stage update");
      }

      const versionStageDir = path.join(this.stagingDir, manifest.version);
      const safeFilename = path.basename(artifact.filename);
      await fs.mkdir(versionStageDir, { recursive: true });

      const tmpArtifact = path.join(versionStageDir, `${safeFilename}.tmp`);
      const finalArtifact = path.join(versionStageDir, safeFilename);
      await fs.writeFile(tmpArtifact, artifactBytes, { mode: 0o600 });
      await fs.rename(tmpArtifact, finalArtifact);

      await fs.writeFile(this.manifestPath, manifestBytes, { mode: 0o600 });
      await fs.writeFile(this.sigPath, sigBase64, { encoding: "utf8", mode: 0o600 });

      const pending: PendingUpdateMetadata = {
        version: manifest.version,
        platform: this.platformKey,
        filename: safeFilename,
        sha256: actualHash,
        size: artifactBytes.length,
        stagedAt: Date.now(),
      };
      const tmpPending = `${this.pendingPath}.tmp`;
      await fs.writeFile(tmpPending, JSON.stringify(pending, null, 2), { mode: 0o600 });
      await fs.rename(tmpPending, this.pendingPath);

      this.status = {
        state: "staged_for_restart",
        currentVersion: this.options.currentVersion,
        stagedVersion: manifest.version,
        lastCheckedAt: Date.now(),
      };
      return this.getStatus();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Update check failed";
      this.status = {
        state: "error",
        currentVersion: this.options.currentVersion,
        lastCheckedAt: Date.now(),
        error: msg.slice(0, 280),
      };
      return this.getStatus();
    } finally {
      this.checking = false;
    }
  }
}
