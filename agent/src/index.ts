import { loadAgentConfig } from "./config.js";
import { AloPrinterAgent } from "./client.js";
import { ensurePairedCredentials } from "./pairing.js";
import { AgentUpdater } from "./updater.js";
import { OsCredentialVault } from "./vault.js";

async function main(): Promise<void> {
  const config = loadAgentConfig();
  if (process.argv.includes("--version") || process.argv.includes("-v")) {
    console.log(config.version);
    process.exit(0);
  }
  const vault = new OsCredentialVault(config.dataDir);

  let updater: AgentUpdater | undefined;
  if (config.autoUpdateEnabled && config.updatePublicKeyPem) {
    updater = new AgentUpdater({
      brokerUrl: config.brokerUrl,
      dataDir: config.dataDir,
      currentVersion: config.version,
      publicKeyPem: config.updatePublicKeyPem,
    });

    const bootUpdate = await updater.applyPendingUpdateOnStartup();
    if (bootUpdate.applied) {
      console.log(
        `[updater] Atualização aplicada na inicialização: v${bootUpdate.fromVersion} -> v${bootUpdate.toVersion}`
      );
    } else if (bootUpdate.rejectedReason) {
      console.warn(
        `[updater] Atualização pendente rejeitada por segurança: ${bootUpdate.rejectedReason}`
      );
    }
  }

  console.log("======================================================");
  console.log("  Alô Printer — Desktop Agent                         ");
  console.log("======================================================");
  console.log(`  Broker:      ${config.brokerUrl}`);
  console.log(`  Host:        ${config.hostname} (${process.platform}-${process.arch})`);
  console.log(`  Dry-Run:     ${config.dryRun ? "ENABLED (sem imprimir papel)" : "OFF (impressão real)"}`);
  console.log(`  Auto-Update: ${updater ? "ATIVO (Ed25519 + aplica ao reiniciar)" : "aguardando ALO_PRINTER_UPDATE_PUBLIC_KEY"}`);
  console.log(`  Vault:       OS-native (${process.platform === "win32" ? "Windows DPAPI" : process.platform === "darwin" ? "macOS Keychain" : "libsecret"})`);
  console.log("======================================================");

  await ensurePairedCredentials(config.brokerUrl, vault, {
    hostname: config.hostname,
    platform: `${process.platform}-${process.arch}`,
    version: config.version,
  });

  const agent = new AloPrinterAgent(
    config,
    vault,
    {
      onConnected: (creds) => {
        console.log(`[agent] Conectado como "${creds.label}" (tenant: ${creds.tenantId}, agentId: ${creds.agentId})`);
      },
      onJobCompleted: (jobId, res) => {
        console.log(
          `[agent] Job ${jobId.slice(0, 8)} concluído -> "${res.printerName}" (${res.copies}x, ${res.bytes}B${res.dryRun ? ", DRY-RUN" : ""})`
        );
      },
      onRevoked: (reason) => {
        console.error(`[agent] Dispositivo revogado (${reason}). Reinicie o agente para parear novamente.`);
        process.exit(1);
      },
      onRestartRequested: (reason) => {
        console.log(`[agent] Reinício solicitado (${reason}). Encerrando para o supervisor reiniciar...`);
        process.exit(0);
      },
    },
    updater
  );

  await agent.start();

  const shutdown = async () => {
    console.log("\n[agent] Encerrando...");
    await agent.stop();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("[agent] Erro fatal:", err);
  process.exit(1);
});
