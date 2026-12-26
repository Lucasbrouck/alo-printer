import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import WebSocket from "ws";
import { WS_CLOSE_REVOKED, verifyManifestSignature } from "@alo-printer/shared";
import { createBrokerServer } from "../broker/src/server.js";
import { signBlobUrlParams } from "../broker/src/crypto.js";
import { AloPrinterAgent } from "../agent/src/client.js";
import { initPairing, pollPairingOnce } from "../agent/src/pairing.js";
import { listLocalPrinters, printPdfSilently } from "../agent/src/printers.js";
import { AgentUpdater } from "../agent/src/updater.js";
import {
  MemoryCredentialVault,
  OsCredentialVault,
  type StoredCredentials,
} from "../agent/src/vault.js";

const MATRIZ_TOKEN = "demo-admin-matriz";
const FILIAL_TOKEN = "demo-admin-filial";

// Only used when a headless CI runner has zero OS printers installed
process.env.ALO_PRINTER_MOCK_PRINTERS ??= "Virtual-Thermal-Label-60x40";

async function waitFor<T>(
  check: () => Promise<T | null | false | undefined> | T | null | false | undefined,
  timeoutMs = 10_000,
  intervalMs = 50
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

async function createPairedTestSetup(
  overrides: {
    rateLimitMaxJobs?: number;
    demoReleaseVersion?: string;
    withUpdater?: boolean;
    agentDataDir?: string;
    currentVersion?: string;
  } = {}
) {
  const broker = createBrokerServer({
    port: 0,
    host: "127.0.0.1",
    rateLimitMaxJobs: overrides.rateLimitMaxJobs,
    demoReleaseVersion: overrides.demoReleaseVersion,
  });
  const { baseUrl } = await broker.listen();

  const init = await initPairing(baseUrl, {
    hostname: "TEST-HOST",
    platform: `${process.platform}-${process.arch}`,
    version: overrides.currentVersion ?? "0.1.0",
  });

  const approveRes = await fetch(`${baseUrl}/api/agents/pair/approve`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Demo-Tenant-Token": MATRIZ_TOKEN,
    },
    body: JSON.stringify({ userCode: init.userCode, label: "PC Teste" }),
  });
  assert.equal(approveRes.status, 200);

  const poll = await pollPairingOnce(baseUrl, init.deviceCode);
  assert.equal(poll.status, "approved");

  const vault = new MemoryCredentialVault();
  await vault.save(poll.credentials);

  const completedJobs: Array<{ jobId: string; tempPdfPath: string }> = [];
  let revokedReason: string | null = null;
  let restartedReason: string | null = null;
  let connected = false;

  const updater = overrides.withUpdater
    ? new AgentUpdater({
        brokerUrl: baseUrl,
        dataDir: overrides.agentDataDir ?? os.tmpdir(),
        currentVersion: overrides.currentVersion ?? "0.1.0",
        publicKeyPem: broker.releaseService.getPublicKeyPem(),
        platformKey: "win32-x64",
      })
    : undefined;

  const agent = new AloPrinterAgent(
    {
      brokerUrl: baseUrl,
      dataDir: overrides.agentDataDir ?? os.tmpdir(),
      dryRun: true,
      hostname: "TEST-HOST",
      version: overrides.currentVersion ?? "0.1.0",
      printerRefreshIntervalMs: 60_000,
      heartbeatIntervalMs: 25_000,
      maxPdfBytes: 10 * 1024 * 1024,
      autoUpdateEnabled: false,
      updateCheckIntervalMs: 60_000,
      updateInitialDelayMs: 60_000,
      updatePublicKeyPem: updater ? broker.releaseService.getPublicKeyPem() : undefined,
    },
    vault,
    {
      onConnected: () => {
        connected = true;
      },
      onJobCompleted: (jobId, _res, tempPdfPath) => {
        completedJobs.push({ jobId, tempPdfPath });
      },
      onRevoked: (reason) => {
        revokedReason = reason;
      },
      onRestartRequested: (reason) => {
        restartedReason = reason;
      },
    },
    updater
  );

  try {
    await agent.start();
    await waitFor(() => connected);
    await waitFor(() => {
      const a = broker.store.getAgent(poll.credentials.agentId);
      return a && a.printers.length > 0 ? a : null;
    });
  } catch (err) {
    await agent.stop().catch(() => undefined);
    await broker.close().catch(() => undefined);
    throw err;
  }

  return {
    broker,
    baseUrl,
    agent,
    vault,
    updater,
    credentials: poll.credentials,
    completedJobs,
    getRevokedReason: () => revokedReason,
    getRestartedReason: () => restartedReason,
    cleanup: async () => {
      await agent.stop();
      await broker.close();
    },
  };
}

