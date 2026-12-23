import os from "node:os";
import { createBrokerServer } from "./server.js";

function getLanAddresses(): string[] {
  const urls: string[] = [];
  const nets = os.networkInterfaces();
  for (const entries of Object.values(nets)) {
    for (const net of entries ?? []) {
      if (net.family === "IPv4" && !net.internal) {
        urls.push(net.address);
      }
    }
  }
  return urls;
}

const broker = createBrokerServer();
const { port } = await broker.listen();

console.log("======================================================");
console.log("  Alô Printer — Cloud Print Broker (Demo & Blueprint) ");
console.log("======================================================");
console.log(`  Local:    http://localhost:${port}`);
for (const ip of getLanAddresses()) {
  console.log(`  LAN/Cell: http://${ip}:${port}`);
}
console.log(`  WS Agent: ws://localhost:${port}/ws/agent`);
if (broker.config.ephemeralSecrets) {
  console.log(
    "  [INFO] Ephemeral JWT/AES secrets generated for this session."
  );
  console.log(
    "         Set JWT_SECRET, BLOB_SIGNING_SECRET, BLOB_ENCRYPTION_KEY in prod."
  );
}
console.log("======================================================");

const shutdown = async () => {
  console.log("\nShutting down Alô Printer Broker...");
  await broker.close();
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
