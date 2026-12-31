// JSON with its numbers kept as written. JSON.parse reads every number as a
// 64-bit float, so 12345678901234567890 comes back as 12345678901234567000 and
// 1.10 as 1.1. Tools that only re-lay a document out must not change its values.
//
//   const { value, plain, restore } = parseJson(text);   // throws like JSON.parse
//   restore(JSON.stringify(value, null, 2));             // numbers as in `text`
//
// How: a number that wouldn't come back the same is swapped for a marked
// string before parsing, and restore() puts its digits back in the output.

/** Valid JSON text with each number outside its strings passed through swap(). */
function mapNumbers(text, swap) {
  const next = /"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
  const out = [];
  let from = 0;
  for (let m; (m = next.exec(text)); ) {
    if (m[0] === '"') {
      next.lastIndex = endOfString(text, m.index);
      continue;
    }
    out.push(text.slice(from, m.index), swap(m[0]));
    from = next.lastIndex;
  }
  return out.join("") + text.slice(from);
}

/** Where the string that opens at `at` ends. A loop, as one pattern for a whole string runs out of stack on very long ones. */
function endOfString(text, at) {
  for (let end = text.indexOf('"', at + 1); end >= 0; end = text.indexOf('"', end + 1)) {
    let slashes = 0;
    while (text[end - 1 - slashes] === "\\") slashes++;
    if (slashes % 2 === 0) return end + 1;
  }
  return text.length;
}

// Only text with one of these can hold such a number, so most files skip the work.
const MAYBE = /\d{16}|\d\.\d|\d[eE][+\-\d]|-0/;

/** A private-use character that isn't in the text, plain or escaped. */
function unusedMark(text) {
  for (let c = 0xe000; c < 0xf8ff; c++) {
    const ch = String.fromCharCode(c);
    if (!text.includes(ch) && !new RegExp(`\\\\u${c.toString(16)}`, "i").test(text)) return ch;
  }
  return null;
}

/** JSON text → { value: with marked numbers, plain: as JSON.parse gives it, restore(output) }. */
export function parseJson(text) {
  const plain = JSON.parse(text);
  const same = { value: plain, plain, restore: (s) => s };
  if (!MAYBE.test(text)) return same;
  const mark = unusedMark(text);
  if (!mark) return same;
  let marked = 0;
  const swapped = mapNumbers(text, (t) => {
    if (String(Number(t)) === t) return t;
    marked++;
    return `"${mark}${t}${mark}"`;
  });
  if (!marked) return same;
  const back = new RegExp(`"?${mark}([^${mark}]*)${mark}"?`, "g");
  return { value: JSON.parse(swapped), plain, restore: (s) => s.replace(back, "$1") };
}

const NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/;

/**
 * A CSV cell's number, or null when it isn't one or has more digits than a
 * number can hold (a card or account number): those stay text, digits intact.
 */
export function cellNumber(cell) {
  if (!NUMBER.test(cell)) return null;
  const n = Number(cell);
  if (!Number.isFinite(n)) return null;
  const digits = cell.replace(/[eE].*$/, "").replace(/[-.]/g, "").replace(/^0+/, "").length;
  return digits <= 15 || String(n) === cell ? n : null;
}
