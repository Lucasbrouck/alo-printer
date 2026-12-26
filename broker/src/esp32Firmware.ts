import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { OtaChannel } from "@alo-printer/shared";
import { sha256Hex } from "./crypto.js";

export interface Esp32FirmwareRecord {
  target: string;
  channel: OtaChannel;
  version: string;
  sha256: string;
  size: number;
  notes?: string;
  uploadedAt: number;
  filename: string;
}

const TARGET_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
const MIN_BIN_BYTES = 1024;
const MAX_BIN_BYTES = 4 * 1024 * 1024;

export class Esp32FirmwareStore {
  private readonly baseDir: string;
  private readonly indexPath: string;
  private readonly records = new Map<string, Esp32FirmwareRecord>();

  constructor(baseDir?: string) {
    this.baseDir =
      baseDir ?? path.join(os.tmpdir(), `alo-printer-esp32-firmware-${process.pid}`);
    this.indexPath = path.join(this.baseDir, "index.json");
    this.loadIndex();
  }

  private key(target: string, channel: OtaChannel): string {
    return `${target}__${channel}`;
  }

  private loadIndex(): void {
    if (!fs.existsSync(this.indexPath)) {
      return;
    }
    try {
      const raw = fs.readFileSync(this.indexPath, "utf8");
      const parsed = JSON.parse(raw) as { records?: Esp32FirmwareRecord[] };
      for (const rec of parsed.records ?? []) {
        if (rec && rec.target && rec.channel && rec.filename) {
          this.records.set(this.key(rec.target, rec.channel), rec);
        }
      }
    } catch (err) {
      console.warn(
        `[Esp32FirmwareStore] Failed to load index from ${this.indexPath}:`,
        err instanceof Error ? err.message : err
      );
    }
  }

  private saveIndex(): void {
    fs.mkdirSync(this.baseDir, { recursive: true });
    const tmpPath = `${this.indexPath}.tmp`;
    const payload = JSON.stringify({ records: this.listAll() }, null, 2);
    fs.writeFileSync(tmpPath, payload, "utf8");
    fs.renameSync(tmpPath, this.indexPath);
  }

  publish(input: {
    target: string;
    channel: OtaChannel;
    version: string;
    notes?: string;
    data: Buffer;
  }): Esp32FirmwareRecord {
    const target = input.target.trim().toLowerCase();
    if (!TARGET_RE.test(target)) {
      throw new Error("Target inválido (use apenas letras minúsculas, números e hífen)");
    }
    const channel: OtaChannel = input.channel === "beta" ? "beta" : "stable";
    const version = input.version.trim().slice(0, 40);
    if (!version) {
      throw new Error("Versão do firmware obrigatória");
    }
    if (!Buffer.isBuffer(input.data) || input.data.length < MIN_BIN_BYTES) {
      throw new Error("Arquivo de firmware muito pequeno ou inválido");
    }
    if (input.data.length > MAX_BIN_BYTES) {
      throw new Error("Arquivo de firmware excede o limite de 4 MB");
    }
    if (input.data[0] !== 0xe9) {
      throw new Error("Binário inválido: header ESP32 (0xE9) não encontrado");
    }

    fs.mkdirSync(this.baseDir, { recursive: true });
    const filename = `${target}__${channel}.bin`;
    const destPath = path.join(this.baseDir, filename);
    const tmpPath = `${destPath}.tmp`;
    fs.writeFileSync(tmpPath, input.data);
    fs.renameSync(tmpPath, destPath);

    const record: Esp32FirmwareRecord = {
      target,
      channel,
      version,
      sha256: sha256Hex(input.data),
      size: input.data.length,
      notes: input.notes?.trim() ? input.notes.trim().slice(0, 300) : undefined,
      uploadedAt: Date.now(),
      filename,
    };
    this.records.set(this.key(target, channel), record);
    this.saveIndex();
    return record;
  }

  getLatest(target: string, channel: OtaChannel): Esp32FirmwareRecord | null {
    const normalizedTarget = target.trim().toLowerCase();
    if (!TARGET_RE.test(normalizedTarget)) return null;
    const normalizedChannel: OtaChannel = channel === "beta" ? "beta" : "stable";
    return this.records.get(this.key(normalizedTarget, normalizedChannel)) ?? null;
  }

  listAll(): Esp32FirmwareRecord[] {
    return [...this.records.values()].sort((a, b) => b.uploadedAt - a.uploadedAt);
  }

  readBinary(
    target: string,
    channel: OtaChannel
  ): { record: Esp32FirmwareRecord; data: Buffer } | null {
    const record = this.getLatest(target, channel);
    if (!record) return null;
    const fullPath = path.join(this.baseDir, record.filename);
    if (!fs.existsSync(fullPath)) return null;
    return { record, data: fs.readFileSync(fullPath) };
  }
}