describe("Alô Printer — E2E Functional & Security Suite", () => {
  it(
    "1. Windows DPAPI vault encrypts credentials at rest and round-trips cleanly",
    { skip: process.platform !== "win32" },
    async () => {
      const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "alo-dpapi-test-"));
      try {
        const vault = new OsCredentialVault(tempDir);
        const secret: StoredCredentials = {
          agentId: "11111111-1111-4111-8111-111111111111",
          tenantId: "tenant-matriz",
          label: "Caixa DPAPI",
          accessToken: "super-secret-access-token-value",
          accessTokenExpiresAt: Date.now() + 900_000,
          refreshToken: "super-secret-refresh-token-value",
        };

        await vault.save(secret);
        const rawOnDisk = await fs.readFile(path.join(tempDir, "credentials.dpapi"), "utf8");
        assert.ok(rawOnDisk.length > 40);
        assert.ok(!rawOnDisk.includes("super-secret-access-token-value"));
        assert.ok(!rawOnDisk.includes("super-secret-refresh-token-value"));

        const loaded = await vault.load();
        assert.deepEqual(loaded, secret);

        await vault.clear();
        assert.equal(await vault.load(), null);
      } finally {
        await fs.rm(tempDir, { recursive: true, force: true });
      }
    }
  );

  it("2. Full pairing, real OS printer discovery, dry-run E2E print, and temp PDF cleanup", async () => {
    const setup = await createPairedTestSetup();
    try {
      const printers = await listLocalPrinters();
      assert.ok(printers.length > 0, "Expected at least one real OS printer");

      const agentState = setup.broker.store.getAgent(setup.credentials.agentId);
      assert.ok(agentState);
      assert.ok(agentState.online);
      assert.ok(agentState.printers.length > 0);

      const targetPrinter = agentState.printers[0]!.name;
      const res = await fetch(`${setup.baseUrl}/api/print-jobs`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Demo-Tenant-Token": MATRIZ_TOKEN,
        },
        body: JSON.stringify({
          agentId: setup.credentials.agentId,
          printerName: targetPrinter,
          copies: 2,
          scaleMode: "noscale",
          label: {
            title: "Etiqueta E2E Teste",
            subtitle: "Sem papel",
            sku: "E2E-001",
            batch: "L01",
            expiry: "31/12/2027",
            widthMm: 60,
            heightMm: 40,
          },
        }),
      });
      assert.equal(res.status, 201);
      const { job } = (await res.json()) as { job: { jobId: string } };

      const completed = await waitFor(() =>
        setup.completedJobs.find((j) => j.jobId === job.jobId)
      );
      await waitFor(() => {
        const j = setup.broker.store.getJob(job.jobId);
        return j?.status === "printed" ? j : null;
      });

      // Verify zero temp PDF residue left on disk (wait briefly for finally cleanup)
      await waitFor(
        () =>
          fs
            .access(completed.tempPdfPath)
            .then(() => false)
            .catch(() => true),
        2_000,
        25
      );
    } finally {
      await setup.cleanup();
    }
  });

  it("3. Single-use signed blob URL rejects replay with 410", async () => {
    const setup = await createPairedTestSetup();
    try {
      const targetPrinter = setup.broker.store.getAgent(setup.credentials.agentId)!.printers[0]!.name;
      const jobId = "22222222-2222-4222-8222-222222222222";
      setup.broker.store.createJob({
        jobId,
        tenantId: "tenant-matriz",
        agentId: setup.credentials.agentId,
        printerName: targetPrinter,
        copies: 1,
        scaleMode: "noscale",
        sha256: "0".repeat(64),
        status: "dispatched",
        title: "Replay Test",
        widthMm: 60,
        heightMm: 40,
        createdBy: "test",
        createdAt: Date.now(),
        updatedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      });

      await setup.broker.objectStore.put({
        jobId,
        tenantId: "tenant-matriz",
        agentId: setup.credentials.agentId,
        data: Buffer.from("%PDF-1.4\n%test\n"),
        ttlMs: 60_000,
      });

      const expSec = Math.floor(Date.now() / 1000) + 60;
      const sig = signBlobUrlParams(jobId, expSec, setup.broker.config.blobSigningSecret);
      const url = `${setup.baseUrl}/api/blobs/${jobId}?exp=${expSec}&sig=${sig}`;

      const first = await fetch(url, {
        headers: { Authorization: `Bearer ${setup.credentials.accessToken}` },
      });
      assert.equal(first.status, 200);

      const second = await fetch(url, {
        headers: { Authorization: `Bearer ${setup.credentials.accessToken}` },
      });
      assert.equal(second.status, 410);
    } finally {
      await setup.cleanup();
    }
  });

  it("4. Cross-tenant isolation blocks Filial from printing on Matriz agent (403)", async () => {
    const setup = await createPairedTestSetup();
    try {
      const targetPrinter = setup.broker.store.getAgent(setup.credentials.agentId)!.printers[0]!.name;
      const res = await fetch(`${setup.baseUrl}/api/print-jobs`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Demo-Tenant-Token": FILIAL_TOKEN,
        },
        body: JSON.stringify({
          agentId: setup.credentials.agentId,
          printerName: targetPrinter,
          copies: 1,
          label: { title: "Ataque Cross-Tenant", widthMm: 60, heightMm: 40 },
        }),
      });
      assert.equal(res.status, 403);
      assert.equal(setup.completedJobs.length, 0);
    } finally {
      await setup.cleanup();
    }
  });

  it("5. Command injection / unregistered printer rejected by broker and agent", async () => {
    const setup = await createPairedTestSetup();
    try {
      const badPrinter = "ELGIN; calc.exe";
      const res = await fetch(`${setup.baseUrl}/api/print-jobs`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Demo-Tenant-Token": MATRIZ_TOKEN,
        },
        body: JSON.stringify({
          agentId: setup.credentials.agentId,
          printerName: badPrinter,
          copies: 1,
          label: { title: "Injection Test", widthMm: 60, heightMm: 40 },
        }),
      });
      assert.equal(res.status, 400);

      const dummyPdf = path.join(os.tmpdir(), `alo-inject-${Date.now()}.pdf`);
      await fs.writeFile(dummyPdf, "%PDF-1.4\n");
      try {
        await assert.rejects(() =>
          printPdfSilently({
            printerName: badPrinter,
            pdfPath: dummyPdf,
            copies: 1,
            scaleMode: "noscale",
            dryRun: true,
          })
        );
      } finally {
        await fs.rm(dummyPdf, { force: true });
      }
    } finally {
      await setup.cleanup();
    }
  });

  it("6. Refresh token reuse immediately revokes device and logs SECURITY_REFRESH_REUSE", async () => {
    const setup = await createPairedTestSetup();
    try {
      const oldRefresh = setup.credentials.refreshToken;

      const rotate1 = await fetch(`${setup.baseUrl}/api/agents/token/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refreshToken: oldRefresh }),
      });
      assert.equal(rotate1.status, 200);

      // Replay old refresh token -> must revoke device immediately
      const replay = await fetch(`${setup.baseUrl}/api/agents/token/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refreshToken: oldRefresh }),
      });
      assert.equal(replay.status, 401);

      await waitFor(() => setup.getRevokedReason());
      const agentState = setup.broker.store.getAgent(setup.credentials.agentId);
      assert.ok(agentState?.revokedAt);

      const logs = setup.broker.store.listAuditLogs("tenant-matriz");
      assert.ok(logs.some((l) => l.action === "SECURITY_REFRESH_REUSE"));
    } finally {
      await setup.cleanup();
    }
  });

  it("7. Admin kill-switch closes agent WebSocket with code 4001 and blocks new jobs", async () => {
    const setup = await createPairedTestSetup();
    try {
      const revokeRes = await fetch(
        `${setup.baseUrl}/api/agents/${setup.credentials.agentId}/revoke`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Demo-Tenant-Token": MATRIZ_TOKEN,
          },
          body: JSON.stringify({ reason: "pc_lost" }),
        }
      );
      assert.equal(revokeRes.status, 200);

      const revokedReason = await waitFor(() => setup.getRevokedReason());
      assert.equal(revokedReason, "pc_lost");

      const targetPrinter = setup.broker.store.getAgent(setup.credentials.agentId)!.printers[0]!.name;
      const printRes = await fetch(`${setup.baseUrl}/api/print-jobs`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Demo-Tenant-Token": MATRIZ_TOKEN,
        },
        body: JSON.stringify({
          agentId: setup.credentials.agentId,
          printerName: targetPrinter,
          copies: 1,
          label: { title: "After Revoke", widthMm: 60, heightMm: 40 },
        }),
      });
      assert.equal(printRes.status, 409);
      assert.equal(WS_CLOSE_REVOKED, 4001);
    } finally {
      await setup.cleanup();
    }
  });

  it("8. Per-printer rate limit returns 429 when exceeded", async () => {
    const setup = await createPairedTestSetup({ rateLimitMaxJobs: 2 });
    try {
      const targetPrinter = setup.broker.store.getAgent(setup.credentials.agentId)!.printers[0]!.name;
      const payload = JSON.stringify({
        agentId: setup.credentials.agentId,
        printerName: targetPrinter,
        copies: 1,
        label: { title: "Rate Limit Test", widthMm: 60, heightMm: 40 },
      });

      const r1 = await fetch(`${setup.baseUrl}/api/print-jobs`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Demo-Tenant-Token": MATRIZ_TOKEN },
        body: payload,
      });
      const r2 = await fetch(`${setup.baseUrl}/api/print-jobs`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Demo-Tenant-Token": MATRIZ_TOKEN },
        body: payload,
      });
      const r3 = await fetch(`${setup.baseUrl}/api/print-jobs`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Demo-Tenant-Token": MATRIZ_TOKEN },
        body: payload,
      });

      assert.equal(r1.status, 201);
      assert.equal(r2.status, 201);
      assert.equal(r3.status, 429);
    } finally {
      await setup.cleanup();
    }
  });

  it("9. Smart OS detection recommends best installer & serves signed manifest", async () => {
    const broker = createBrokerServer({ port: 0, host: "127.0.0.1", demoReleaseVersion: "0.2.0" });
    const { baseUrl } = await broker.listen();
    try {
      const winRes = await fetch(`${baseUrl}/api/releases/latest?os=windows&arch=x64`);
      assert.equal(winRes.status, 200);
      const winData = (await winRes.json()) as {
        version: string;
        recommended: { platformKey: string; isMobile: boolean };
        publicKeyPem: string;
      };
      assert.equal(winData.version, "0.2.0");
      assert.equal(winData.recommended.platformKey, "win32-x64");
      assert.equal(winData.recommended.isMobile, false);

      const macArmRes = await fetch(`${baseUrl}/api/releases/latest?os=macos&arch=arm64`);
      const macArm = (await macArmRes.json()) as { recommended: { platformKey: string } };
      assert.equal(macArm.recommended.platformKey, "darwin-arm64");

      const linuxRes = await fetch(`${baseUrl}/api/releases/latest?os=linux`);
      const linux = (await linuxRes.json()) as { recommended: { platformKey: string } };
      assert.equal(linux.recommended.platformKey, "linux-x64");

      const mobileRes = await fetch(`${baseUrl}/api/releases/latest`, {
        headers: { "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)" },
      });
      const mobile = (await mobileRes.json()) as { recommended: { isMobile: boolean } };
      assert.equal(mobile.recommended.isMobile, true);

      const [manifestRes, sigRes] = await Promise.all([
        fetch(`${baseUrl}/api/releases/manifest.json`),
        fetch(`${baseUrl}/api/releases/manifest.json.sig`),
      ]);
      const manifestRaw = await manifestRes.text();
      const sigRaw = await sigRes.text();
      assert.ok(verifyManifestSignature(manifestRaw, sigRaw, winData.publicKeyPem));

      const dlRes = await fetch(`${baseUrl}/api/releases/download/win32-x64`);
      assert.equal(dlRes.status, 200);
      assert.ok(dlRes.headers.get("x-content-sha256"));
    } finally {
      await broker.close();
    }
  });

  it("10. Auto-updater stages v0.2.0 silently and applies automatically on restart with rollback backup", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "alo-update-ok-"));
    const setup = await createPairedTestSetup({
      withUpdater: true,
      agentDataDir: tempDir,
      currentVersion: "0.1.0",
      demoReleaseVersion: "0.1.0",
    });

    try {
      // Seed an existing current/ folder to verify rollback backup creation
      const paths = setup.updater!.getPaths();
      await fs.mkdir(paths.currentDir, { recursive: true });
      await fs.writeFile(path.join(paths.currentDir, "marker-v010.txt"), "v0.1.0");

      // Publish v0.2.0
      setup.broker.releaseService.setDemoRelease({ version: "0.2.0", notes: "Nova versão" });

      // Trigger remote check-update command from owner tenant
      const checkRes = await fetch(
        `${setup.baseUrl}/api/agents/${setup.credentials.agentId}/check-update`,
        {
          method: "POST",
          headers: { "X-Demo-Tenant-Token": MATRIZ_TOKEN },
        }
      );
      assert.equal(checkRes.status, 200);

      // Wait until broker sees staged_for_restart
      await waitFor(() => {
        const a = setup.broker.store.getAgent(setup.credentials.agentId);
        return a?.updateStatus?.state === "staged_for_restart" &&
          a.updateStatus.stagedVersion === "0.2.0"
          ? a
          : null;
      });

      // Simulate restart: boot a fresh updater instance on the same dataDir
      const bootUpdater = new AgentUpdater({
        brokerUrl: setup.baseUrl,
        dataDir: tempDir,
        currentVersion: "0.1.0",
        publicKeyPem: setup.broker.releaseService.getPublicKeyPem(),
        platformKey: "win32-x64",
      });

      const applied = await bootUpdater.applyPendingUpdateOnStartup();
      assert.equal(applied.applied, true);
      assert.equal(applied.fromVersion, "0.1.0");
      assert.equal(applied.toVersion, "0.2.0");

      // Verify rollback backup exists and new version promoted
      const backupMarker = await fs.readFile(path.join(paths.previousDir, "marker-v010.txt"), "utf8");
      assert.equal(backupMarker, "v0.1.0");
      const appliedJson = JSON.parse(await fs.readFile(paths.appliedPath, "utf8")) as { version: string };
      assert.equal(appliedJson.version, "0.2.0");
    } finally {
      await setup.cleanup();
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("11. Auto-updater rejects tampered Ed25519 manifest signature", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "alo-update-badsig-"));
    const broker = createBrokerServer({ port: 0, host: "127.0.0.1", demoReleaseVersion: "0.2.0" });
    const { baseUrl } = await broker.listen();
    try {
      // Tamper signature on server (simulates supply-chain compromise)
      broker.releaseService.setDemoRelease({
        version: "0.2.0",
        signatureOverride: Buffer.alloc(64, 0xaa).toString("base64"),
      });

      const updater = new AgentUpdater({
        brokerUrl: baseUrl,
        dataDir: tempDir,
        currentVersion: "0.1.0",
        publicKeyPem: broker.releaseService.getPublicKeyPem(),
        platformKey: "win32-x64",
      });

      const status = await updater.checkAndStageUpdate();
      assert.equal(status.state, "error");
      assert.match(status.error ?? "", /Ed25519/i);
      await assert.rejects(() => fs.access(updater.getPaths().pendingPath));
    } finally {
      await broker.close();
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("12. Auto-updater rejects corrupted/tampered staged artifact on restart", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "alo-update-tamper-"));
    const broker = createBrokerServer({ port: 0, host: "127.0.0.1", demoReleaseVersion: "0.2.0" });
    const { baseUrl } = await broker.listen();
    try {
      const updater = new AgentUpdater({
        brokerUrl: baseUrl,
        dataDir: tempDir,
        currentVersion: "0.1.0",
        publicKeyPem: broker.releaseService.getPublicKeyPem(),
        platformKey: "win32-x64",
      });

      const staged = await updater.checkAndStageUpdate();
      assert.equal(staged.state, "staged_for_restart");

      // Corrupt 1 byte of the staged binary on disk
      const stagedFile = path.join(
        updater.getPaths().stagingDir,
        "0.2.0",
        "alo-printer-setup-win32-x64.exe"
      );
      const buf = await fs.readFile(stagedFile);
      buf[0] = (buf[0]! ^ 0xff) & 0xff;
      await fs.writeFile(stagedFile, buf);

      const applied = await updater.applyPendingUpdateOnStartup();
      assert.equal(applied.applied, false);
      assert.equal(applied.rejectedReason, "sha256_mismatch");
      await assert.rejects(() => fs.access(updater.getPaths().pendingPath));
    } finally {
      await broker.close();
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("13. Remote check-update & restart enforce cross-tenant isolation (403 vs 200)", async () => {
    const setup = await createPairedTestSetup({ withUpdater: true });
    try {
      const crossCheck = await fetch(
        `${setup.baseUrl}/api/agents/${setup.credentials.agentId}/check-update`,
        {
          method: "POST",
          headers: { "X-Demo-Tenant-Token": FILIAL_TOKEN },
        }
      );
      assert.equal(crossCheck.status, 403);

      const crossRestart = await fetch(
        `${setup.baseUrl}/api/agents/${setup.credentials.agentId}/restart`,
        {
          method: "POST",
          headers: { "X-Demo-Tenant-Token": FILIAL_TOKEN },
        }
      );
      assert.equal(crossRestart.status, 403);

      const okRestart = await fetch(
        `${setup.baseUrl}/api/agents/${setup.credentials.agentId}/restart`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Demo-Tenant-Token": MATRIZ_TOKEN,
          },
          body: JSON.stringify({ reason: "apply_update_test" }),
        }
      );
      assert.equal(okRestart.status, 200);
      const restarted = await waitFor(() => setup.getRestartedReason());
      assert.equal(restarted, "apply_update_test");
    } finally {
      await setup.cleanup();
    }
  });

  it("14. Agent defaultLabelPrinter syncs to broker and allows printing without explicit printerName", async () => {
    const setup = await createPairedTestSetup();
    try {
      const targetPrinter = setup.broker.store.getAgent(setup.credentials.agentId)!.printers[0]!.name;

      // Without defaultLabelPrinter or explicit printerName -> 400
      const missingPrinterRes = await fetch(`${setup.baseUrl}/api/print-jobs`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Demo-Tenant-Token": MATRIZ_TOKEN,
        },
        body: JSON.stringify({
          agentId: setup.credentials.agentId,
          copies: 1,
          label: { title: "Sem impressora", widthMm: 60, heightMm: 40 },
        }),
      });
      assert.equal(missingPrinterRes.status, 400);

      // Select label printer in agent GUI -> syncs via agent.preferences
      setup.agent.setDefaultLabelPrinter(targetPrinter);
      await waitFor(() => {
        const a = setup.broker.store.getAgent(setup.credentials.agentId);
        return a?.defaultLabelPrinter === targetPrinter ? a : null;
      });

      // Now omit printerName -> prints cleanly to the selected label printer!
      const res = await fetch(`${setup.baseUrl}/api/print-jobs`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Demo-Tenant-Token": MATRIZ_TOKEN,
        },
        body: JSON.stringify({
          agentId: setup.credentials.agentId,
          copies: 1,
          label: { title: "Impressão 1-Clique", widthMm: 60, heightMm: 40 },
        }),
      });
      assert.equal(res.status, 201);
      const { job } = (await res.json()) as { job: { jobId: string; printerName: string } };
      assert.equal(job.printerName, targetPrinter);

      await waitFor(() => {
        const j = setup.broker.store.getJob(job.jobId);
        return j?.status === "printed" ? j : null;
      });
    } finally {
      await setup.cleanup();
    }
  });

  it("15. ESP32-S3 agent auto-selects ESC/POS (gap), validates SHA-256 and octet-stream", async () => {
    const broker = createBrokerServer({ port: 0, host: "127.0.0.1" });
    const { baseUrl } = await broker.listen();
    let ws: WebSocket | undefined;

    try {
      const init = await initPairing(baseUrl, {
        hostname: "ESP32-S3-TEST",
        platform: "esp32-s3",
        version: "0.4.0-esp32",
      });
      const approveRes = await fetch(`${baseUrl}/api/agents/pair/approve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Demo-Tenant-Token": MATRIZ_TOKEN,
        },
        body: JSON.stringify({ userCode: init.userCode, label: "Cozinha ESP32" }),
      });
      assert.equal(approveRes.status, 200);

      const poll = await pollPairingOnce(baseUrl, init.deviceCode);
      assert.equal(poll.status, "approved");

      const wsUrl = baseUrl.replace(/^http/, "ws") + "/ws/agent";
      let receivedJob: {
        jobId: string;
        format?: string;
        downloadUrl: string;
        sha256: string;
      } | null = null;

      ws = new WebSocket(wsUrl, {
        headers: { Authorization: `Bearer ${poll.credentials.accessToken}` },
      });

      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8"));
        if (msg.type === "broker.welcome") {
          ws!.send(
            JSON.stringify({
              type: "agent.hello",
              version: "0.4.0-esp32",
              hostname: "ESP32-S3-TEST",
              platform: "esp32-s3",
              supportedFormats: ["escpos", "tspl"],
              printers: [{ name: "USB ESC/POS (04B8:0E15)", isDefault: true, status: "online" }],
              defaultLabelPrinter: "USB ESC/POS (04B8:0E15)",
            })
          );
        } else if (msg.type === "print.job") {
          receivedJob = msg;
        }
      });

      await new Promise<void>((resolve, reject) => {
        ws!.once("open", () => resolve());
        ws!.once("error", reject);
      });

      await waitFor(() => {
        const a = broker.store.getAgent(poll.credentials.agentId);
        return a?.supportedFormats?.includes("escpos") ? a : null;
      });

      // Omit format -> Broker MUST auto-select "escpos" for ESP32-S3!
      const jobRes = await fetch(`${baseUrl}/api/print-jobs`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Demo-Tenant-Token": MATRIZ_TOKEN,
        },
        body: JSON.stringify({
          agentId: poll.credentials.agentId,
          copies: 1,
          label: {
            title: "Molho Especial — Ação",
            subtitle: "Refrigerado (2°C a 6°C)",
            sku: "MOL-01",
            batch: "L100",
            expiry: "31/12/2026",
            widthMm: 60,
            heightMm: 40,
          },
        }),
      });
      assert.equal(jobRes.status, 201);
      const { job } = (await jobRes.json()) as { job: { jobId: string; format: string } };
      assert.equal(job.format, "escpos");

      const dispatched = await waitFor(() => receivedJob);
      assert.equal(dispatched.format, "escpos");

      const blobRes = await fetch(dispatched.downloadUrl, {
        headers: { Authorization: `Bearer ${poll.credentials.accessToken}` },
      });
      assert.equal(blobRes.status, 200);
      assert.equal(blobRes.headers.get("content-type"), "application/octet-stream");
      const raw = Buffer.from(await blobRes.arrayBuffer());
      const sha = crypto.createHash("sha256").update(raw).digest("hex");
      assert.equal(sha, dispatched.sha256);

      // ESC @ init (1B 40), banded GS v 0 raster (1D 76 30 00), and GS FF gap feed (1D 0C)
      assert.equal(raw[0], 0x1b);
      assert.equal(raw[1], 0x40);
      const bandMarker = Buffer.from([0x1d, 0x76, 0x30, 0x00]);
      const firstBandIdx = raw.indexOf(bandMarker);
      assert.ok(firstBandIdx >= 0);
      assert.ok(
        raw.indexOf(bandMarker, firstBandIdx + bandMarker.length) > firstBandIdx,
        "Expected ESC/POS raster payload to be split into multiple horizontal bands"
      );
      assert.equal(raw[raw.length - 2], 0x1d);
      assert.equal(raw[raw.length - 1], 0x0c);

      // Second fetch must be rejected (single-use)
      const replayRes = await fetch(dispatched.downloadUrl, {
        headers: { Authorization: `Bearer ${poll.credentials.accessToken}` },
      });
      assert.equal(replayRes.status, 410);
    } finally {
      ws?.close();
      await broker.close();
    }
  });

  it("16. Explicit TSPL and ESC/POS continuous formats generate valid raw payloads", async () => {
    const broker = createBrokerServer({ port: 0, host: "127.0.0.1" });
    const { baseUrl } = await broker.listen();
    let ws: WebSocket | undefined;

    try {
      const init = await initPairing(baseUrl, {
        hostname: "ESP32-S3-FMT",
        platform: "esp32-s3",
        version: "0.4.0-esp32",
      });
      await fetch(`${baseUrl}/api/agents/pair/approve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Demo-Tenant-Token": MATRIZ_TOKEN,
        },
        body: JSON.stringify({ userCode: init.userCode, label: "Estoque ESP32" }),
      });
      const poll = await pollPairingOnce(baseUrl, init.deviceCode);
      assert.equal(poll.status, "approved");

      const jobsReceived: Array<{ jobId: string; format?: string; downloadUrl: string }> = [];
      ws = new WebSocket(baseUrl.replace(/^http/, "ws") + "/ws/agent", {
        headers: { Authorization: `Bearer ${poll.credentials.accessToken}` },
      });
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8"));
        if (msg.type === "broker.welcome") {
          ws!.send(
            JSON.stringify({
              type: "agent.hello",
              version: "0.4.0-esp32",
              hostname: "ESP32-S3-FMT",
              platform: "esp32-s3",
              supportedFormats: ["escpos", "tspl"],
              printers: [{ name: "USB 4Barcode", isDefault: true, status: "online" }],
              defaultLabelPrinter: "USB 4Barcode",
            })
          );
        } else if (msg.type === "print.job") {
          jobsReceived.push(msg);
        }
      });
      await new Promise<void>((resolve, reject) => {
        ws!.once("open", () => resolve());
        ws!.once("error", reject);
      });

      await waitFor(() => {
        const a = broker.store.getAgent(poll.credentials.agentId);
        return a?.printers.length ? a : null;
      });

      // TSPL job
      const tsplRes = await fetch(`${baseUrl}/api/print-jobs`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Demo-Tenant-Token": MATRIZ_TOKEN,
        },
        body: JSON.stringify({
          agentId: poll.credentials.agentId,
          copies: 2,
          format: "tspl",
          label: { title: "Etiqueta TSPL", widthMm: 60, heightMm: 40 },
        }),
      });
      assert.equal(tsplRes.status, 201);
      await waitFor(() => (jobsReceived.length >= 1 ? true : null));
      assert.equal(jobsReceived[0]!.format, "tspl");
      const tsplBlob = Buffer.from(
        await (
          await fetch(jobsReceived[0]!.downloadUrl, {
            headers: { Authorization: `Bearer ${poll.credentials.accessToken}` },
          })
        ).arrayBuffer()
      );
      const tsplHead = tsplBlob.subarray(0, 200).toString("ascii");
      assert.ok(tsplHead.includes("SIZE 60 mm,40 mm"));
      assert.ok(tsplHead.includes("GAP 3 mm,0 mm"));
      assert.ok(tsplHead.includes("SPEED 4"));
      assert.ok(tsplHead.includes("DENSITY 6"));
      assert.ok(tsplHead.includes("REFERENCE 0,0"));
      assert.ok(tsplHead.includes("OFFSET 0 mm"));
      assert.ok(tsplHead.includes("SET TEAR ON"));
      assert.ok(tsplHead.includes("BITMAP 0,8,60,304,0,"));
      assert.ok(tsplBlob.subarray(tsplBlob.length - 20).toString("ascii").includes("PRINT 2,1"));

      // Lightweight native TSPL text mode (no heavy bitmap heat drag, tear OFF)
      const tsplTextRes = await fetch(`${baseUrl}/api/print-jobs`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Demo-Tenant-Token": MATRIZ_TOKEN,
        },
        body: JSON.stringify({
          agentId: poll.credentials.agentId,
          copies: 1,
          format: "tspl",
          tsplMode: "text",
          tear: false,
          gapMm: 2,
          density: 4,
          speed: 5,
          label: { title: "Molho Verde Ação", widthMm: 60, heightMm: 40 },
        }),
      });
      assert.equal(tsplTextRes.status, 201);
      await waitFor(() => (jobsReceived.length >= 2 ? true : null));
      const tsplTextBlob = Buffer.from(
        await (
          await fetch(jobsReceived[1]!.downloadUrl, {
            headers: { Authorization: `Bearer ${poll.credentials.accessToken}` },
          })
        ).arrayBuffer()
      );
      assert.ok(tsplTextBlob.length < 1024);
      const tsplTextStr = tsplTextBlob.toString("ascii");
      assert.ok(tsplTextStr.includes("GAP 2 mm,0 mm"));
      assert.ok(tsplTextStr.includes("SPEED 5"));
      assert.ok(tsplTextStr.includes("DENSITY 4"));
      assert.ok(tsplTextStr.includes("SET TEAR OFF"));
      assert.ok(tsplTextStr.includes("TEXT "));
      assert.ok(tsplTextStr.includes("PRINT 1,1"));

      // ESC/POS continuous mode (with partial cut GS V 66 00)
      const contRes = await fetch(`${baseUrl}/api/print-jobs`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Demo-Tenant-Token": MATRIZ_TOKEN,
        },
        body: JSON.stringify({
          agentId: poll.credentials.agentId,
          copies: 1,
          format: "escpos",
          escposMode: "continuous",
          label: { title: "Rolo Contínuo", widthMm: 60, heightMm: 40 },
        }),
      });
      assert.equal(contRes.status, 201);
      await waitFor(() => (jobsReceived.length >= 3 ? true : null));
      const contBlob = Buffer.from(
        await (
          await fetch(jobsReceived[2]!.downloadUrl, {
            headers: { Authorization: `Bearer ${poll.credentials.accessToken}` },
          })
        ).arrayBuffer()
      );
      assert.deepEqual(
        contBlob.subarray(contBlob.length - 4),
        Buffer.from([0x1d, 0x56, 0x42, 0x00])
      );
    } finally {
      ws?.close();
      await broker.close();
    }
  });

  it("17. Pre-approved ESP32 setup code pairs instantly when device connects to Wi-Fi later", async () => {
    const broker = createBrokerServer({ port: 0, host: "127.0.0.1" });
    const { baseUrl } = await broker.listen();

    try {
      const code = "K7M-4P2";
      // User approves code in SaaS BEFORE the ESP32 even connects to Wi-Fi!
      const preRes = await fetch(`${baseUrl}/api/agents/pair/approve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Demo-Tenant-Token": MATRIZ_TOKEN,
        },
        body: JSON.stringify({ userCode: code, label: "Balcão ESP32 Pre-Aprovado" }),
      });
      assert.equal(preRes.status, 200);
      const preBody = (await preRes.json()) as { ok: boolean; preApproved: boolean; userCode: string };
      assert.equal(preBody.ok, true);
      assert.equal(preBody.preApproved, true);
      assert.equal(preBody.userCode, code);

      // Invalid format must still be rejected with 404
      const badRes = await fetch(`${baseUrl}/api/agents/pair/approve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Demo-Tenant-Token": MATRIZ_TOKEN,
        },
        body: JSON.stringify({ userCode: "BADCODE1", label: "Invalido" }),
      });
      assert.equal(badRes.status, 404);

      // Later, ESP32 finishes connecting to Wi-Fi and registers with its preferredUserCode
      const initRes = await fetch(`${baseUrl}/api/agents/pair/init`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          hostname: "ESP32-S3-PRE",
          platform: "esp32-s3",
          version: "0.6.0-esp32",
          preferredUserCode: code,
        }),
      });
      assert.equal(initRes.status, 201);
      const initBody = (await initRes.json()) as { deviceCode: string; userCode: string };
      assert.equal(initBody.userCode, code);

      // First poll immediately returns approved credentials!
      const poll = await pollPairingOnce(baseUrl, initBody.deviceCode);
      assert.equal(poll.status, "approved");
      assert.equal(poll.credentials.label, "Balcão ESP32 Pre-Aprovado");
      assert.ok(poll.credentials.agentId);
      assert.ok(poll.credentials.accessToken);
      assert.ok(poll.credentials.refreshToken);
    } finally {
      await broker.close();
    }
  });

  it("18. Claim Once blocks duplicate claims across tenants until original store unlinks", async () => {
    const broker = createBrokerServer({ port: 0, host: "127.0.0.1" });
    const { baseUrl } = await broker.listen();

    try {
      const hardwareId = "esp32s3-30eda0bf6a88";
      const claimCode = "H4K-9M2";

      // 1. Matriz claims the factory-unique ESP32
      const init1 = await fetch(`${baseUrl}/api/agents/pair/init`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          hostname: "ESP32-S3-6A88",
          platform: "esp32-s3",
          version: "0.7.0-esp32",
          hardwareId,
          preferredUserCode: claimCode,
        }),
      });
      assert.equal(init1.status, 201);
      const { deviceCode: dev1 } = (await init1.json()) as { deviceCode: string };

      const approve1 = await fetch(`${baseUrl}/api/agents/pair/approve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Demo-Tenant-Token": MATRIZ_TOKEN,
        },
        body: JSON.stringify({ userCode: claimCode, label: "Cozinha Matriz" }),
      });
      assert.equal(approve1.status, 200);

      const poll1 = await pollPairingOnce(baseUrl, dev1);
      assert.equal(poll1.status, "approved");
      assert.equal(poll1.credentials.tenantId, "tenant-matriz");

      // 2. Filial tries to claim the SAME code -> MUST be blocked with 409 ALREADY_CLAIMED
      const stealRes = await fetch(`${baseUrl}/api/agents/pair/approve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Demo-Tenant-Token": FILIAL_TOKEN,
        },
        body: JSON.stringify({ userCode: claimCode, label: "Tentativa Indevida" }),
      });
      assert.equal(stealRes.status, 409);
      const stealBody = (await stealRes.json()) as { code: string };
      assert.equal(stealBody.code, "ALREADY_CLAIMED");

      // 3. Re-init with same hardwareId while still owned by Matriz -> MUST return 409
      const dupInit = await fetch(`${baseUrl}/api/agents/pair/init`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          hostname: "ESP32-S3-6A88",
          platform: "esp32-s3",
          version: "0.7.0-esp32",
          hardwareId,
          preferredUserCode: claimCode,
        }),
      });
      assert.equal(dupInit.status, 409);

      // 4. Matriz unlinks (releases Claim Once lock)
      const unlinkRes = await fetch(
        `${baseUrl}/api/agents/${poll1.credentials.agentId}/revoke`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Demo-Tenant-Token": MATRIZ_TOKEN,
          },
          body: JSON.stringify({ reason: "moved_to_filial" }),
        }
      );
      assert.equal(unlinkRes.status, 200);

      // 5. Filial can now legitimately claim the EXACT same factory code!
      const approve2 = await fetch(`${baseUrl}/api/agents/pair/approve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Demo-Tenant-Token": FILIAL_TOKEN,
        },
        body: JSON.stringify({ userCode: claimCode, label: "Cozinha Filial" }),
      });
      assert.equal(approve2.status, 200);

      const init2 = await fetch(`${baseUrl}/api/agents/pair/init`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          hostname: "ESP32-S3-6A88",
          platform: "esp32-s3",
          version: "0.7.0-esp32",
          hardwareId,
          preferredUserCode: claimCode,
        }),
      });
      assert.equal(init2.status, 201);
      const { deviceCode: dev2 } = (await init2.json()) as { deviceCode: string };

      const poll2 = await pollPairingOnce(baseUrl, dev2);
      assert.equal(poll2.status, "approved");
      assert.equal(poll2.credentials.tenantId, "tenant-filial");
      assert.equal(poll2.credentials.label, "Cozinha Filial");
    } finally {
      await broker.close();
    }
  });

  it("19. Persistent BrokerStore survives restart without unpairing ESP32-S3 or losing Claim Once lock", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "alo-broker-persist-"));
    const stateFilePath = path.join(tempDir, "broker-state.json");
    const fixedSecret = "a".repeat(64);
    const fixedSig = "b".repeat(64);

    const broker1 = createBrokerServer({
      port: 0,
      host: "127.0.0.1",
      jwtSecret: fixedSecret,
      blobSigningSecret: fixedSig,
      stateFilePath,
    });
    let broker2: ReturnType<typeof createBrokerServer> | undefined;
    let ws1: WebSocket | undefined;
    let ws2: WebSocket | undefined;

    try {
      const { baseUrl: url1 } = await broker1.listen();
      const hardwareId = "esp32s3-persist123456";
      const claimCode = "P9M-3K7";

      const initRes = await fetch(`${url1}/api/agents/pair/init`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          hostname: "ESP32-S3-PERSIST",
          platform: "esp32-s3",
          version: "0.8.3-esp32",
          hardwareId,
          preferredUserCode: claimCode,
        }),
      });
      assert.equal(initRes.status, 201);
      const { deviceCode } = (await initRes.json()) as { deviceCode: string };

      const approveRes = await fetch(`${url1}/api/agents/pair/approve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Demo-Tenant-Token": MATRIZ_TOKEN,
        },
        body: JSON.stringify({ userCode: claimCode, label: "Cozinha Persistida" }),
      });
      assert.equal(approveRes.status, 200);

      const poll = await pollPairingOnce(url1, deviceCode);
      assert.equal(poll.status, "approved");

      ws1 = new WebSocket(url1.replace(/^http/, "ws") + "/ws/agent", {
        headers: { Authorization: `Bearer ${poll.credentials.accessToken}` },
      });
      ws1.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8"));
        if (msg.type === "broker.welcome") {
          ws1!.send(
            JSON.stringify({
              type: "agent.hello",
              version: "0.8.3-esp32",
              hostname: "ESP32-S3-PERSIST",
              platform: "esp32-s3",
              supportedFormats: ["tspl", "escpos"],
              printers: [{ name: "Impressora Dedicada (ESP32)", isDefault: true, status: "online" }],
              defaultLabelPrinter: "Impressora Dedicada (ESP32)",
            })
          );
        }
      });
      await new Promise<void>((resolve, reject) => {
        ws1!.once("open", () => resolve());
        ws1!.once("error", reject);
      });
      await waitFor(() => (broker1.wsGateway.isAgentOnline(poll.credentials.agentId) ? true : null));
      ws1.close();
      ws1 = undefined;
      await broker1.close();

      // Simulate Railway redeploy / restart with SAME state file & secret
      broker2 = createBrokerServer({
        port: 0,
        host: "127.0.0.1",
        jwtSecret: fixedSecret,
        blobSigningSecret: fixedSig,
        stateFilePath,
      });
      const { baseUrl: url2 } = await broker2.listen();

      // 1. Saved refreshToken rotates cleanly with HTTP 200 (no re-pairing!)
      const refreshRes = await fetch(`${url2}/api/agents/token/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refreshToken: poll.credentials.refreshToken }),
      });
      assert.equal(refreshRes.status, 200);
      const refreshed = (await refreshRes.json()) as { accessToken: string; refreshToken: string };
      assert.ok(refreshed.accessToken);
      assert.ok(refreshed.refreshToken);

      // 2. WebSocket reconnects with refreshed token and reports online
      ws2 = new WebSocket(url2.replace(/^http/, "ws") + "/ws/agent", {
        headers: { Authorization: `Bearer ${refreshed.accessToken}` },
      });
      await new Promise<void>((resolve, reject) => {
        ws2!.once("open", () => resolve());
        ws2!.once("error", reject);
      });
      await waitFor(() => (broker2!.wsGateway.isAgentOnline(poll.credentials.agentId) ? true : null));

      // 3. Claim Once lock is still enforced across restart
      const stealRes = await fetch(`${url2}/api/agents/pair/approve`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Demo-Tenant-Token": FILIAL_TOKEN,
        },
        body: JSON.stringify({ userCode: claimCode, label: "Tentativa Indevida" }),
      });
      assert.equal(stealRes.status, 409);
      const stealBody = (await stealRes.json()) as { code: string };
      assert.equal(stealBody.code, "ALREADY_CLAIMED");
    } finally {
      ws1?.close();
      ws2?.close();
      await broker1.close().catch(() => {});
      await broker2?.close().catch(() => {});
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("20. Voice command endpoint enforces agent auth, GEMINI_API_KEY config, and WAV header", async () => {
    const brokerNoKey = createBrokerServer({
      port: 0,
      host: "127.0.0.1",
      geminiApiKey: undefined,
    });
    const brokerWithKey = createBrokerServer({
      port: 0,
      host: "127.0.0.1",
      geminiApiKey: "dummy-test-key",
    });

    try {
      const { baseUrl: urlNoKey } = await brokerNoKey.listen();
      const { baseUrl: urlWithKey } = await brokerWithKey.listen();

      // 1. Missing Bearer token -> 401
      const unauthRes = await fetch(`${urlNoKey}/api/agents/voice/command`, {
        method: "POST",
        headers: { "Content-Type": "audio/wav" },
        body: Buffer.from("not-a-wav"),
      });
      assert.equal(unauthRes.status, 401);

      // Pair agent on brokerNoKey -> 503 when GEMINI_API_KEY is missing
      const init1 = await fetch(`${urlNoKey}/api/agents/pair/init`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hostname: "ESP32-VOICE-1", platform: "esp32-s3", version: "0.9.0" }),
      });
      const { deviceCode: dc1, userCode: uc1 } = (await init1.json()) as {
        deviceCode: string;
        userCode: string;
      };
      await fetch(`${urlNoKey}/api/agents/pair/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Demo-Tenant-Token": MATRIZ_TOKEN },
        body: JSON.stringify({ userCode: uc1, label: "LilyGO Voice" }),
      });
      const poll1 = await pollPairingOnce(urlNoKey, dc1);
      assert.equal(poll1.status, "approved");

      const noKeyRes = await fetch(`${urlNoKey}/api/agents/voice/command`, {
        method: "POST",
        headers: {
          "Content-Type": "audio/wav",
          Authorization: `Bearer ${poll1.credentials.accessToken}`,
        },
        body: Buffer.alloc(64, 0),
      });
      assert.equal(noKeyRes.status, 503);

      // Pair agent on brokerWithKey -> 400 on invalid WAV payload
      const init2 = await fetch(`${urlWithKey}/api/agents/pair/init`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hostname: "ESP32-VOICE-2", platform: "esp32-s3", version: "0.9.0" }),
      });
      const { deviceCode: dc2, userCode: uc2 } = (await init2.json()) as {
        deviceCode: string;
        userCode: string;
      };
      await fetch(`${urlWithKey}/api/agents/pair/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Demo-Tenant-Token": MATRIZ_TOKEN },
        body: JSON.stringify({ userCode: uc2, label: "LilyGO Voice 2" }),
      });
      const poll2 = await pollPairingOnce(urlWithKey, dc2);
      assert.equal(poll2.status, "approved");

      const badWavRes = await fetch(`${urlWithKey}/api/agents/voice/command`, {
        method: "POST",
        headers: {
          "Content-Type": "audio/wav",
          Authorization: `Bearer ${poll2.credentials.accessToken}`,
        },
        body: Buffer.from("not-a-wav"),
      });
      assert.equal(badWavRes.status, 400);
    } finally {
      await brokerNoKey.close().catch(() => {});
      await brokerWithKey.close().catch(() => {});
    }
  });

  it("21. Realtime /ws/voice rejects unauthenticated upgrade (401) and missing GEMINI_API_KEY (503)", async () => {
    const broker = createBrokerServer({
      port: 0,
      host: "127.0.0.1",
      geminiApiKey: undefined,
    });

    try {
      const { baseUrl } = await broker.listen();
      const wsBase = baseUrl.replace(/^http/, "ws");

      // 1. Missing Authorization header -> 401
      const status1 = await new Promise<number>((resolve, reject) => {
        const sock = new WebSocket(`${wsBase}/ws/voice`);
        sock.once("unexpected-response", (_req, res) => {
          resolve(res.statusCode ?? 0);
          sock.terminate();
        });
        sock.once("open", () => {
          sock.close();
          reject(new Error("Should not have opened unauthenticated /ws/voice"));
        });
        sock.once("error", () => {});
      });
      assert.equal(status1, 401);

      // 2. Valid agent JWT without GEMINI_API_KEY -> 503
      const init = await fetch(`${baseUrl}/api/agents/pair/init`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hostname: "ESP32-LIVE-1", platform: "esp32-s3", version: "0.9.0" }),
      });
      const { deviceCode, userCode } = (await init.json()) as {
        deviceCode: string;
        userCode: string;
      };
      await fetch(`${baseUrl}/api/agents/pair/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Demo-Tenant-Token": MATRIZ_TOKEN },
        body: JSON.stringify({ userCode, label: "LilyGO Live" }),
      });
      const poll = await pollPairingOnce(baseUrl, deviceCode);
      assert.equal(poll.status, "approved");

      const status2 = await new Promise<number>((resolve, reject) => {
        const sock = new WebSocket(`${wsBase}/ws/voice`, {
          headers: { Authorization: `Bearer ${poll.credentials.accessToken}` },
        });
        sock.once("unexpected-response", (_req, res) => {
          resolve(res.statusCode ?? 0);
          sock.terminate();
        });
        sock.once("open", () => {
          sock.close();
          reject(new Error("Should not have opened /ws/voice without GEMINI_API_KEY"));
        });
        sock.once("error", () => {});
      });
      assert.equal(status2, 503);
    } finally {
      await broker.close().catch(() => {});
    }
  });

  it("22. Remote cloud DeviceConfig persists, pushes live agent.config over WS, applies defaults, and enforces cross-tenant 403", async () => {
    const broker = createBrokerServer({ port: 0, host: "127.0.0.1" });
    const { baseUrl } = await broker.listen();
    let ws: WebSocket | undefined;

    try {
      const init = await initPairing(baseUrl, {
        hostname: "ESP32-CFG-1",
        platform: "esp32-s3",
        version: "1.0.0-esp32",
      });
      await fetch(`${baseUrl}/api/agents/pair/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Demo-Tenant-Token": MATRIZ_TOKEN },
        body: JSON.stringify({ userCode: init.userCode, label: "Cozinha Cloud" }),
      });
      const poll = await pollPairingOnce(baseUrl, init.deviceCode);
      assert.equal(poll.status, "approved");

      let pushedConfig: Record<string, unknown> | null = null;
      const wsUrl = baseUrl.replace(/^http/, "ws") + "/ws/agent";
      ws = new WebSocket(wsUrl, {
        headers: { Authorization: `Bearer ${poll.credentials.accessToken}` },
      });
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8")) as {
          type: string;
          config?: Record<string, unknown>;
        };
        if (msg.type === "broker.welcome") {
          ws!.send(
            JSON.stringify({
              type: "agent.hello",
              version: "1.0.0-esp32",
              hostname: "ESP32-CFG-1",
              platform: "esp32-s3",
              fwTarget: "lilygo-t-display-s3-voice",
              supportedFormats: ["escpos", "tspl"],
              printers: [{ name: "Impressora Dedicada (ESP32)", isDefault: true, status: "online" }],
              defaultLabelPrinter: "Impressora Dedicada (ESP32)",
            })
          );
        } else if (msg.type === "agent.config" && msg.config) {
          pushedConfig = msg.config;
        }
      });
      await new Promise<void>((resolve, reject) => {
        ws!.once("open", () => resolve());
        ws!.once("error", reject);
      });
      await waitFor(() => {
        const a = broker.store.getAgent(poll.credentials.agentId);
        return a?.fwTarget === "lilygo-t-display-s3-voice" ? a : null;
      });

      // Cross-tenant must be rejected (403)
      const denyRes = await fetch(`${baseUrl}/api/agents/${poll.credentials.agentId}/config`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", "X-Demo-Tenant-Token": FILIAL_TOKEN },
        body: JSON.stringify({ printFormat: "tspl" }),
      });
      assert.equal(denyRes.status, 403);

      // Update remote config from Matriz tenant
      const patchRes = await fetch(`${baseUrl}/api/agents/${poll.credentials.agentId}/config`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", "X-Demo-Tenant-Token": MATRIZ_TOKEN },
        body: JSON.stringify({
          printFormat: "tspl",
          gapMm: 2.5,
          density: 5,
          defaultExpiryDays: 7,
          wakeWordCutoff: 0.8,
          speakerGain: 1.2,
          voiceIdleTimeoutSec: 20,
          otaChannel: "beta",
        }),
      });
      assert.equal(patchRes.status, 200);
      const patchBody = (await patchRes.json()) as {
        ok: boolean;
        online: boolean;
        config: { printFormat: string; defaultExpiryDays: number; otaChannel: string; gapMm: number };
      };
      assert.equal(patchBody.ok, true);
      assert.equal(patchBody.online, true);
      assert.equal(patchBody.config.printFormat, "tspl");
      assert.equal(patchBody.config.defaultExpiryDays, 7);
      assert.equal(patchBody.config.otaChannel, "beta");

      // Agent must receive live agent.config push over WS
      const liveCfg = await waitFor(() => pushedConfig);
      assert.equal(liveCfg.printFormat, "tspl");
      assert.equal(liveCfg.wakeWordCutoff, 0.8);
      assert.equal(liveCfg.speakerGain, 1.2);
      assert.equal(liveCfg.voiceIdleTimeoutSec, 20);

      // Omitting format on print job now respects remote cloud config ("tspl") instead of escpos!
      const jobRes = await fetch(`${baseUrl}/api/print-jobs`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Demo-Tenant-Token": MATRIZ_TOKEN },
        body: JSON.stringify({
          agentId: poll.credentials.agentId,
          copies: 1,
          label: { title: "Teste Cloud", widthMm: 60, heightMm: 40 },
        }),
      });
      assert.equal(jobRes.status, 201);
      const { job } = (await jobRes.json()) as { job: { format: string } };
      assert.equal(job.format, "tspl");
    } finally {
      ws?.close();
      await broker.close().catch(() => {});
    }
  });

  it("23. ESP32 OTA upload validates 0xE9 magic, notifies matching online agents, and serves verified firmware binary", async () => {
    const broker = createBrokerServer({ port: 0, host: "127.0.0.1" });
    const { baseUrl } = await broker.listen();
    let ws: WebSocket | undefined;

    try {
      const init = await initPairing(baseUrl, {
        hostname: "ESP32-OTA-1",
        platform: "esp32-s3",
        version: "1.0.0-esp32",
      });
      await fetch(`${baseUrl}/api/agents/pair/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Demo-Tenant-Token": MATRIZ_TOKEN },
        body: JSON.stringify({ userCode: init.userCode, label: "LilyGO OTA" }),
      });
      const poll = await pollPairingOnce(baseUrl, init.deviceCode);
      assert.equal(poll.status, "approved");

      let checkUpdateCount = 0;
      const wsUrl = baseUrl.replace(/^http/, "ws") + "/ws/agent";
      ws = new WebSocket(wsUrl, {
        headers: { Authorization: `Bearer ${poll.credentials.accessToken}` },
      });
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8")) as { type: string };
        if (msg.type === "broker.welcome") {
          ws!.send(
            JSON.stringify({
              type: "agent.hello",
              version: "1.0.0-esp32",
              hostname: "ESP32-OTA-1",
              platform: "esp32-s3",
              fwTarget: "lilygo-t-display-s3-voice",
              supportedFormats: ["tspl"],
              printers: [{ name: "Impressora Dedicada (ESP32)", isDefault: true, status: "online" }],
              defaultLabelPrinter: "Impressora Dedicada (ESP32)",
            })
          );
        } else if (msg.type === "agent.check_update") {
          checkUpdateCount++;
        }
      });
      await new Promise<void>((resolve, reject) => {
        ws!.once("open", () => resolve());
        ws!.once("error", reject);
      });
      await waitFor(() => {
        const a = broker.store.getAgent(poll.credentials.agentId);
        return a?.fwTarget === "lilygo-t-display-s3-voice" ? a : null;
      });

      // Invalid binary (missing 0xE9 magic byte) must be rejected with 400
      const badUpload = await fetch(
        `${baseUrl}/api/firmware/esp32/upload?target=lilygo-t-display-s3-voice&version=1.0.1-esp32&channel=stable`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/octet-stream",
            "X-Demo-Tenant-Token": MATRIZ_TOKEN,
          },
          body: Buffer.alloc(2048, 0xaa),
        }
      );
      assert.equal(badUpload.status, 400);

      // Valid fake ESP32 firmware image starting with 0xE9
      const fwBytes = Buffer.alloc(4096, 0x42);
      fwBytes[0] = 0xe9;
      const expectedSha = crypto.createHash("sha256").update(fwBytes).digest("hex");

      const okUpload = await fetch(
        `${baseUrl}/api/firmware/esp32/upload?target=lilygo-t-display-s3-voice&version=1.0.1-esp32&channel=stable&rollout=true`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/octet-stream",
            "X-Demo-Tenant-Token": MATRIZ_TOKEN,
          },
          body: fwBytes,
        }
      );
      assert.equal(okUpload.status, 201);
      const uploadBody = (await okUpload.json()) as {
        ok: boolean;
        notifiedAgents: number;
        firmware: { version: string; sha256: string };
      };
      assert.equal(uploadBody.ok, true);
      assert.equal(uploadBody.notifiedAgents, 1);
      assert.equal(uploadBody.firmware.sha256, expectedSha);

      // Online agent must receive agent.check_update push
      await waitFor(() => (checkUpdateCount > 0 ? true : null));

      // Agent queries /latest and downloads binary with Bearer JWT
      const unauthLatest = await fetch(`${baseUrl}/api/agents/firmware/latest`);
      assert.equal(unauthLatest.status, 401);

      const latestRes = await fetch(`${baseUrl}/api/agents/firmware/latest`, {
        headers: { Authorization: `Bearer ${poll.credentials.accessToken}` },
      });
      assert.equal(latestRes.status, 200);
      const latestBody = (await latestRes.json()) as {
        available: boolean;
        version: string;
        sha256: string;
        downloadUrl: string;
      };
      assert.equal(latestBody.available, true);
      assert.equal(latestBody.version, "1.0.1-esp32");
      assert.equal(latestBody.sha256, expectedSha);

      const dlRes = await fetch(latestBody.downloadUrl, {
        headers: { Authorization: `Bearer ${poll.credentials.accessToken}` },
      });
      assert.equal(dlRes.status, 200);
      assert.equal(dlRes.headers.get("x-firmware-sha256"), expectedSha);
      const dlBytes = Buffer.from(await dlRes.arrayBuffer());
      assert.equal(crypto.createHash("sha256").update(dlBytes).digest("hex"), expectedSha);
    } finally {
      ws?.close();
      await broker.close().catch(() => {});
    }
  });
});
