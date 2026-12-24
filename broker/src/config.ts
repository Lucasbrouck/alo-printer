import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export interface BrokerConfig {
  port: number;
  host: string;
  publicBaseUrl?: string;
  jwtSecret: string;
  blobSigningSecret: string;
  blobEncryptionKey: Buffer;
  accessTokenTtlSec: number;
  refreshTokenTtlSec: number;
  signedUrlTtlSec: number;
  jobTtlMs: number;
  blobTtlMs: number;
  pairCodeTtlMs: number;
  rateLimitWindowMs: number;
  rateLimitMaxJobs: number;
  pairRateLimitMaxPerMin: number;
  webDemoDir: string;
  stateFilePath?: string;
  ephemeralSecrets: boolean;
  githubRepo?: string;
  githubToken?: string;
  releaseCacheTtlMs: number;
  demoReleaseVersion: string;
  updaterPublicKeyPem: string;
  updaterPrivateKeyPem: string;
  ephemeralUpdaterKeys: boolean;
  geminiApiKey?: string;
  geminiModel: string;
  geminiTtsModel: string;
  geminiTtsVoice: string;
  geminiLiveModel: string;
  geminiLiveVoice: string;
}

function parseEncryptionKey(raw?: string): { key: Buffer; ephemeral: boolean } {
  if (raw && /^[a-f0-9]{64}$/i.test(raw)) {
    return { key: Buffer.from(raw, "hex"), ephemeral: false };
  }
  return { key: crypto.randomBytes(32), ephemeral: true };
}

function unescapePem(raw?: string): string | undefined {
  return raw ? raw.replace(/\\n/g, "\n") : undefined;
}

export function loadBrokerConfig(overrides: Partial<BrokerConfig> = {}): BrokerConfig {
  const jwtEnv = process.env.JWT_SECRET;
  const sigEnv = process.env.BLOB_SIGNING_SECRET;
  const parsedKey = parseEncryptionKey(process.env.BLOB_ENCRYPTION_KEY);

  const pubEnv = unescapePem(process.env.UPDATER_ED25519_PUBLIC_KEY);
  const privEnv = unescapePem(process.env.UPDATER_ED25519_PRIVATE_KEY);
  let updaterPublicKeyPem = pubEnv ?? "";
  let updaterPrivateKeyPem = privEnv ?? "";
  let ephemeralUpdaterKeys = false;

  if (!updaterPublicKeyPem || !updaterPrivateKeyPem) {
    const pair = crypto.generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    updaterPublicKeyPem = pubEnv || pair.publicKey;
    updaterPrivateKeyPem = privEnv || pair.privateKey;
    ephemeralUpdaterKeys = true;
  }

  const ephemeralSecrets = !jwtEnv || !sigEnv || parsedKey.ephemeral;

  return {
    port: Number(process.env.PORT ?? 4000),
    host: process.env.HOST ?? "0.0.0.0",
    publicBaseUrl: process.env.PUBLIC_BASE_URL || undefined,
    jwtSecret: jwtEnv || crypto.randomBytes(32).toString("hex"),
    blobSigningSecret: sigEnv || crypto.randomBytes(32).toString("hex"),
    blobEncryptionKey: parsedKey.key,
    accessTokenTtlSec: Number(process.env.ACCESS_TOKEN_TTL_SEC ?? 900),
    refreshTokenTtlSec: Number(process.env.REFRESH_TOKEN_TTL_SEC ?? 2_592_000),
    signedUrlTtlSec: Number(process.env.SIGNED_URL_TTL_SEC ?? 60),
    jobTtlMs: Number(process.env.JOB_TTL_MS ?? 300_000),
    blobTtlMs: Number(process.env.BLOB_TTL_MS ?? 3_600_000),
    pairCodeTtlMs: Number(process.env.PAIR_CODE_TTL_MS ?? 300_000),
    rateLimitWindowMs: Number(process.env.RATE_LIMIT_WINDOW_MS ?? 60_000),
    rateLimitMaxJobs: Number(process.env.RATE_LIMIT_MAX_JOBS ?? 30),
    pairRateLimitMaxPerMin: Number(process.env.PAIR_RATE_LIMIT_MAX ?? 30),
    webDemoDir: path.resolve(__dirname, "../../web-demo"),
    stateFilePath: process.env.DATA_DIR
      ? path.join(process.env.DATA_DIR, "broker-state.json")
      : undefined,
    ephemeralSecrets,
    githubRepo: process.env.GITHUB_REPO || undefined,
    githubToken: process.env.GITHUB_TOKEN || undefined,
    releaseCacheTtlMs: Number(process.env.RELEASE_CACHE_TTL_MS ?? 300_000),
    demoReleaseVersion: (process.env.DEMO_RELEASE_VERSION ?? "0.1.0").replace(/^v/i, ""),
    updaterPublicKeyPem,
    updaterPrivateKeyPem,
    ephemeralUpdaterKeys,
    geminiApiKey: process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || undefined,
    geminiModel: process.env.GEMINI_MODEL || "gemini-helium",
    geminiTtsModel: process.env.GEMINI_TTS_MODEL || "gemini-3.8-flash-lite-tts",
    geminiTtsVoice: process.env.GEMINI_TTS_VOICE || "Kore",
    geminiLiveModel: process.env.GEMINI_LIVE_MODEL || "gemini-live-1",
    geminiLiveVoice: process.env.GEMINI_LIVE_VOICE || "Fola",
    ...overrides,
  };
}
