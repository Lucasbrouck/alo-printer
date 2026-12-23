import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const val = argv[i + 1];
      args[key] = val;
      i++;
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const rawVersion = args.version || process.env.RELEASE_VERSION || "0.1.0";
const version = rawVersion.replace(/^v/i, "");
const dir = path.resolve(args.dir || "./release-artifacts");
const outDir = path.resolve(args["out-dir"] || dir);
const baseUrl = (args["base-url"] || "").replace(/\/$/, "");
const notes = args.notes || `Alô Printer v${version}`;
const keyEnvName = args["private-key-env"] || "UPDATER_ED25519_PRIVATE_KEY";
const privateKeyRaw = process.env[keyEnvName];

if (!/^\d+\.\d+\.\d+$/.test(version)) {
  console.error(`Invalid semver version: "${version}"`);
  process.exit(1);
}
if (!baseUrl) {
  console.error("Missing --base-url (e.g., https://github.com/org/repo/releases/download/v0.2.0)");
  process.exit(1);
}
if (!privateKeyRaw) {
  console.error(`Missing Ed25519 private key in env var ${keyEnvName}`);
  process.exit(1);
}

const privateKeyPem = privateKeyRaw.replace(/\\n/g, "\n");

const PLATFORM_FILES = [
  {
    platform: "win32-x64",
    label: "Windows (64-bit)",
    filename: "alo-printer-setup-win32-x64.exe",
    installerType: "exe",
  },
  {
    platform: "darwin-arm64",
    label: "macOS (Apple Silicon M1–M4)",
    filename: "alo-printer-darwin-arm64.tar.gz",
    installerType: "tar.gz",
  },
  {
    platform: "darwin-x64",
    label: "macOS (Intel)",
    filename: "alo-printer-darwin-x64.tar.gz",
    installerType: "tar.gz",
  },
  {
    platform: "linux-x64",
    label: "Linux (x64)",
    filename: "alo-printer-linux-x64.tar.gz",
    installerType: "tar.gz",
  },
];

const artifacts = {};

for (const item of PLATFORM_FILES) {
  const fullPath = path.join(dir, item.filename);
  try {
    const buf = await fs.readFile(fullPath);
    const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
    artifacts[item.platform] = {
      platform: item.platform,
      label: item.label,
      filename: item.filename,
      installerType: item.installerType,
      url: `${baseUrl}/${item.filename}`,
      sha256,
      size: buf.length,
    };
  } catch {
    console.warn(`[sign-manifest] Skipping missing artifact: ${item.filename}`);
  }
}

if (Object.keys(artifacts).length === 0) {
  console.error(`[sign-manifest] No artifacts found in ${dir}`);
  process.exit(1);
}

const manifest = {
  version,
  releasedAt: new Date().toISOString(),
  notes,
  artifacts,
};

const canonicalJson = JSON.stringify(manifest, null, 2);
const signature = crypto
  .sign(null, Buffer.from(canonicalJson, "utf8"), privateKeyPem)
  .toString("base64");

await fs.mkdir(outDir, { recursive: true });
await fs.writeFile(path.join(outDir, "manifest.json"), canonicalJson, "utf8");
await fs.writeFile(path.join(outDir, "manifest.json.sig"), signature, "utf8");

console.log(`[sign-manifest] Signed manifest v${version} (${Object.keys(artifacts).length} artifacts)`);
