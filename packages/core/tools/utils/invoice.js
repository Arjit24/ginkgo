// utils.invoice — invoice details (JSON) → a clean PDF invoice.
// Money is counted in whole minor units (cents), so totals never drift; tax is
// worked out per line, then added up per rate. Long descriptions wrap, and long
// invoices continue on more pages with the table header repeated.
import { fail } from "../../errors.js";
import { toText } from "../shared.js";
import { pdfLib, writeStandardWidths } from "../pdf/lib.js";
import { parseHex } from "../images/codec.js";

export const manifest = {
  id: "utils.invoice",
  title: "Invoice generator",
  description: "Fill in an invoice (who, what, how much) and get a tidy PDF, with totals and tax worked out.",
  category: "utils",
  tags: ["invoice", "bill", "receipt", "quote", "estimate", "freelance", "business", "pdf", "tax", "vat"],
  input: { type: "json" },
  output: { type: "pdf" },
  params: {
    type: "object",
    properties: {
      paper: { type: "string", enum: ["a4", "letter"], default: "a4", description: "Paper size" },
      locale: { type: "string", default: "en-GB", description: 'How numbers and dates are written, e.g. "en-GB", "en-US", "de-DE", "pt-PT"' },
      title: { type: "string", default: "Invoice", description: 'The heading, e.g. "Invoice", "Quote", "Receipt"' },
      accent: { type: "string", default: "#111111", description: "Colour of the heading and rules" },
    },
  },
  limits: { desktopMB: 2, mobileMB: 2 },
  runtimes: ["browser", "node"],
  examples: ["utils invoice invoice.json -o invoice-1042.pdf", "utils invoice data.json --locale en-US --paper letter"],
};

/** The JSON this tool reads, with every field described (shown in the app and in `kit help`). */
export const TEMPLATE = {
  number: "1042",
  date: "2026-12-13",
  due: "2027-01-12",
  currency: "EUR",
  from: { name: "Ana Silva Design", address: "Rua das Flores 12\n1200-195 Lisboa\nPortugal", email: "ana@example.com", taxId: "PT 123 456 789" },
  to: { name: "Example Bakery Ltd", address: "8 Mill Lane\nLondon N1 7AB\nUnited Kingdom", email: "accounts@example.org", taxId: "" },
  items: [
    { description: "Logo design: three concepts, two rounds of changes", quantity: 1, price: 600 },
    { description: "Menu layout, A4 double-sided", quantity: 2, price: 150 },
    { description: "Printing (done by a partner)", quantity: 100, price: 0.85, tax: 0 },
  ],
  taxRate: 23,
  discount: 0,
  notes: "Thank you for your business.",
  payment: "Bank transfer to IBAN PT50 0000 0000 0000 0000 0000 0 within 30 days.",
};

const num = (v, what) => {
  const n = typeof v === "string" ? Number(v.replace(",", ".")) : v;
  if (typeof n !== "number" || !Number.isFinite(n)) throw fail("BAD_INPUT", `${what} isn't a number.`);
  return n;
};

