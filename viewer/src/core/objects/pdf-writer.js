// A minimal PDF 1.4 writer: text pages in the base-14 Helvetica and Helvetica-Bold (WinAnsiEncoding), word-wrapped
// headings, paragraphs and tables, a header and a footer on every page, page breaks and a correct xref table.
// Content streams are uncompressed. The viewer's own code: no third-party PDF library.
//
//   writePdf({pages: "a4" | "letter", title, blocks, header, footer, creationDate}) -> Uint8Array
//
// blocks        ({h: string} | {p: string} | {table: string[][]})[]: a heading, a paragraph (a "\n" breaks the line), a
//               table whose first row is its header (repeated after a page break)
// header        string[]: lines at the top of every page (the first bold), under them a rule
// footer        (i, n) => string: the line at the bottom of page i of n (1-based)
// title         the document's title: the Info dictionary's /Title (UTF-16) and a bold line on the first page
// creationDate  a Date: /CreationDate (UTC). The output is the same bytes for the same input; /ID is four 32-bit FNV-1a
//               hashes of it (different bases), a file identifier, not a 128-bit-strong hash.
// Text: characters outside WinAnsiEncoding become "?"; a tab is a space, other controls are dropped.

// Widths (1/1000 em) of WinAnsi codes 32..255; 0: no glyph. The numbers are the glyph widths (WX) of Adobe's Core14 AFM
// files Helvetica.afm and Helvetica-Bold.afm: font metrics (facts about the fonts), not code.
const HELVETICA = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584, 0,
  556, 0, 222, 556, 333, 1000, 556, 556, 333, 1000, 667, 333, 1000, 0, 611, 0, 0, 222, 222, 333, 333, 350, 556, 1000, 333, 1000, 500, 333, 944, 0, 500, 667,
  278, 333, 556, 556, 556, 556, 260, 556, 333, 737, 370, 556, 584, 333, 737, 333, 400, 584, 333, 333, 333, 556, 537, 278, 333, 333, 365, 556, 834, 834, 834, 611,
  667, 667, 667, 667, 667, 667, 1000, 722, 667, 667, 667, 667, 278, 278, 278, 278, 722, 722, 778, 778, 778, 778, 778, 584, 778, 722, 722, 722, 722, 667, 667, 611,
  556, 556, 556, 556, 556, 556, 889, 500, 556, 556, 556, 556, 278, 278, 278, 278, 556, 556, 556, 556, 556, 556, 556, 584, 611, 556, 556, 556, 556, 500, 556, 500,
];
const HELVETICA_BOLD = [
  278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611,
  975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556,
  333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584, 0,
  556, 0, 278, 556, 500, 1000, 556, 556, 333, 1000, 667, 333, 1000, 0, 611, 0, 0, 278, 278, 500, 500, 350, 556, 1000, 333, 1000, 556, 333, 944, 0, 500, 667,
  278, 333, 556, 556, 556, 556, 280, 556, 333, 737, 370, 556, 584, 333, 737, 333, 400, 584, 333, 333, 333, 611, 556, 278, 333, 333, 365, 556, 834, 834, 834, 611,
  722, 722, 722, 722, 722, 722, 1000, 722, 667, 667, 667, 667, 278, 278, 278, 278, 722, 722, 778, 778, 778, 778, 778, 584, 778, 722, 722, 722, 722, 667, 667, 611,
  556, 556, 556, 556, 556, 556, 889, 556, 556, 556, 556, 556, 278, 278, 278, 278, 611, 611, 611, 611, 611, 611, 611, 584, 611, 611, 611, 611, 611, 556, 611, 556,
];

