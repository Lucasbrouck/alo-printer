import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tauriIconsDir = path.resolve(__dirname, "../tauri-app/src-tauri/icons");
const tauriUiDir = path.resolve(__dirname, "../tauri-app/ui");

function makeCrcTable() {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
}

const CRC_TABLE = makeCrcTable();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function lerp(a, b, t) {
  return Math.round(a + (b - a) * t);
}

function inRoundedRect(x, y, rx, ry, rw, rh, r) {
  if (x < rx || x > rx + rw || y < ry || y > ry + rh) return false;
  const dx = Math.max(rx + r - x, 0, x - (rx + rw - r));
  const dy = Math.max(ry + r - y, 0, y - (ry + rh - r));
  return dx * dx + dy * dy <= r * r;
}

function renderPrinterIconPng(size) {
  const raw = Buffer.alloc(size * (1 + size * 4));
  const bgMargin = size * 0.04;
  const bgSize = size - bgMargin * 2;
  const bgRadius = size * 0.23;

  for (let y = 0; y < size; y++) {
    const rowStart = y * (1 + size * 4);
    raw[rowStart] = 0; // PNG filter none
    for (let x = 0; x < size; x++) {
      const px = rowStart + 1 + x * 4;
      const nx = x / size;
      const ny = y / size;

      if (!inRoundedRect(x, y, bgMargin, bgMargin, bgSize, bgSize, bgRadius)) {
        raw[px] = 0;
        raw[px + 1] = 0;
        raw[px + 2] = 0;
        raw[px + 3] = 0;
        continue;
      }

      // Soft emerald -> teal gradient background
      const t = Math.min(1, Math.max(0, (nx + ny) * 0.55));
      let r = lerp(22, 14, t);
      let g = lerp(197, 165, t);
      let b = lerp(110, 200, t);
      let a = 255;

      // Printer top paper feed (white)
      const inTopPaper = inRoundedRect(x, y, size * 0.3, size * 0.2, size * 0.4, size * 0.22, size * 0.03);
      // Printer body (white)
      const inBody = inRoundedRect(x, y, size * 0.19, size * 0.37, size * 0.62, size * 0.29, size * 0.07);
      // Label slot cutout
      const inSlot = inRoundedRect(x, y, size * 0.28, size * 0.55, size * 0.44, size * 0.045, size * 0.015);
      // Bottom printed label sticking out (white)
      const inLabel = inRoundedRect(x, y, size * 0.3, size * 0.57, size * 0.4, size * 0.23, size * 0.03);
      // Status dot (emerald)
      const dotDist = Math.hypot(x - size * 0.72, y - size * 0.45);
      const inDot = dotDist <= size * 0.032;
      // Label barcode lines
      const inLine1 = nx >= 0.36 && nx <= 0.64 && ny >= 0.64 && ny <= 0.665;
      const inLine2 = nx >= 0.36 && nx <= 0.58 && ny >= 0.69 && ny <= 0.715;
      const inLine3 = nx >= 0.36 && nx <= 0.52 && ny >= 0.74 && ny <= 0.765;

      if (inTopPaper || inBody || inLabel) {
        r = 255;
        g = 255;
        b = 255;
      }
      if (inSlot) {
        r = 15;
        g = 23;
        b = 42;
      }
      if (inDot) {
        r = 16;
        g = 185;
        b = 129;
      }
      if (inLine1 || inLine2 || inLine3) {
        r = 15;
        g = 118;
        b = 110;
      }

      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
      raw[px + 3] = a;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = zlib.deflateSync(raw, { level: 9 });
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function wrapPngAsIco(pngBuf, size) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // ICO type
  header.writeUInt16LE(1, 4); // 1 image

  const entry = Buffer.alloc(16);
  entry[0] = size >= 256 ? 0 : size;
  entry[1] = size >= 256 ? 0 : size;
  entry[2] = 0; // palette colors
  entry[3] = 0; // reserved
  entry.writeUInt16LE(1, 4); // color planes
  entry.writeUInt16LE(32, 6); // bpp
  entry.writeUInt32LE(pngBuf.length, 8);
  entry.writeUInt32LE(22, 12); // offset to image data

  return Buffer.concat([header, entry, pngBuf]);
}

await fs.mkdir(tauriIconsDir, { recursive: true });
await fs.mkdir(tauriUiDir, { recursive: true });
const icon512 = renderPrinterIconPng(512);
const icon256 = renderPrinterIconPng(256);
const icon128 = renderPrinterIconPng(128);
const icon32 = renderPrinterIconPng(32);
const iconIco = wrapPngAsIco(icon256, 256);

await fs.writeFile(path.join(tauriIconsDir, "icon.png"), icon512);
await fs.writeFile(path.join(tauriIconsDir, "128x128@2x.png"), icon256);
await fs.writeFile(path.join(tauriIconsDir, "128x128.png"), icon128);
await fs.writeFile(path.join(tauriIconsDir, "32x32.png"), icon32);
await fs.writeFile(path.join(tauriIconsDir, "icon.ico"), iconIco);
await fs.writeFile(path.join(tauriUiDir, "icon.png"), icon128);

console.log(
  `[icons] Generated Tauri icons (icon.png 512px, 128x128@2x.png, 128x128.png, 32x32.png, icon.ico) + ui/icon.png`
);