/** Check and total the invoice. Amounts in minor units (cents). */
export function totals(inv, digits = 2) {
  const unit = 10 ** digits;
  if (!inv || typeof inv !== "object" || Array.isArray(inv)) throw fail("BAD_INPUT", "The invoice must be a JSON object.", 'For example: { "number": "1042", "from": { "name": "…" }, "to": { "name": "…" }, "currency": "EUR", "items": [{ "description": "…", "quantity": 1, "price": 100 }] }. The app\'s Invoice generator saves a full one ("Save details").');
  if (!Array.isArray(inv.items) || !inv.items.length) throw fail("BAD_INPUT", "The invoice has no items.", 'Add at least one item: { "description": "…", "quantity": 1, "price": 100 }.');
  const baseRate = inv.taxRate === undefined || inv.taxRate === "" ? 0 : num(inv.taxRate, "The tax rate");
  const lines = inv.items.map((it, i) => {
    const what = `Item ${i + 1}`;
    if (!it || typeof it !== "object") throw fail("BAD_INPUT", `${what} isn't an object.`);
    const quantity = it.quantity === undefined || it.quantity === "" ? 1 : num(it.quantity, `${what}: the quantity`);
    const price = num(it.price ?? 0, `${what}: the price`);
    const rate = it.tax === undefined || it.tax === "" ? baseRate : num(it.tax, `${what}: the tax rate`);
    if (rate < 0 || rate > 100) throw fail("BAD_INPUT", `${what}: a tax rate of ${rate}% isn't possible.`);
    const amount = Math.round(quantity * price * unit);
    return { description: String(it.description ?? ""), quantity, price, rate, amount };
  });
  const subtotal = lines.reduce((s, l) => s + l.amount, 0);
  const discount = Math.round(num(inv.discount || 0, "The discount") * unit);
  if (discount < 0 || discount > subtotal) throw fail("BAD_INPUT", "The discount must be between 0 and the subtotal.");
  // tax per rate, after spreading the discount over the lines in proportion
  const byRate = new Map();
  for (const l of lines) byRate.set(l.rate, (byRate.get(l.rate) ?? 0) + l.amount);
  const taxes = [...byRate].filter(([rate]) => rate > 0).map(([rate, base]) => {
    const net = subtotal ? base - Math.round((discount * base) / subtotal) : base;
    return { rate, base: net, tax: Math.round((net * rate) / 100) };
  });
  const tax = taxes.reduce((s, t) => s + t.tax, 0);
  return { lines, subtotal, discount, taxes, tax, total: subtotal - discount + tax, unit };
}

/** Lines of text no wider than `width`; long words are broken. */
function wrap(text, font, size, width) {
  const out = [];
  for (const para of String(text ?? "").split(/\r?\n/)) {
    let line = "";
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const tryLine = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(tryLine, size) <= width) {
        line = tryLine;
        continue;
      }
      if (line) out.push(line);
      let w = word;
      while (font.widthOfTextAtSize(w, size) > width && w.length > 1) {
        let cut = w.length - 1;
        while (cut > 1 && font.widthOfTextAtSize(w.slice(0, cut), size) > width) cut--;
        out.push(w.slice(0, cut));
        w = w.slice(cut);
      }
      line = w;
    }
    out.push(line);
  }
  return out;
}

/** Throw a clear error naming the first character the standard PDF font can't write. */
function checkText(font, text, where) {
  for (const ch of String(text ?? "")) {
    if (ch === "\n" || ch === "\r") continue;
    try {
      font.encodeText(ch);
    } catch {
      throw fail("BAD_INPUT", `${where} has a character the invoice font can't write: "${ch}".`, "The built-in font covers Western European letters, €, £ and common symbols. Replace that character.");
    }
  }
}

