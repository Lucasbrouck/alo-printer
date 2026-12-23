import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const outDir = path.join(rootDir, "dist-release");

await fs.mkdir(outDir, { recursive: true });

const outfile = path.join(outDir, "agent.cjs");

await esbuild.build({
  entryPoints: [path.join(rootDir, "agent/src/index.ts")],
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  outfile,
  sourcemap: false,
  minify: true,
  banner: {
    js: "// Alo Printer Agent single-file bundle",
  },
  // pdf-to-printer spawns SumatraPDF-3.4.6-32.exe resolved relative to its package dir.
  // Keeping it bundled works for JS, while the installer also copies SumatraPDF next to the binary.
  external: [],
  logLevel: "info",
});

const seaConfig = {
  main: "./agent.cjs",
  output: "./sea-prep.blob",
  disableExperimentalSEAWarning: true,
  useSnapshot: false,
  useCodeCache: true,
};

await fs.writeFile(
  path.join(outDir, "sea-config.json"),
  JSON.stringify(seaConfig, null, 2),
  "utf8"
);

// Copy SumatraPDF binary alongside bundle if available (for Windows Inno Setup packaging)
const sumatraSrc = path.join(
  rootDir,
  "node_modules/pdf-to-printer/dist/SumatraPDF-3.4.6-32.exe"
);
try {
  await fs.copyFile(sumatraSrc, path.join(outDir, "SumatraPDF-3.4.6-32.exe"));
  console.log("[bundle] Copied SumatraPDF-3.4.6-32.exe to dist-release/");
} catch {
  // Non-Windows or optional binary not present
}

const stat = await fs.stat(outfile);
console.log(
  `[bundle] Created ${path.relative(rootDir, outfile)} (${(stat.size / 1024).toFixed(1)} KB)`
);
console.log("[bundle] Created dist-release/sea-config.json");