// WinAnsi 0x80..0x9F: the Unicode characters it puts there (Windows-1252).
const WIN_HIGH = {
  0x20ac: 0x80, 0x201a: 0x82, 0x0192: 0x83, 0x201e: 0x84, 0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87, 0x02c6: 0x88, 0x2030: 0x89,
  0x0160: 0x8a, 0x2039: 0x8b, 0x0152: 0x8c, 0x017d: 0x8e, 0x2018: 0x91, 0x2019: 0x92, 0x201c: 0x93, 0x201d: 0x94, 0x2022: 0x95,
  0x2013: 0x96, 0x2014: 0x97, 0x02dc: 0x98, 0x2122: 0x99, 0x0161: 0x9a, 0x203a: 0x9b, 0x0153: 0x9c, 0x017e: 0x9e, 0x0178: 0x9f,
};
const QUESTION = 0x3f;

/** The WinAnsi codes of a text (one per character, by code point): "?" for a character WinAnsi doesn't have. */
export function winAnsi(text) {
  const out = [];
  for (const ch of String(text === undefined || text === null ? "" : text)) {
    const u = ch.codePointAt(0);
    if (u === 9) out.push(32);
    else if (u < 32 || u === 127 || (u >= 0x80 && u < 0xa0)) continue; // controls (C0, DEL, C1)
    else if (u < 127 || (u >= 0xa0 && u <= 0xff)) out.push(u);
    else out.push(WIN_HIGH[u] || QUESTION);
  }
  return out;
}

export const glyphWidth = (code, bold) => (bold ? HELVETICA_BOLD : HELVETICA)[code - 32] || 0;
const widthOf = (codes, bold, size) => (codes.reduce((s, c) => s + glyphWidth(c, bold), 0) * size) / 1000;

// A PDF literal string of WinAnsi codes: ( ) \ escaped, bytes above 126 as octal, so the file stays ASCII.
const literal = (codes) => `(${codes.map((c) => (c === 0x28 || c === 0x29 || c === 0x5c ? `\\${String.fromCharCode(c)}` : c > 126 ? `\\${c.toString(8).padStart(3, "0")}` : String.fromCharCode(c))).join("")})`;

// A text string in UTF-16BE (with its BOM), as hex: /Title keeps every character.
const utf16Hex = (text) => {
  let hex = "FEFF";
  for (let i = 0; i < text.length; i += 1) hex += text.charCodeAt(i).toString(16).toUpperCase().padStart(4, "0");
  return `<${hex}>`;
};

/** Word wrap of `codes` to `width` points: lines of codes. A word wider than the line is broken by character. */
function wrap(codes, bold, size, width) {
  const lines = [];
  let line = [];
  const words = [];
  let word = [];
  for (const c of codes) {
    if (c === 32) {
      words.push(word);
      word = [];
    } else word.push(c);
  }
  words.push(word);
  for (let w of words) {
    const candidate = line.length ? [...line, 32, ...w] : w;
    if (widthOf(candidate, bold, size) <= width) {
      line = candidate;
      continue;
    }
    if (line.length) lines.push(line);
    line = [];
    while (widthOf(w, bold, size) > width && w.length > 1) {
      let n = 1;
      while (n < w.length && widthOf(w.slice(0, n + 1), bold, size) <= width) n += 1;
      lines.push(w.slice(0, n));
      w = w.slice(n);
    }
    line = w;
  }
  lines.push(line);
  return lines;
}

const SIZES = { a4: [595.28, 841.89], letter: [612, 792] };
const MARGIN = 50;
const STYLE = {
  title: { size: 15, lead: 20, bold: true },
  h: { size: 11.5, lead: 15, bold: true },
  p: { size: 10, lead: 13, bold: false },
  cell: { size: 9, lead: 11.5, bold: false },
  header: { size: 8.5, lead: 11 },
  footer: { size: 8, lead: 10 },
};
const num = (v) => {
  const r = Math.round(v * 100) / 100;
  return Object.is(r, -0) ? "0" : String(r);
};

// FNV-1a (32-bit) of an ASCII string, from a given basis. The /ID is four of them (different bases): a file identifier,
// not a 128-bit-strong hash.
function fnv1a(text, basis) {
  let h = basis >>> 0;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i) & 0xff;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).toUpperCase().padStart(8, "0");
}

