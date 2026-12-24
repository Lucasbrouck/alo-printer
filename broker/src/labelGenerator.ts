import PDFDocument from "pdfkit";
import type { LabelPayload } from "@alo-printer/shared";
import { sha256Hex } from "./crypto.js";

const MM_TO_PT = 72 / 25.4;

function mmToPt(mm: number): number {
  return mm * MM_TO_PT;
}

/**
 * Generates an exact-dimension thermal-friendly monochrome PDF label.
 * Generated strictly server-side from validated structured fields (never
 * accepting arbitrary user-uploaded PDFs).
 */
export async function generateLabelPdf(
  label: LabelPayload,
  options: { tenantName: string; jobRef: string }
): Promise<Buffer> {
  const widthPt = mmToPt(label.widthMm);
  const heightPt = mmToPt(label.heightMm);
  const pad = Math.min(widthPt, heightPt) * 0.06;

  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({
      size: [widthPt, heightPt],
      margin: 0,
      compress: true,
      info: {
        Title: label.title,
        Author: "Alo Printer",
        Creator: "Alo Printer Broker",
      },
    });

    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    // Outer crisp border for thermal alignment verification
    doc
      .lineWidth(0.8)
      .strokeColor("#000000")
      .rect(pad * 0.5, pad * 0.5, widthPt - pad, heightPt - pad)
      .stroke();

    const innerW = widthPt - pad * 2;
    let y = pad;

    // Header band (tenant name + size)
    const headerSize = Math.max(5.5, Math.min(7.5, heightPt * 0.06));
    doc
      .fillColor("#000000")
      .font("Helvetica-Bold")
      .fontSize(headerSize)
      .text(options.tenantName.toUpperCase(), pad, y, {
        width: innerW * 0.72,
        ellipsis: true,
        lineBreak: false,
      });

    doc
      .font("Helvetica")
      .fontSize(headerSize - 0.5)
      .text(
        `${Math.round(label.widthMm)}x${Math.round(label.heightMm)}mm`,
        pad + innerW * 0.7,
        y,
        {
          width: innerW * 0.3,
          align: "right",
          lineBreak: false,
        }
      );

    y += headerSize + 3;
    doc
      .moveTo(pad, y)
      .lineTo(widthPt - pad, y)
      .lineWidth(0.6)
      .stroke();
    y += 4;

    // Main title
    const titleSize = Math.max(8, Math.min(13, heightPt * 0.115));
    doc
      .font("Helvetica-Bold")
      .fontSize(titleSize)
      .text(label.title, pad, y, {
        width: innerW,
        height: titleSize * 2.2,
        ellipsis: true,
      });
    y += titleSize * 1.45;

    // Subtitle
    const metaSize = Math.max(6, Math.min(8.5, heightPt * 0.072));
    if (label.subtitle) {
      doc
        .font("Helvetica")
        .fontSize(metaSize)
        .text(label.subtitle, pad, y, {
          width: innerW,
          ellipsis: true,
          lineBreak: false,
        });
      y += metaSize + 3;
    }

    // Manipulated / Batch / Expiry row
    const details: string[] = [];
    if (label.manipulatedAt) details.push(`MANIP: ${label.manipulatedAt}`);
    if (label.batch) details.push(`LOTE: ${label.batch}`);
    if (label.expiry) details.push(`VAL: ${label.expiry}`);
    if (details.length > 0) {
      doc
        .font("Helvetica-Bold")
        .fontSize(metaSize)
        .text(details.join("  |  "), pad, y, {
          width: innerW,
          ellipsis: true,
          lineBreak: false,
        });
      y += metaSize + 4;
    }

    // Deterministic synthetic barcode strip at bottom
    const footerHeight = Math.max(12, heightPt * 0.16);
    const barcodeTop = Math.max(y + 2, heightPt - pad - footerHeight - 10);
    const barcodeHeight = Math.max(10, heightPt - pad - barcodeTop - 10);
    const codeText = label.sku || options.jobRef.slice(0, 8).toUpperCase();

    if (barcodeHeight >= 8) {
      const digest = sha256Hex(codeText);
      const barAreaW = innerW * 0.88;
      const startX = pad + (innerW - barAreaW) / 2;
      const units = 64;
      const unitW = barAreaW / units;

      doc.fillColor("#000000");
      for (let i = 0; i < units; i++) {
        // Start/stop guard bars
        if (i === 0 || i === 2 || i === units - 1 || i === units - 3) {
          doc.rect(startX + i * unitW, barcodeTop, unitW * 0.85, barcodeHeight).fill();
          continue;
        }
        const nibble = parseInt(digest[i % digest.length]!, 16);
        if ((nibble + i) % 2 === 0) {
          const wide = nibble > 9 ? 1.15 : 0.72;
          doc
            .rect(startX + i * unitW, barcodeTop, unitW * wide, barcodeHeight)
            .fill();
        }
      }
    }

    // Bottom code + short job ref
    const footerSize = Math.max(5.5, Math.min(7.5, heightPt * 0.062));
    doc
      .font("Helvetica-Bold")
      .fontSize(footerSize)
      .text(`${codeText}  ·  #${options.jobRef.slice(0, 8)}`, pad, heightPt - pad - footerSize, {
        width: innerW,
        align: "center",
        lineBreak: false,
      });

    doc.end();
  });
}
