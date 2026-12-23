import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.join(__dirname, "dist");

await fs.mkdir(distDir, { recursive: true });

await esbuild.build({
  entryPoints: [path.join(__dirname, "src/main.ts")],
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  outfile: path.join(distDir, "main.cjs"),
  external: ["electron"],
  sourcemap: false,
  minify: true,
  logLevel: "info",
});

await esbuild.build({
  entryPoints: [path.join(__dirname, "src/preload.ts")],
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  outfile: path.join(distDir, "preload.cjs"),
  external: ["electron"],
  sourcemap: false,
  minify: true,
  logLevel: "info",
});

console.log("[desktop] Built dist/main.cjs and dist/preload.cjs");