const pdfDate = (d) => {
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return `D:${p(d.getUTCFullYear(), 4)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
};

/**
 * @param {object} args see the header
 * @returns {Uint8Array}
 */
export function writePdf({ pages = "a4", title = "", blocks = [], header = [], footer, creationDate } = {}) {
  const [W, H] = SIZES[pages] || SIZES.a4;
  const left = MARGIN;
  const width = W - 2 * MARGIN;
  const footerY = MARGIN - 18;
  const bottom = MARGIN + 6;
  const headerLines = (Array.isArray(header) ? header : []).map(String);
  const topOfBody = H - MARGIN - headerLines.length * STYLE.header.lead - 12;

  // ---- layout: every page a list of drawing operations; the footer is added once the page count is known ----
  const out = [];
  let ops = null;
  let y = 0;
  const text = (codes, x, atY, bold, size) => {
    if (codes.length) ops.push(`BT /${bold ? "F2" : "F1"} ${num(size)} Tf ${num(x)} ${num(atY)} Td ${literal(codes)} Tj ET`);
  };
  const rule = (atY) => ops.push(`0.6 w ${num(left)} ${num(atY)} m ${num(left + width)} ${num(atY)} l S`);
  const newPage = () => {
    ops = [];
    out.push(ops);
    let hy = H - MARGIN - STYLE.header.size;
    headerLines.forEach((line, i) => {
      for (const l of wrap(winAnsi(line), i === 0, STYLE.header.size, width).slice(0, 1)) text(l, left, hy, i === 0, STYLE.header.size);
      hy -= STYLE.header.lead;
    });
    if (headerLines.length) rule(hy + STYLE.header.lead - 5);
    y = topOfBody;
  };
  const room = (h) => {
    if (y - h < bottom) newPage();
  };
  const lines = (str, style, gapBefore = 0) => {
    const parts = String(str === undefined || str === null ? "" : str).replace(/\r\n?/g, "\n").split("\n");
    let first = true;
    for (const part of parts) {
      for (const l of wrap(winAnsi(part), style.bold, style.size, width)) {
        room(style.lead + (first ? gapBefore : 0));
        if (first && y !== topOfBody) y -= gapBefore;
        first = false;
        y -= style.lead;
        text(l, left, y + (style.lead - style.size), style.bold, style.size);
      }
    }
  };
  const table = (rows) => {
    const body = rows.filter(Array.isArray).map((r) => r.map((c) => winAnsi(c === undefined || c === null ? "" : c)));
    if (!body.length) return;
    const cols = Math.max(...body.map((r) => r.length));
    if (!cols) return;
    const pad = 4;
    // Column widths: in proportion to each column's widest cell (header bold), each at least a fair minimum.
    const natural = [];
    for (let c = 0; c < cols; c += 1) natural.push(Math.max(30, ...body.map((r, i) => widthOf(r[c] || [], i === 0, STYLE.cell.size) + 2 * pad)));
    const total = natural.reduce((a, b) => a + b, 0);
    const colW = total <= width ? natural.map((n) => (n * width) / total) : natural.map((n) => Math.max(width / cols / 2, (n * width) / total));
    const scale = width / colW.reduce((a, b) => a + b, 0);
    for (let c = 0; c < cols; c += 1) colW[c] *= scale;
    const drawRow = (r, bold) => {
      const cells = colW.map((cw, c) => wrap(r[c] || [], bold, STYLE.cell.size, cw - 2 * pad));
      const h = Math.max(...cells.map((ls) => ls.length)) * STYLE.cell.lead + 3;
      return { cells, h, bold };
    };
    const head = drawRow(body[0], true);
    const put = (row) => {
      let x = left;
      row.cells.forEach((ls, c) => {
        ls.forEach((l, i) => text(l, x + pad, y - (i + 1) * STYLE.cell.lead + (STYLE.cell.lead - STYLE.cell.size), row.bold, STYLE.cell.size));
        x += colW[c];
      });
      y -= row.h;
      if (row.bold) rule(y + 1.5);
    };
    room(head.h + STYLE.cell.lead + 4);
    y -= 4;
    put(head);
    const fits = (h) => y - h >= bottom;
    const rowOf = (cells) => ({ cells, h: Math.max(...cells.map((ls) => ls.length)) * STYLE.cell.lead + 3, bold: false });
    for (const r of body.slice(1)) {
      let row = drawRow(r, false);
      // A row that fits on a fresh page moves there whole; a taller one starts here (when a line fits) and continues on
      // the next pages, as many lines on each as fit.
      const fresh = topOfBody - head.h - bottom;
      if (!fits(row.h) && (row.h <= fresh || !fits(STYLE.cell.lead + 3))) {
        newPage();
        put(head);
      }
      // Where a row carries on, its first cell says so: "(continued)", wrapped to the column.
      const cue = wrap(winAnsi("(continued)"), false, STYLE.cell.size, colW[0] - 2 * pad);
      while (!fits(row.h)) {
        const n = Math.max(1, Math.floor((y - bottom - 3) / STYLE.cell.lead));
        put(rowOf(row.cells.map((ls) => ls.slice(0, n))));
        row = rowOf(row.cells.map((ls, c) => (c === 0 ? [...cue, ...ls.slice(n)] : ls.slice(n))));
        newPage();
        put(head);
      }
      put(row);
    }
  };

  newPage();
  if (String(title || "").trim()) lines(title, STYLE.title, 0);
  for (const b of Array.isArray(blocks) ? blocks : []) {
    if (!b || typeof b !== "object") continue;
    if (typeof b.h === "string") lines(b.h, STYLE.h, 12);
    else if (typeof b.p === "string") lines(b.p, STYLE.p, 5);
    else if (Array.isArray(b.table)) table(b.table);
  }
  const n = out.length;
  out.forEach((pageOps, i) => {
    ops = pageOps;
    const f = typeof footer === "function" ? String(footer(i + 1, n)) : "";
    if (!f) return;
    ops.push(`0.6 w ${num(left)} ${num(footerY + STYLE.footer.size + 4)} m ${num(left + width)} ${num(footerY + STYLE.footer.size + 4)} l S`);
    const codes = wrap(winAnsi(f), false, STYLE.footer.size, width)[0];
    text(codes, left + (width - widthOf(codes, false, STYLE.footer.size)) / 2, footerY, false, STYLE.footer.size);
  });

  // ---- objects: 1 catalog, 2 pages, 3/4 fonts, 5 info, then a page and its content per page ----
  const objs = [];
  const kids = out.map((_, i) => `${6 + 2 * i} 0 R`).join(" ");
  objs.push("<< /Type /Catalog /Pages 2 0 R >>");
  objs.push(`<< /Type /Pages /Kids [${kids}] /Count ${n} /MediaBox [0 0 ${num(W)} ${num(H)}] >>`);
  objs.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  objs.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");
  const when = creationDate instanceof Date && !Number.isNaN(creationDate.getTime()) ? creationDate : new Date(0);
  objs.push(`<< /Title ${utf16Hex(String(title || ""))} /Producer (dcmnorm Viewer) /CreationDate (${pdfDate(when)}) >>`);
  for (const pageOps of out) {
    const stream = `${pageOps.join("\n")}\n`;
    objs.push(`<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${objs.length + 2} 0 R >>`);
    objs.push(`<< /Length ${stream.length} >>\nstream\n${stream}endstream`);
  }

  let body = "%PDF-1.4\n%âãÏÓ\n";
  const offsets = [];
  objs.forEach((o, i) => {
    offsets.push(body.length);
    body += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const id = [0x811c9dc5, 0x050c5d1f, 0x1b873593, 0x6b43a9b5].map((basis) => fnv1a(body, basis)).join("");
  const xrefAt = body.length;
  let tail = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) tail += `${String(off).padStart(10, "0")} 00000 n \n`;
  tail += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R /Info 5 0 R /ID [<${id}> <${id}>] >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  const all = body + tail;
  const bytes = new Uint8Array(all.length);
  for (let i = 0; i < all.length; i += 1) bytes[i] = all.charCodeAt(i) & 0xff;
  return bytes;
}
