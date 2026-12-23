import crypto from "node:crypto";
import type { PlatformKey } from "./protocol.js";

/**
 * Compares two strict semver strings (MAJOR.MINOR.PATCH).
 * Returns -1 if a < b, 0 if a === b, 1 if a > b.
 */
export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  const cleanA = a.replace(/^v/i, "").split(".").map((n) => Number.parseInt(n, 10) || 0);
  const cleanB = b.replace(/^v/i, "").split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const va = cleanA[i] ?? 0;
    const vb = cleanB[i] ?? 0;
    if (va < vb) return -1;
    if (va > vb) return 1;
  }
  return 0;
}

/**
 * Signs raw manifest bytes with an Ed25519 private key (PEM), returning Base64.
 */
export function signManifestBytes(
  manifestBytes: Buffer | string,
  privateKeyPem: string
): string {
  const data =
    typeof manifestBytes === "string"
      ? Buffer.from(manifestBytes, "utf8")
      : manifestBytes;
  const sig = crypto.sign(null, data, privateKeyPem);
  return sig.toString("base64");
}

/**
 * Verifies raw manifest bytes against a Base64 Ed25519 signature and public key (PEM).
 * Always returns false safely for malformed signatures or keys.
 */
export function verifyManifestSignature(
  manifestBytes: Buffer | string,
  signatureBase64: string,
  publicKeyPem: string
): boolean {
  try {
    const data =
      typeof manifestBytes === "string"
        ? Buffer.from(manifestBytes, "utf8")
        : manifestBytes;
    const sig = Buffer.from(signatureBase64.trim(), "base64");
    if (sig.length !== 64) {
      return false;
    }
    return crypto.verify(null, data, publicKeyPem, sig);
  } catch {
    return false;
  }
}

export interface PlatformRecommendation {
  platformKey: PlatformKey;
  isMobile: boolean;
  detectedOsLabel: string;
  reason: string;
}

/**
 * Detects the client's OS and architecture from explicit hints and/or User-Agent,
 * returning the best desktop installer to download.
 */
export function detectRecommendedPlatform(input: {
  os?: string;
  arch?: string;
  userAgent?: string;
}): PlatformRecommendation {
  const osHint = (input.os ?? "").toLowerCase().trim();
  const archHint = (input.arch ?? "").toLowerCase().trim();
  const ua = (input.userAgent ?? "").toLowerCase();

  const isMobile =
    /android|iphone|ipad|ipod|windows phone|mobile/.test(ua) ||
    /android|ios|iphone|ipad/.test(osHint);

  if (isMobile) {
    return {
      platformKey: "win32-x64",
      isMobile: true,
      detectedOsLabel: ua.includes("android") || osHint.includes("android")
        ? "Android (Celular/Tablet)"
        : "iOS / iPadOS (Celular/Tablet)",
      reason:
        "Você está acessando de um dispositivo móvel. Instale o Alô Printer no computador ligado à impressora e imprima daqui remotamente.",
    };
  }

  // Windows
  if (
    osHint.includes("win") ||
    ua.includes("windows") ||
    ua.includes("win64") ||
    ua.includes("wow64")
  ) {
    return {
      platformKey: "win32-x64",
      isMobile: false,
      detectedOsLabel: "Windows (64-bit)",
      reason: "Instalador automático recomendado para o seu Windows (não exige administrador).",
    };
  }

  // macOS
  if (osHint.includes("mac") || osHint.includes("darwin") || ua.includes("mac os x") || ua.includes("macintosh")) {
    const isIntel =
      archHint.includes("x64") ||
      archHint.includes("x86") ||
      archHint.includes("intel") ||
      ua.includes("intel mac");
    const isArm =
      archHint.includes("arm") ||
      archHint.includes("apple") ||
      archHint.includes("m1") ||
      archHint.includes("m2") ||
      archHint.includes("m3") ||
      archHint.includes("m4");

    if (isArm || (!isIntel && !archHint)) {
      return {
        platformKey: "darwin-arm64",
        isMobile: false,
        detectedOsLabel: isArm ? "macOS (Apple Silicon M1–M4)" : "macOS (Apple Silicon sugerido)",
        reason: isArm
          ? "Detectamos Mac com chip Apple Silicon."
          : "Recomendado para Macs modernos (M1/M2/M3/M4). Se seu Mac for Intel, escolha a opção Intel abaixo.",
      };
    }

    return {
      platformKey: "darwin-x64",
      isMobile: false,
      detectedOsLabel: "macOS (Intel)",
      reason: "Detectamos Mac com processador Intel x64.",
    };
  }

  // Linux
  if (osHint.includes("linux") || osHint.includes("ubuntu") || osHint.includes("debian") || ua.includes("linux")) {
    return {
      platformKey: "linux-x64",
      isMobile: false,
      detectedOsLabel: "Linux (x64)",
      reason: "Pacote leve com serviço systemd de usuário e suporte nativo a CUPS.",
    };
  }

  return {
    platformKey: "win32-x64",
    isMobile: false,
    detectedOsLabel: "Windows (padrão sugerido)",
    reason: "Não foi possível confirmar seu sistema; sugerindo Windows ou escolha abaixo.",
  };
}
