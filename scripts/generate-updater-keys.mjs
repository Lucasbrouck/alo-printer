import crypto from "node:crypto";

const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519", {
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

console.log("=========================================================");
console.log("  Alô Printer — Par de Chaves Ed25519 (Auto-Updater)     ");
console.log("=========================================================\n");

console.log("1) CHAVE PRIVADA — Salve em GitHub Actions Secret:");
console.log("   Nome do Secret: UPDATER_ED25519_PRIVATE_KEY");
console.log("   (NUNCA comite esta chave no repositório!)\n");
console.log(privateKey);

console.log("2) CHAVE PÚBLICA — Embutir no Agent e configurar no Broker:");
console.log("   Env var: ALO_PRINTER_UPDATE_PUBLIC_KEY / UPDATER_ED25519_PUBLIC_KEY\n");
console.log(publicKey);

console.log("3) Dica para uso em variável de ambiente de uma linha:");
console.log("   Substitua quebras de linha por \\n (o broker e o agent fazem unescape).");
