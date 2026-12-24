import type { EscposFeedMode, LabelPayload, TsplMode } from "@alo-printer/shared";
import { sha256Hex } from "./crypto.js";

/**
 * 203 DPI thermal resolution ≈ 8 dots/mm.
 * A 60x40mm label renders to 480x320 px (60 bytes/row = 19,200 bytes raw).
 */
const DOTS_PER_MM = 8;

/**
 * Compact 5x7 monochrome bitmap font (each glyph is 7 rows of 5-bit masks).
 * Includes printable ASCII 0x20..0x7E plus common Portuguese Latin-1 accents
 * so labels always render cleanly regardless of printer internal codepage.
 */
const FONT_5X7: Record<string, readonly number[]> = {
  " ": [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
  "!": [0x04, 0x04, 0x04, 0x04, 0x04, 0x00, 0x04],
  '"': [0x0a, 0x0a, 0x0a, 0x00, 0x00, 0x00, 0x00],
  "#": [0x0a, 0x0a, 0x1f, 0x0a, 0x1f, 0x0a, 0x0a],
  "$": [0x04, 0x0f, 0x14, 0x0e, 0x05, 0x1e, 0x04],
  "%": [0x18, 0x19, 0x02, 0x04, 0x08, 0x13, 0x03],
  "&": [0x0c, 0x12, 0x14, 0x08, 0x15, 0x12, 0x0d],
  "'": [0x04, 0x04, 0x08, 0x00, 0x00, 0x00, 0x00],
  "(": [0x02, 0x04, 0x08, 0x08, 0x08, 0x04, 0x02],
  ")": [0x08, 0x04, 0x02, 0x02, 0x02, 0x04, 0x08],
  "*": [0x00, 0x04, 0x15, 0x0e, 0x15, 0x04, 0x00],
  "+": [0x00, 0x04, 0x04, 0x1f, 0x04, 0x04, 0x00],
  ",": [0x00, 0x00, 0x00, 0x00, 0x0c, 0x04, 0x08],
  "-": [0x00, 0x00, 0x00, 0x1f, 0x00, 0x00, 0x00],
  ".": [0x00, 0x00, 0x00, 0x00, 0x00, 0x0c, 0x0c],
  "/": [0x01, 0x02, 0x02, 0x04, 0x08, 0x08, 0x10],
  "0": [0x0e, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0e],
  "1": [0x04, 0x0c, 0x04, 0x04, 0x04, 0x04, 0x0e],
  "2": [0x0e, 0x11, 0x01, 0x02, 0x04, 0x08, 0x1f],
  "3": [0x1f, 0x02, 0x04, 0x02, 0x01, 0x11, 0x0e],
  "4": [0x02, 0x06, 0x0a, 0x12, 0x1f, 0x02, 0x02],
  "5": [0x1f, 0x10, 0x1e, 0x01, 0x01, 0x11, 0x0e],
  "6": [0x06, 0x08, 0x10, 0x1e, 0x11, 0x11, 0x0e],
  "7": [0x1f, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
  "8": [0x0e, 0x11, 0x11, 0x0e, 0x11, 0x11, 0x0e],
  "9": [0x0e, 0x11, 0x11, 0x0f, 0x01, 0x02, 0x0c],
  ":": [0x00, 0x0c, 0x0c, 0x00, 0x0c, 0x0c, 0x00],
  ";": [0x00, 0x0c, 0x0c, 0x00, 0x0c, 0x04, 0x08],
  "<": [0x02, 0x04, 0x08, 0x10, 0x08, 0x04, 0x02],
  "=": [0x00, 0x00, 0x1f, 0x00, 0x1f, 0x00, 0x00],
  ">": [0x08, 0x04, 0x02, 0x01, 0x02, 0x04, 0x08],
  "?": [0x0e, 0x11, 0x01, 0x02, 0x04, 0x00, 0x04],
  "@": [0x0e, 0x11, 0x17, 0x15, 0x17, 0x10, 0x0e],
  A: [0x0e, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  B: [0x1e, 0x11, 0x11, 0x1e, 0x11, 0x11, 0x1e],
  C: [0x0e, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0e],
  D: [0x1c, 0x12, 0x11, 0x11, 0x11, 0x12, 0x1c],
  E: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x1f],
  F: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x10],
  G: [0x0e, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0f],
  H: [0x11, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  I: [0x0e, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0e],
  J: [0x07, 0x02, 0x02, 0x02, 0x02, 0x12, 0x0c],
  K: [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11],
  L: [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1f],
  M: [0x11, 0x1b, 0x15, 0x15, 0x11, 0x11, 0x11],
  N: [0x11, 0x11, 0x19, 0x15, 0x13, 0x11, 0x11],
  O: [0x0e, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
  P: [0x1e, 0x11, 0x11, 0x1e, 0x10, 0x10, 0x10],
  Q: [0x0e, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0d],
  R: [0x1e, 0x11, 0x11, 0x1e, 0x14, 0x12, 0x11],
  S: [0x0f, 0x10, 0x10, 0x0e, 0x01, 0x01, 0x1e],
  T: [0x1f, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
  U: [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
  V: [0x11, 0x11, 0x11, 0x11, 0x11, 0x0a, 0x04],
  W: [0x11, 0x11, 0x11, 0x15, 0x15, 0x15, 0x0a],
  X: [0x11, 0x11, 0x0a, 0x04, 0x0a, 0x11, 0x11],
  Y: [0x11, 0x11, 0x11, 0x0a, 0x04, 0x04, 0x04],
  Z: [0x1f, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1f],
  "[": [0x0e, 0x08, 0x08, 0x08, 0x08, 0x08, 0x0e],
  "\\": [0x10, 0x08, 0x08, 0x04, 0x02, 0x02, 0x01],
  "]": [0x0e, 0x02, 0x02, 0x02, 0x02, 0x02, 0x0e],
  "^": [0x04, 0x0a, 0x11, 0x00, 0x00, 0x00, 0x00],
  _: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x1f],
  "`": [0x08, 0x04, 0x02, 0x00, 0x00, 0x00, 0x00],
  a: [0x00, 0x00, 0x0e, 0x01, 0x0f, 0x11, 0x0f],
  b: [0x10, 0x10, 0x16, 0x19, 0x11, 0x11, 0x1e],
  c: [0x00, 0x00, 0x0e, 0x10, 0x10, 0x11, 0x0e],
  d: [0x01, 0x01, 0x0d, 0x13, 0x11, 0x11, 0x0f],
  e: [0x00, 0x00, 0x0e, 0x11, 0x1f, 0x10, 0x0e],
  f: [0x06, 0x09, 0x08, 0x1c, 0x08, 0x08, 0x08],
  g: [0x00, 0x0f, 0x11, 0x11, 0x0f, 0x01, 0x0e],
  h: [0x10, 0x10, 0x16, 0x19, 0x11, 0x11, 0x11],
  i: [0x04, 0x00, 0x0c, 0x04, 0x04, 0x04, 0x0e],
  j: [0x02, 0x00, 0x06, 0x02, 0x02, 0x12, 0x0c],
  k: [0x10, 0x10, 0x12, 0x14, 0x18, 0x14, 0x12],
  l: [0x0c, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0e],
  m: [0x00, 0x00, 0x1a, 0x15, 0x15, 0x11, 0x11],
  n: [0x00, 0x00, 0x16, 0x19, 0x11, 0x11, 0x11],
  o: [0x00, 0x00, 0x0e, 0x11, 0x11, 0x11, 0x0e],
  p: [0x00, 0x00, 0x1e, 0x11, 0x1e, 0x10, 0x10],
  q: [0x00, 0x00, 0x0d, 0x13, 0x0f, 0x01, 0x01],
  r: [0x00, 0x00, 0x16, 0x19, 0x10, 0x10, 0x10],
  s: [0x00, 0x00, 0x0f, 0x10, 0x0e, 0x01, 0x1e],
  t: [0x08, 0x08, 0x1c, 0x08, 0x08, 0x09, 0x06],
  u: [0x00, 0x00, 0x11, 0x11, 0x11, 0x13, 0x0d],
  v: [0x00, 0x00, 0x11, 0x11, 0x11, 0x0a, 0x04],
  w: [0x00, 0x00, 0x11, 0x11, 0x15, 0x15, 0x0a],
  x: [0x00, 0x00, 0x11, 0x0a, 0x04, 0x0a, 0x11],
  y: [0x00, 0x00, 0x11, 0x11, 0x0f, 0x01, 0x0e],
  z: [0x00, 0x00, 0x1f, 0x02, 0x04, 0x08, 0x1f],
  "{": [0x02, 0x04, 0x04, 0x08, 0x04, 0x04, 0x02],
  "|": [0x04, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
  "}": [0x08, 0x04, 0x04, 0x02, 0x04, 0x04, 0x08],
  "~": [0x00, 0x00, 0x08, 0x15, 0x02, 0x00, 0x00],
  // Symbols & Portuguese accents
  "°": [0x06, 0x09, 0x09, 0x06, 0x00, 0x00, 0x00],
  "·": [0x00, 0x00, 0x00, 0x0c, 0x0c, 0x00, 0x00],
  "—": [0x00, 0x00, 0x00, 0x1f, 0x00, 0x00, 0x00],
  "–": [0x00, 0x00, 0x00, 0x1f, 0x00, 0x00, 0x00],
  "×": [0x00, 0x11, 0x0a, 0x04, 0x0a, 0x11, 0x00],
  Á: [0x02, 0x04, 0x0e, 0x11, 0x1f, 0x11, 0x11],
  À: [0x08, 0x04, 0x0e, 0x11, 0x1f, 0x11, 0x11],
  Â: [0x04, 0x0a, 0x0e, 0x11, 0x1f, 0x11, 0x11],
  Ã: [0x0d, 0x16, 0x0e, 0x11, 0x1f, 0x11, 0x11],
  É: [0x02, 0x04, 0x1f, 0x10, 0x1e, 0x10, 0x1f],
  Ê: [0x04, 0x0a, 0x1f, 0x10, 0x1e, 0x10, 0x1f],
  Í: [0x02, 0x04, 0x0e, 0x04, 0x04, 0x04, 0x0e],
  Ó: [0x02, 0x04, 0x0e, 0x11, 0x11, 0x11, 0x0e],
  Ô: [0x04, 0x0a, 0x0e, 0x11, 0x11, 0x11, 0x0e],
  Õ: [0x0d, 0x16, 0x0e, 0x11, 0x11, 0x11, 0x0e],
  Ú: [0x02, 0x04, 0x11, 0x11, 0x11, 0x11, 0x0e],
  Ç: [0x0e, 0x11, 0x10, 0x10, 0x11, 0x0e, 0x06],
  á: [0x02, 0x04, 0x0e, 0x01, 0x0f, 0x11, 0x0f],
  à: [0x08, 0x04, 0x0e, 0x01, 0x0f, 0x11, 0x0f],
  â: [0x04, 0x0a, 0x0e, 0x01, 0x0f, 0x11, 0x0f],
  ã: [0x0d, 0x16, 0x0e, 0x01, 0x0f, 0x11, 0x0f],
  é: [0x02, 0x04, 0x0e, 0x11, 0x1f, 0x10, 0x0e],
  ê: [0x04, 0x0a, 0x0e, 0x11, 0x1f, 0x10, 0x0e],
  í: [0x02, 0x04, 0x00, 0x0c, 0x04, 0x04, 0x0e],
  ó: [0x02, 0x04, 0x0e, 0x11, 0x11, 0x11, 0x0e],
  ô: [0x04, 0x0a, 0x0e, 0x11, 0x11, 0x11, 0x0e],
  õ: [0x0d, 0x16, 0x0e, 0x11, 0x11, 0x11, 0x0e],
  ú: [0x02, 0x04, 0x11, 0x11, 0x11, 0x13, 0x0d],
  ç: [0x00, 0x0e, 0x10, 0x10, 0x11, 0x0e, 0x06],
};

function getGlyph(ch: string): readonly number[] {
  const exact = FONT_5X7[ch];
  if (exact) return exact;
  const base = ch.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  return FONT_5X7[base] ?? FONT_5X7["?"]!;
}

class MonoBitmap {
  readonly widthBytes: number;
  readonly widthPx: number;
  readonly heightPx: number;
  /** Bit = 1 represents BLACK (matches ESC/POS GS v 0). */
  readonly data: Buffer;

  constructor(widthPx: number, heightPx: number) {
    this.widthBytes = Math.ceil(widthPx / 8);
    this.widthPx = this.widthBytes * 8;
    this.heightPx = heightPx;
    this.data = Buffer.alloc(this.widthBytes * this.heightPx, 0);
  }

  setPixel(x: number, y: number): void {
    const ix = Math.floor(x);
    const iy = Math.floor(y);
    if (ix < 0 || ix >= this.widthPx || iy < 0 || iy >= this.heightPx) return;
    const byteIndex = iy * this.widthBytes + (ix >> 3);
    const bitMask = 0x80 >> (ix & 7);
    this.data[byteIndex] = (this.data[byteIndex] ?? 0) | bitMask;
  }

  fillRect(x: number, y: number, w: number, h: number): void {
    const x0 = Math.max(0, Math.floor(x));
    const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(this.widthPx, Math.floor(x + w));
    const y1 = Math.min(this.heightPx, Math.floor(y + h));
    for (let py = y0; py < y1; py++) {
      for (let px = x0; px < x1; px++) {
        this.setPixel(px, py);
      }
    }
  }

  strokeRect(x: number, y: number, w: number, h: number, thickness = 2): void {
    this.fillRect(x, y, w, thickness);
    this.fillRect(x, y + h - thickness, w, thickness);
    this.fillRect(x, y, thickness, h);
    this.fillRect(x + w - thickness, y, thickness, h);
  }

  drawDashedHLine(
    x: number,
    y: number,
    w: number,
    thickness = 2,
    dash = 10,
    gap = 6
  ): void {
    const step = dash + gap;
    for (let dx = 0; dx < w; dx += step) {
      const segW = Math.min(dash, w - dx);
      if (segW > 0) {
        this.fillRect(x + dx, y, segW, thickness);
      }
    }
  }

  drawCornerMarks(
    x: number,
    y: number,
    w: number,
    h: number,
    len = 18,
    thickness = 2
  ): void {
    // Top-left
    this.fillRect(x, y, len, thickness);
    this.fillRect(x, y, thickness, len);
    // Top-right
    this.fillRect(x + w - len, y, len, thickness);
    this.fillRect(x + w - thickness, y, thickness, len);
    // Bottom-left
    this.fillRect(x, y + h - thickness, len, thickness);
    this.fillRect(x, y + h - len, thickness, len);
    // Bottom-right
    this.fillRect(x + w - len, y + h - thickness, len, thickness);
    this.fillRect(x + w - thickness, y + h - len, thickness, len);
  }

  drawChar(ch: string, x: number, y: number, scale: number, bold = false): void {
    const glyph = getGlyph(ch);
    for (let row = 0; row < 7; row++) {
      const mask = glyph[row] ?? 0;
      for (let col = 0; col < 5; col++) {
        if ((mask & (1 << (4 - col))) !== 0) {
          this.fillRect(
            x + col * scale,
            y + row * scale,
            scale + (bold ? 1 : 0),
            scale
          );
        }
      }
    }
  }

  measureText(text: string, scale: number): number {
    if (!text.length) return 0;
    return text.length * 6 * scale - scale;
  }

  drawText(
    text: string,
    x: number,
    y: number,
    scale: number,
    options: { maxWidth?: number; align?: "left" | "center" | "right"; bold?: boolean } = {}
  ): void {
    const maxWidth = options.maxWidth ?? this.widthPx - x;
    const step = 6 * scale;
    let clipped = text;
    if (this.measureText(clipped, scale) > maxWidth) {
      const maxChars = Math.max(1, Math.floor((maxWidth + scale) / step));
      clipped =
        maxChars > 1 ? `${clipped.slice(0, maxChars - 1)}…` : clipped.slice(0, 1);
      // Use "..." if ellipsis not in glyph map
      if (clipped.endsWith("…")) {
        clipped = maxChars > 3 ? `${clipped.slice(0, maxChars - 3)}...` : clipped.slice(0, maxChars);
      }
    }
    const textW = this.measureText(clipped, scale);
    let cursorX = x;
    if (options.align === "center") {
      cursorX = x + Math.max(0, Math.floor((maxWidth - textW) / 2));
    } else if (options.align === "right") {
      cursorX = x + Math.max(0, maxWidth - textW);
    }

    for (const ch of clipped) {
      this.drawChar(ch, cursorX, y, scale, options.bold);
      cursorX += step;
    }
  }

  drawWrappedText(
    text: string,
    x: number,
    y: number,
    scale: number,
    maxWidth: number,
    maxLines: number,
    bold = false
  ): number {
    const step = 6 * scale;
    const maxChars = Math.max(1, Math.floor((maxWidth + scale) / step));
    const words = text.split(/\s+/).filter(Boolean);
    const lines: string[] = [];
    let current = "";

    for (const word of words) {
      if (!current) {
        current = word.slice(0, maxChars);
      } else if (current.length + 1 + word.length <= maxChars) {
        current = `${current} ${word}`;
      } else {
        lines.push(current);
        if (lines.length >= maxLines) break;
        current = word.slice(0, maxChars);
      }
    }
    if (lines.length < maxLines && current) {
      lines.push(current);
    }

    const lineHeight = 8 * scale + Math.max(2, scale);
    let cursorY = y;
    for (const line of lines.slice(0, maxLines)) {
      this.drawText(line, x, cursorY, scale, { maxWidth, bold });
      cursorY += lineHeight;
    }
    return cursorY;
  }

  /** Returns a copy with inverted bits (bit = 0 black, bit = 1 white) for TSPL BITMAP. */
  toInvertedBuffer(): Buffer {
    const out = Buffer.alloc(this.data.length);
    for (let i = 0; i < this.data.length; i++) {
      out[i] = (~this.data[i]!) & 0xff;
    }
    return out;
  }
}

function renderLabelBitmap(
  label: LabelPayload,
  options: { tenantName: string; jobRef: string; verticalInsetPx?: number }
): MonoBitmap {
  const widthPx = Math.max(160, Math.round(label.widthMm * DOTS_PER_MM));
  const heightPx = Math.max(
    104,
    Math.round(label.heightMm * DOTS_PER_MM) - (options.verticalInsetPx ?? 0)
  );
  const bmp = new MonoBitmap(widthPx, heightPx);

  const pad = Math.max(10, Math.round(Math.min(widthPx, heightPx) * 0.045));
  const innerW = bmp.widthPx - pad * 2;
  const compact = heightPx < 280;

  // Lightweight corner L-marks instead of full-width solid bars to prevent thermal head sticking
  bmp.drawCornerMarks(
    Math.floor(pad * 0.4),
    Math.floor(pad * 0.4),
    bmp.widthPx - Math.floor(pad * 0.8),
    bmp.heightPx - Math.floor(pad * 0.8),
    18,
    2
  );

  let y = pad;

  // Header band (tenant name + size)
  const headerScale = compact ? 1 : 2;
  bmp.drawText(options.tenantName.toUpperCase(), pad, y, headerScale, {
    maxWidth: Math.floor(innerW * 0.72),
    bold: true,
  });
  bmp.drawText(
    `${Math.round(label.widthMm)}x${Math.round(label.heightMm)}mm`,
    pad + Math.floor(innerW * 0.7),
    y,
    headerScale,
    {
      maxWidth: Math.floor(innerW * 0.3),
      align: "right",
    }
  );
  y += 7 * headerScale + 6;
  bmp.drawDashedHLine(pad, y, innerW, 2, 10, 6);
  y += 8;

  // Main title (wrapped up to 2 lines)
  const titleScale = widthPx >= 420 && heightPx >= 280 ? 3 : 2;
  y = bmp.drawWrappedText(label.title, pad, y, titleScale, innerW, 2, true);
  y += 4;

  // Manipulated / Batch / Expiry rows
  const metaScale = compact ? 1 : 2;
  if (label.subtitle) {
    bmp.drawText(label.subtitle, pad, y, metaScale, { maxWidth: innerW });
    y += 7 * metaScale + 6;
  }

  if (label.manipulatedAt) {
    bmp.drawText(`MANIP: ${label.manipulatedAt}`, pad, y, metaScale, {
      maxWidth: innerW,
      bold: true,
    });
    y += 7 * metaScale + 6;
  }

  const details: string[] = [];
  if (label.batch) details.push(`LOTE: ${label.batch}`);
  if (label.expiry) details.push(`VAL: ${label.expiry}`);
  if (details.length > 0) {
    bmp.drawText(details.join(" | "), pad, y, metaScale, {
      maxWidth: innerW,
      bold: true,
    });
    y += 7 * metaScale + 8;
  }

  // Footer text height + barcode area
  const footerScale = compact ? 1 : 2;
  const footerH = 7 * footerScale + 4;
  const footerY = bmp.heightPx - pad - footerH + 2;
  const barcodeTop = Math.max(y + 4, footerY - Math.max(36, Math.round(heightPx * 0.24)) - 6);
  const barcodeHeight = Math.max(0, footerY - barcodeTop - 6);
  const codeText = label.sku || options.jobRef.slice(0, 8).toUpperCase();

  if (barcodeHeight >= 18) {
    const digest = sha256Hex(codeText);
    const barAreaW = Math.floor(innerW * 0.88);
    const startX = pad + Math.floor((innerW - barAreaW) / 2);
    const units = 64;
    const unitW = barAreaW / units;

    for (let i = 0; i < units; i++) {
      if (i === 0 || i === 2 || i === units - 1 || i === units - 3) {
        bmp.fillRect(startX + i * unitW, barcodeTop, Math.max(1, unitW * 0.85), barcodeHeight);
        continue;
      }
      const nibble = parseInt(digest[i % digest.length]!, 16);
      if ((nibble + i) % 2 === 0) {
        const wide = nibble > 9 ? 1.15 : 0.72;
        bmp.fillRect(startX + i * unitW, barcodeTop, Math.max(1, unitW * wide), barcodeHeight);
      }
    }
  }

  // Footer SKU + job short reference
  bmp.drawText(
    `${codeText} · #${options.jobRef.slice(0, 8)}`,
    pad,
    footerY,
    footerScale,
    { maxWidth: innerW, align: "center", bold: true }
  );

  return bmp;
}

/**
 * Generates an ESC/POS binary print stream with 1-bit raster bitmap (`GS v 0`).
 * Works identically on any generic ESC/POS thermal printer with perfect Portuguese accents.
 */
export function generateLabelEscPos(
  label: LabelPayload,
  options: {
    tenantName: string;
    jobRef: string;
    copies: number;
    mode?: EscposFeedMode;
  }
): Buffer {
  const bmp = renderLabelBitmap(label, options);
  const copies = Math.max(1, Math.min(50, Math.floor(options.copies || 1)));
  const mode: EscposFeedMode = options.mode ?? "gap";

  const xL = bmp.widthBytes & 0xff;
  const xH = (bmp.widthBytes >> 8) & 0xff;
  const BAND_ROWS = 24;

  const initCmd = Buffer.from([0x1b, 0x40]); // ESC @
  const alignLeft = Buffer.from([0x1b, 0x61, 0x00]); // ESC a 0
  const endOfLabel =
    mode === "continuous"
      ? Buffer.from([0x1b, 0x64, 0x03, 0x1d, 0x56, 0x42, 0x00]) // ESC d 3 + GS V 66 0 (partial cut)
      : Buffer.from([0x1d, 0x0c]); // GS FF (advance to next label gap/mark)

  const parts: Buffer[] = [initCmd];
  for (let i = 0; i < copies; i++) {
    parts.push(alignLeft);
    for (let y = 0; y < bmp.heightPx; y += BAND_ROWS) {
      const rows = Math.min(BAND_ROWS, bmp.heightPx - y);
      const yL = rows & 0xff;
      const yH = (rows >> 8) & 0xff;
      const rasterHeader = Buffer.from([0x1d, 0x76, 0x30, 0x00, xL, xH, yL, yH]);
      const start = y * bmp.widthBytes;
      const end = (y + rows) * bmp.widthBytes;
      parts.push(rasterHeader, bmp.data.subarray(start, end));
    }
    parts.push(endOfLabel);
  }
  return Buffer.concat(parts);
}

function toTsplAscii(input: string, maxLen = 40): string {
  return input
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/"/g, "'")
    .replace(/[^\x20-\x7e]/g, " ")
    .trim()
    .slice(0, maxLen);
}

/**
 * Generates a TSPL command stream with either 1-bit inverted raster BITMAP
 * or ultra-lightweight native TSPL TEXT commands.
 * Defaults are tuned to prevent thermal head sticking and gap drift on budget printers.
 */
export function generateLabelTspl(
  label: LabelPayload,
  options: {
    tenantName: string;
    jobRef: string;
    copies: number;
    gapMm?: number;
    density?: number;
    speed?: number;
    tear?: boolean;
    tsplMode?: TsplMode;
  }
): Buffer {
  const copies = Math.max(1, Math.min(50, Math.floor(options.copies || 1)));
  const gapMm = Math.max(0, Math.min(20, options.gapMm ?? 3));
  const density = Math.max(1, Math.min(15, Math.round(options.density ?? 6)));
  const speed = Math.max(1, Math.min(8, Math.round(options.speed ?? 4)));
  const tear = options.tear ?? true;
  const tsplMode: TsplMode = options.tsplMode ?? "bitmap";
  const gapVal = Number.isInteger(gapMm) ? String(gapMm) : gapMm.toFixed(1);

  const headerLines = [
    `SIZE ${Math.round(label.widthMm)} mm,${Math.round(label.heightMm)} mm`,
    `GAP ${gapVal} mm,0 mm`,
    `SPEED ${speed}`,
    `DENSITY ${density}`,
    `DIRECTION 1`,
    `REFERENCE 0,0`,
    `OFFSET 0 mm`,
    `SET TEAR ${tear ? "ON" : "OFF"}`,
    `CLS`,
  ];

  if (tsplMode === "text") {
    const codeText = toTsplAscii(label.sku || options.jobRef.slice(0, 8).toUpperCase(), 24);
    const cmds = [...headerLines];
    cmds.push(`TEXT 16,16,"2",0,1,1,"${toTsplAscii(options.tenantName.toUpperCase(), 24)}"`);
    let y = 52;
    cmds.push(`TEXT 16,${y},"3",0,1,1,"${toTsplAscii(label.title, 26)}"`);
    y += 40;
    if (label.subtitle) {
      cmds.push(`TEXT 16,${y},"2",0,1,1,"${toTsplAscii(label.subtitle, 30)}"`);
      y += 30;
    }
    if (label.manipulatedAt) {
      cmds.push(`TEXT 16,${y},"2",0,1,1,"MANIP:${toTsplAscii(label.manipulatedAt, 16)}"`);
      y += 30;
    }
    const details: string[] = [];
    if (label.batch) details.push(`LOTE:${toTsplAscii(label.batch, 16)}`);
    if (label.expiry) details.push(`VAL:${toTsplAscii(label.expiry, 16)}`);
    if (details.length > 0) {
      cmds.push(`TEXT 16,${y},"2",0,1,1,"${details.join(" | ")}"`);
      y += 34;
    }
    const labelHeightDots = Math.round(label.heightMm * DOTS_PER_MM);
    const footerY = Math.max(y + 64, labelHeightDots - 36);
    const barcodeY = Math.max(y + 4, footerY - 64);
    const barcodeH = Math.max(24, Math.min(52, footerY - barcodeY - 12));
    if (barcodeH >= 24 && barcodeY + barcodeH < labelHeightDots - 20) {
      cmds.push(`BARCODE 24,${barcodeY},"128",${barcodeH},0,0,2,2,"${codeText}"`);
    }
    cmds.push(`TEXT 16,${footerY},"1",0,1,1,"${codeText} #${options.jobRef.slice(0, 8)}"`);
    cmds.push(`PRINT ${copies},1`, "");
    return Buffer.from(cmds.join("\r\n"), "ascii");
  }

  const bmp = renderLabelBitmap(label, {
    tenantName: options.tenantName,
    jobRef: options.jobRef,
    verticalInsetPx: 16,
  });
  const inverted = bmp.toInvertedBuffer();

  const header = Buffer.from(
    [...headerLines, `BITMAP 0,8,${bmp.widthBytes},${bmp.heightPx},0,`].join("\r\n"),
    "ascii"
  );
  const footer = Buffer.from(`\r\nPRINT ${copies},1\r\n`, "ascii");

  return Buffer.concat([header, inverted, footer]);
}

/**
 * Generates a TSPL GAPDETECT command to calibrate the printer's optical gap sensor.
 */
export function generateTsplCalibrateGap(
  widthMm = 60,
  heightMm = 40,
  gapMm = 3
): Buffer {
  const w = Math.max(20, Math.min(210, Math.round(widthMm)));
  const h = Math.max(15, Math.min(297, Math.round(heightMm)));
  const g = Math.max(0, Math.min(20, gapMm));
  const gapVal = Number.isInteger(g) ? String(g) : g.toFixed(1);
  return Buffer.from(
    [`SIZE ${w} mm,${h} mm`, `GAP ${gapVal} mm,0 mm`, `GAPDETECT`, ``].join("\r\n"),
    "ascii"
  );
}
