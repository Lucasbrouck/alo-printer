import type { CredentialVault, StoredCredentials } from "./vault.js";

export interface PairInitResponse {
  deviceCode: string;
  userCode: string;
  expiresInSec: number;
  pollIntervalSec: number;
}

export async function initPairing(
  brokerUrl: string,
  info: { hostname: string; platform: string; version: string }
): Promise<PairInitResponse> {
  const res = await fetch(`${brokerUrl}/api/agents/pair/init`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(info),
  });
  if (!res.ok) {
    throw new Error(`Pairing init failed (${res.status}): ${await res.text()}`);
  }
  return (await res.json()) as PairInitResponse;
}

export async function pollPairingOnce(
  brokerUrl: string,
  deviceCode: string
): Promise<
  | { status: "pending" }
  | { status: "expired" }
  | { status: "approved"; credentials: StoredCredentials }
> {
  const res = await fetch(`${brokerUrl}/api/agents/pair/poll`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ deviceCode }),
  });

  if (res.status === 202) {
    return { status: "pending" };
  }
  if (res.status === 410) {
    return { status: "expired" };
  }
  if (!res.ok) {
    throw new Error(`Pairing poll failed (${res.status}): ${await res.text()}`);
  }

  const data = (await res.json()) as StoredCredentials & { status: "approved" };
  return {
    status: "approved",
    credentials: {
      agentId: data.agentId,
      tenantId: data.tenantId,
      label: data.label,
      accessToken: data.accessToken,
      accessTokenExpiresAt: data.accessTokenExpiresAt,
      refreshToken: data.refreshToken,
    },
  };
}

export async function ensurePairedCredentials(
  brokerUrl: string,
  vault: CredentialVault,
  info: { hostname: string; platform: string; version: string },
  onUserCode?: (code: string, expiresInSec: number) => void
): Promise<StoredCredentials> {
  const existing = await vault.load();
  if (existing) {
    return existing;
  }

  const init = await initPairing(brokerUrl, info);
  if (onUserCode) {
    onUserCode(init.userCode, init.expiresInSec);
  } else {
    console.log("");
    console.log("┌────────────────────────────────────────────────┐");
    console.log("│   PAREAMENTO NECESSÁRIO — Alô Printer Agent    │");
    console.log("│                                                │");
    console.log(`│   Código de 6 dígitos:   ${init.userCode.padEnd(22)}│`);
    console.log(`│   Expira em: ${String(init.expiresInSec).padEnd(3)} segundos                      │`);
    console.log("│                                                │");
    console.log("│   Aprove no painel web do SaaS para conectar.  │");
    console.log("└────────────────────────────────────────────────┘");
    console.log("");
  }

  const deadline = Date.now() + init.expiresInSec * 1000;
  const intervalMs = Math.max(1000, init.pollIntervalSec * 1000);

  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, intervalMs));
    const poll = await pollPairingOnce(brokerUrl, init.deviceCode);
    if (poll.status === "approved") {
      await vault.save(poll.credentials);
      return poll.credentials;
    }
    if (poll.status === "expired") {
      throw new Error("Pairing code expired before approval.");
    }
  }

  throw new Error("Pairing timed out waiting for approval.");
}

export type RefreshResult =
  | { ok: true; credentials: StoredCredentials }
  | { ok: false; revoked: boolean; reason: string };

export async function refreshAccessToken(
  brokerUrl: string,
  vault: CredentialVault
): Promise<RefreshResult> {
  const current = await vault.load();
  if (!current) {
    return { ok: false, revoked: true, reason: "no_credentials" };
  }

  const res = await fetch(`${brokerUrl}/api/agents/token/refresh`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ refreshToken: current.refreshToken }),
  });

  if (res.status === 401 || res.status === 403) {
    await vault.clear();
    return { ok: false, revoked: true, reason: await res.text() };
  }

  if (!res.ok) {
    return { ok: false, revoked: false, reason: `HTTP ${res.status}` };
  }

  const updated = (await res.json()) as StoredCredentials;
  const credentials: StoredCredentials = {
    agentId: updated.agentId,
    tenantId: updated.tenantId,
    label: updated.label,
    accessToken: updated.accessToken,
    accessTokenExpiresAt: updated.accessTokenExpiresAt,
    refreshToken: updated.refreshToken,
  };
  await vault.save(credentials);
  return { ok: true, credentials };
}
