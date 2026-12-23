import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.join(__dirname, "dist");
const stageDir = path.join(__dirname, "stage");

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

// Prepare a clean, dependency-free staging directory for electron-builder
// so it never tries to run npm install or prune root workspace devDependencies.
await fs.rm(stageDir, { recursive: true, force: true });
await fs.mkdir(stageDir, { recursive: true });
await fs.cp(distDir, path.join(stageDir, "dist"), { recursive: true });
await fs.cp(path.join(__dirname, "renderer"), path.join(stageDir, "renderer"), { recursive: true });
await fs.cp(path.join(__dirname, "assets"), path.join(stageDir, "assets"), { recursive: true });

const rootPkg = JSON.parse(await fs.readFile(path.join(__dirname, "package.json"), "utf8"));
const stagePkg = {
  name: "alo-printer",
  productName: "Alô Printer",
  version: rootPkg.version,
  description: rootPkg.description,
  author: rootPkg.author,
  main: "dist/main.cjs",
};
await fs.writeFile(
  path.join(stageDir, "package.json"),
  JSON.stringify(stagePkg, null, 2),
  "utf8"
);

console.log("[desktop] Built dist/main.cjs, dist/preload.cjs, and clean stage/ directory");
