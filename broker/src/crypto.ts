import crypto from "node:crypto";

export interface AgentAccessTokenClaims {
  sub: string; // agentId
  tid: string; // tenantId
  typ: "agent_access";
  iat: number;
  exp: number;
  jti: string;
}

function base64UrlEncode(input: Buffer | string): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buf.toString("base64url");
}

function base64UrlDecode(input: string): Buffer {
  return Buffer.from(input, "base64url");
}

function safeEqualHexOrStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

export function signJwt(
  payload: Omit<AgentAccessTokenClaims, "iat" | "exp" | "jti">,
  secret: string,
  ttlSec: number,
  nowSec = Math.floor(Date.now() / 1000)
): { token: string; expiresAtMs: number; claims: AgentAccessTokenClaims } {
  const header = base64UrlEncode(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const claims: AgentAccessTokenClaims = {
    ...payload,
    iat: nowSec,
    exp: nowSec + ttlSec,
    jti: crypto.randomUUID(),
  };
  const body = base64UrlEncode(JSON.stringify(claims));
  const signingInput = `${header}.${body}`;
  const signature = crypto
    .createHmac("sha256", secret)
    .update(signingInput)
    .digest("base64url");

  return {
    token: `${signingInput}.${signature}`,
    expiresAtMs: claims.exp * 1000,
    claims,
  };
}

export function verifyJwt(
  token: string,
  secret: string,
  nowSec = Math.floor(Date.now() / 1000)
): AgentAccessTokenClaims | null {
  const parts = token.split(".");
  if (parts.length !== 3) {
    return null;
  }
  const [headerB64, payloadB64, sigB64] = parts;
  if (!headerB64 || !payloadB64 || !sigB64) {
    return null;
  }

  let header: { alg?: string; typ?: string };
  try {
    header = JSON.parse(base64UrlDecode(headerB64).toString("utf8"));
  } catch {
    return null;
  }
  if (header.alg !== "HS256" || header.typ !== "JWT") {
    return null;
  }

  const expectedSig = crypto
    .createHmac("sha256", secret)
    .update(`${headerB64}.${payloadB64}`)
    .digest("base64url");

  if (!safeEqualHexOrStr(sigB64, expectedSig)) {
    return null;
  }

  let claims: AgentAccessTokenClaims;
  try {
    claims = JSON.parse(base64UrlDecode(payloadB64).toString("utf8"));
  } catch {
    return null;
  }

  if (
    claims.typ !== "agent_access" ||
    typeof claims.sub !== "string" ||
    typeof claims.tid !== "string" ||
    typeof claims.exp !== "number" ||
    claims.exp <= nowSec
  ) {
    return null;
  }

  return claims;
}

export function generateOpaqueToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString("base64url");
}

const USER_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

export function generateUserCode(): string {
  const bytes = crypto.randomBytes(6);
  let raw = "";
  for (let i = 0; i < 6; i++) {
    raw += USER_CODE_ALPHABET[bytes[i]! % USER_CODE_ALPHABET.length];
  }
  return `${raw.slice(0, 3)}-${raw.slice(3, 6)}`;
}

export function normalizeUserCode(code: string): string {
  const cleaned = code.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (cleaned.length !== 6) {
    return code.toUpperCase().trim();
  }
  return `${cleaned.slice(0, 3)}-${cleaned.slice(3, 6)}`;
}

export function sha256Hex(input: Buffer | string): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

export function signBlobUrlParams(
  jobId: string,
  expSec: number,
  secret: string
): string {
  return crypto
    .createHmac("sha256", secret)
    .update(`blob:${jobId}:${expSec}`)
    .digest("base64url");
}

export function verifyBlobUrlParams(
  jobId: string,
  expSec: number,
  sig: string,
  secret: string,
  nowSec = Math.floor(Date.now() / 1000)
): { valid: boolean; reason?: "expired" | "invalid_signature" } {
  if (!Number.isFinite(expSec) || expSec <= nowSec) {
    return { valid: false, reason: "expired" };
  }
  const expected = signBlobUrlParams(jobId, expSec, secret);
  if (!safeEqualHexOrStr(sig, expected)) {
    return { valid: false, reason: "invalid_signature" };
  }
  return { valid: true };
}

export function encryptBuffer(plain: Buffer, key: Buffer): Buffer {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
  const authTag = cipher.getAuthTag();
  // Packed format: [12B IV][16B AuthTag][Ciphertext...]
  return Buffer.concat([iv, authTag, ciphertext]);
}

export function decryptBuffer(packed: Buffer, key: Buffer): Buffer {
  if (packed.length < 28) {
    throw new Error("Encrypted payload truncated");
  }
  const iv = packed.subarray(0, 12);
  const authTag = packed.subarray(12, 28);
  const ciphertext = packed.subarray(28);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}
