import { decryptBuffer, encryptBuffer, sha256Hex } from "./crypto.js";

export type ConsumeBlobResult =
  | { ok: true; data: Buffer; sha256: string; tenantId: string; agentId: string }
  | { ok: false; reason: "not_found" | "expired" | "already_consumed" };

export interface ObjectStore {
  put(params: {
    jobId: string;
    tenantId: string;
    agentId: string;
    data: Buffer;
    ttlMs: number;
  }): Promise<{ sha256: string; expiresAt: number }>;
  getAndConsume(jobId: string): Promise<ConsumeBlobResult>;
  delete(jobId: string): Promise<void>;
  sweepExpired(): number;
  close(): void;
}

interface StoredBlobEntry {
  ciphertext: Buffer | null;
  sha256: string;
  tenantId: string;
  agentId: string;
  expiresAt: number;
  consumed: boolean;
}

/**
 * Local encrypted ephemeral ObjectStore using AES-256-GCM.
 *
 * Production replacement:
 *   Swap this implementation for Amazon S3 / GCS / Cloudflare R2 with KMS
 *   encryption-at-rest, bucket lifecycle auto-delete (1h), and IAM-scoped
 *   pre-signed URLs.
 */
export class LocalEncryptedObjectStore implements ObjectStore {
  private readonly entries = new Map<string, StoredBlobEntry>();
  private readonly key: Buffer;
  private readonly sweeper: NodeJS.Timeout;

  constructor(encryptionKey: Buffer, sweepIntervalMs = 60_000) {
    this.key = encryptionKey;
    this.sweeper = setInterval(() => this.sweepExpired(), sweepIntervalMs);
    this.sweeper.unref();
  }

  async put(params: {
    jobId: string;
    tenantId: string;
    agentId: string;
    data: Buffer;
    ttlMs: number;
  }): Promise<{ sha256: string; expiresAt: number }> {
    const sha256 = sha256Hex(params.data);
    const expiresAt = Date.now() + params.ttlMs;
    const ciphertext = encryptBuffer(params.data, this.key);

    this.entries.set(params.jobId, {
      ciphertext,
      sha256,
      tenantId: params.tenantId,
      agentId: params.agentId,
      expiresAt,
      consumed: false,
    });

    return { sha256, expiresAt };
  }

  async getAndConsume(jobId: string): Promise<ConsumeBlobResult> {
    const entry = this.entries.get(jobId);
    if (!entry) {
      return { ok: false, reason: "not_found" };
    }
    if (entry.consumed) {
      return { ok: false, reason: "already_consumed" };
    }
    if (Date.now() > entry.expiresAt) {
      entry.ciphertext = null;
      this.entries.delete(jobId);
      return { ok: false, reason: "expired" };
    }
    if (!entry.ciphertext) {
      return { ok: false, reason: "already_consumed" };
    }

    // Atomic single-use transition: mark consumed and wipe ciphertext immediately.
    const encrypted = entry.ciphertext;
    entry.consumed = true;
    entry.ciphertext = null;

    const data = decryptBuffer(encrypted, this.key);
    return {
      ok: true,
      data,
      sha256: entry.sha256,
      tenantId: entry.tenantId,
      agentId: entry.agentId,
    };
  }

  async delete(jobId: string): Promise<void> {
    const entry = this.entries.get(jobId);
    if (entry) {
      entry.ciphertext = null;
      this.entries.delete(jobId);
    }
  }

  sweepExpired(): number {
    const now = Date.now();
    let removed = 0;
    for (const [id, entry] of this.entries.entries()) {
      if (now > entry.expiresAt) {
        entry.ciphertext = null;
        this.entries.delete(id);
        removed++;
      }
    }
    return removed;
  }

  close(): void {
    clearInterval(this.sweeper);
    for (const entry of this.entries.values()) {
      entry.ciphertext = null;
    }
    this.entries.clear();
  }
}
