function escapePdfText(raw: string): string {
  return raw
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\x20-\x7E]/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/\(/g, "\\(")
    .replace(/\)/g, "\\)");
}

/**
 * Generates a lightweight zero-dependency 60x40mm PDF 1.4 test label
 * so users can verify their selected label printer with 1 click even offline.
 */
export function createTestLabelPdfBuffer(printerName: string): Buffer {
  // 60mm x 40mm in PostScript points (1mm = 72/25.4 pt)
  const w = 170.08;
  const h = 113.39;
  const safePrinter = escapePdfText(printerName).slice(0, 32);
  const stamp = escapePdfText(new Date().toLocaleString("pt-BR"));

  const stream = [
    "0.8 w",
    "0 0 0 RG",
    `6 6 ${(w - 12).toFixed(2)} ${(h - 12).toFixed(2)} re S`,
    "0 0 0 rg",
    "BT /F2 11 Tf 14 84 Td (ALO PRINTER) Tj ET",
    "BT /F1 8.5 Tf 14 68 Td (Etiqueta de Teste OK!) Tj ET",
    "0.5 w",
    `14 60 m ${(w - 14).toFixed(2)} 60 l S`,
    `BT /F1 7 Tf 14 44 Td (${safePrinter}) Tj ET`,
    "BT /F1 6.5 Tf 14 31 Td (Tamanho: 60 x 40 mm  |  Escala 100%) Tj ET",
    `BT /F1 6 Tf 14 18 Td (${stamp}) Tj ET`,
  ].join("\n");

  const objects: string[] = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w.toFixed(2)} ${h.toFixed(2)}] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>\nendobj\n`,
    "4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n",
    `6 0 obj\n<< /Length ${Buffer.byteLength(stream, "ascii")} >>\nstream\n${stream}\nendstream\nendobj\n`,
  ];

  let body = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(body, "ascii"));
    body += obj;
  }

  const xrefOffset = Buffer.byteLength(body, "ascii");
  body += `xref\n0 ${objects.length + 1}\n`;
  body += "0000000000 65535 f \n";
  for (let i = 1; i <= objects.length; i++) {
    body += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  return Buffer.from(body, "ascii");
}