export async function run(input, p) {
  let inv = input;
  if (typeof input === "string" || input instanceof Uint8Array) {
    const text = toText(input);
    try {
      inv = JSON.parse(text);
    } catch (e) {
      throw fail("BAD_INPUT", "The invoice data isn't valid JSON.", e.message);
    }
  }
  const currency = String(inv?.currency || "EUR").toUpperCase();
  let money;
  try {
    money = new Intl.NumberFormat(p.locale, { style: "currency", currency });
  } catch {
    throw fail("BAD_INPUT", `"${currency}" isn't a currency code, or "${p.locale}" isn't a locale.`, 'Use codes like "EUR", "USD", "GBP" and locales like "en-GB".');
  }
  const digits = money.resolvedOptions().maximumFractionDigits;
  const t = totals(inv, digits);
  const fmt = (minor) => money.format(minor / t.unit).replace(/ | /g, " ");
  const qty = new Intl.NumberFormat(p.locale, { maximumFractionDigits: 3 });
  const pct = (r) => `${new Intl.NumberFormat(p.locale, { maximumFractionDigits: 2 }).format(r)}%`;
  const dateFmt = new Intl.DateTimeFormat(p.locale, { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });
  const day = (s, what) => {
    if (!s) return "";
    const d = new Date(`${s}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s)) || Number.isNaN(+d)) throw fail("BAD_INPUT", `${what} should be a date like 2026-12-13, not "${s}".`);
    return dateFmt.format(d);
  };

  const { PDFDocument, StandardFonts, rgb } = await pdfLib();
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  for (const [where, v] of [["The seller", JSON.stringify(inv.from ?? {})], ["The customer", JSON.stringify(inv.to ?? {})], ["The notes", inv.notes], ["The payment details", inv.payment], ["The invoice number", inv.number], ["The heading", p.title]]) {
    checkText(bold, v, where);
  }
  t.lines.forEach((l, i) => checkText(font, l.description, `Item ${i + 1}`));

  const [W, H] = p.paper === "letter" ? [612, 792] : [595.28, 841.89];
  const M = 50;
  const ink = rgb(0.07, 0.07, 0.07);
  const grey = rgb(0.42, 0.42, 0.42);
  const c = parseHex(p.accent);
  const accent = rgb(c[0] / 255, c[1] / 255, c[2] / 255);
  doc.setTitle(`${p.title} ${inv.number ?? ""}`.trim());
  if (inv.from?.name) doc.setAuthor(String(inv.from.name));
  doc.setCreator("Ginkgo");
  doc.setProducer("Ginkgo");

  let page;
  let y;
  // Viewers draw "€" from their own Helvetica, whose euro is wider than its
  // advance: it ran into the next digit (pdf.js and macOS alike). So "€" is drawn
  // on its own with a little extra room after it.
  const EURO_GAP = 0.14;
  const gaps = (str) => (str.replace(/€$/, "").split("€").length - 1); // none needed after a final "€"
  const widthOf = (str, f, size) => f.widthOfTextAtSize(str, size) + gaps(str) * EURO_GAP * size;
  const text = (s, x, yy, { f = font, size = 10, color = ink, right = false } = {}) => {
    const str = String(s ?? "");
    let at = right ? x - widthOf(str, f, size) : x;
    const parts = str.split(/(€)/).filter(Boolean);
    parts.forEach((part, i) => {
      page.drawText(part, { x: at, y: yy, size, font: f, color });
      at += f.widthOfTextAtSize(part, size) + (part === "€" && i < parts.length - 1 ? EURO_GAP * size : 0);
    });
  };
  const block = (label, party, x, top, width) => {
    text(label.toUpperCase(), x, top, { f: bold, size: 8, color: grey });
    let yy = top - 16;
    const lines = [party?.name && [party.name, bold], ...wrap(party?.address, font, 10, width).filter(Boolean).map((l) => [l, font]), party?.email && [party.email, font], party?.taxId && [`Tax ID: ${party.taxId}`, font]].filter(Boolean);
    for (const [l, f] of lines) {
      text(l, x, yy, { f });
      yy -= 14;
    }
    return yy;
  };

  // columns: description | quantity | price | tax | amount
  const showTax = t.lines.some((l) => l.rate !== t.lines[0].rate) || t.lines[0].rate > 0;
  const cols = showTax ? { desc: M, qty: W - M - 250, price: W - M - 160, tax: W - M - 95, amount: W - M } : { desc: M, qty: W - M - 200, price: W - M - 100, amount: W - M };
  const descWidth = cols.qty - 50 - M;
  const tableHead = () => {
    page.drawRectangle({ x: M, y: y + 4, width: W - 2 * M, height: 1, color: accent });
    y -= 12;
    text("DESCRIPTION", cols.desc, y, { f: bold, size: 8, color: grey });
    text("QTY", cols.qty, y, { f: bold, size: 8, color: grey, right: true });
    text("PRICE", cols.price, y, { f: bold, size: 8, color: grey, right: true });
    if (showTax) text("TAX", cols.tax, y, { f: bold, size: 8, color: grey, right: true });
    text("AMOUNT", cols.amount, y, { f: bold, size: 8, color: grey, right: true });
    y -= 10;
    page.drawRectangle({ x: M, y, width: W - 2 * M, height: 0.5, color: grey });
    y -= 16;
  };
  const newPage = (first) => {
    page = doc.addPage([W, H]);
    y = H - M;
    if (!first) {
      text(`${p.title} ${inv.number ?? ""} (continued)`, M, y, { f: bold, size: 10 });
      y -= 30;
      tableHead();
    }
  };

  newPage(true);
  page.drawRectangle({ x: M, y: y - 2, width: W - 2 * M, height: 3, color: accent });
  y -= 44;
  text(p.title, M, y, { f: bold, size: 30, color: accent });
  const meta = [["Number", inv.number], ["Date", day(inv.date, "The date")], ["Due", day(inv.due, "The due date")]].filter(([, v]) => v);
  meta.forEach(([k, v], i) => {
    text(k, W - M - 190, y + 16 - i * 15, { size: 9, color: grey });
    text(String(v), W - M, y + 16 - i * 15, { f: bold, size: 10, right: true });
  });
  y -= 50;
  const half = (W - 2 * M) / 2 - 10;
  y = Math.min(block("From", inv.from, M, y, half), block("Bill to", inv.to, M + half + 20, y, half)) - 20;
  tableHead();

  const sumsHeight = 30 + (t.discount ? 16 : 0) + t.taxes.length * 16 + 30;
  for (const l of t.lines) {
    const rows = wrap(l.description, font, 10, descWidth);
    const need = rows.length * 13 + 10;
    if (y - need < M + 40) newPage(false);
    text(qty.format(l.quantity), cols.qty, y, { right: true });
    text(fmt(Math.round(l.price * t.unit)), cols.price, y, { right: true });
    if (showTax) text(pct(l.rate), cols.tax, y, { right: true, color: grey });
    text(fmt(l.amount), cols.amount, y, { right: true });
    rows.forEach((r, k) => text(r, cols.desc, y - k * 13));
    y -= rows.length * 13 + 6;
    page.drawRectangle({ x: M, y: y + 2, width: W - 2 * M, height: 0.3, color: rgb(0.85, 0.85, 0.85) });
    y -= 10;
  }

  if (y - sumsHeight < M + 40) newPage(false);
  const label = W - M - 190;
  const row = (k, v, { strong = false } = {}) => {
    text(k, label, y, { f: strong ? bold : font, size: strong ? 12 : 10, color: strong ? ink : grey });
    text(v, W - M, y, { f: strong ? bold : font, size: strong ? 12 : 10, right: true });
    y -= strong ? 20 : 16;
  };
  y -= 4;
  row("Subtotal", fmt(t.subtotal));
  if (t.discount) row("Discount", `-${fmt(t.discount)}`);
  for (const tx of t.taxes) row(`Tax ${pct(tx.rate)} on ${fmt(tx.base)}`, fmt(tx.tax));
  page.drawRectangle({ x: label, y: y + 10, width: W - M - label, height: 1.2, color: accent });
  y -= 6;
  row("Total due", fmt(t.total), { strong: true });

  // notes and payment details, at the bottom of the last page (a new page if they don't fit)
  const foot = [["Payment", inv.payment], ["Notes", inv.notes]].filter(([, v]) => v);
  const footLines = foot.map(([k, v]) => [k, wrap(v, font, 9, W - 2 * M)]);
  const footHeight = footLines.reduce((s, [, ls]) => s + 16 + ls.length * 12 + 10, 0);
  if (footLines.length) {
    if (y - 20 - footHeight < M) newPage(false);
    let fy = Math.min(y - 20, M + footHeight);
    for (const [k, ls] of footLines) {
      text(k.toUpperCase(), M, fy, { f: bold, size: 8, color: grey });
      fy -= 14;
      for (const l of ls) {
        text(l, M, fy, { size: 9 });
        fy -= 12;
      }
      fy -= 10;
    }
  }
  const pages = doc.getPages();
  if (pages.length > 1) pages.forEach((pg, i) => pg.drawText(`Page ${i + 1} of ${pages.length}`, { x: W - M - font.widthOfTextAtSize(`Page ${i + 1} of ${pages.length}`, 8), y: 24, size: 8, font, color: grey }));
  await writeStandardWidths(doc, [font, bold]);
  return doc.save({ useObjectStreams: true });
}
