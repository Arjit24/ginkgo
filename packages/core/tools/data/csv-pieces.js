// data.csv-pieces — one big CSV into several smaller ones, by number of rows.
//
// It works on the file's bytes as they arrive and copies them as they are, so the
// file can be bigger than memory and no cell is ever rewritten. Every character that
// matters here (quote, separator, line break) is one byte in UTF-8 and is never part
// of a longer character, so nothing needs decoding.
//
// stream() reads the file twice: first to count the rows, so a broken file fails
// before anything is written and the pieces get the right number of digits, then to
// write. run() does the same in memory for a flow, and gives a zip.
import { fail } from "../../errors.js";
import { zip } from "../../zip.js";
import { toBytes, toText } from "../shared.js";
import { delimiterParam, detectDelimiter, DELIMITERS } from "./csv.js";

export const manifest = {
  id: "data.csv-pieces",
  title: "Cut a big CSV into pieces",
  description: "Cut one big CSV into smaller files, by number of rows. Every piece starts with the column names. It works on files too big to open.",
  category: "data",
  tags: ["csv", "split", "rows", "big", "large", "huge", "chunk", "pieces", "parts", "smaller", "excel limit", "million"],
  input: { type: "csv" },
  output: { type: "zip", note: "Used on its own by kit or an agent, it writes the pieces to a folder and never reads the whole file into memory. In a longer flow the pieces come as one zip." },
  params: {
    type: "object",
    properties: {
      rows: { type: "integer", minimum: 1, maximum: 1_000_000_000, default: 1_000_000, description: "Rows in each piece" },
      header: { type: "boolean", default: true, description: "First row has column names" },
      delimiter: delimiterParam,
    },
  },
  limits: {},
  runtimes: ["browser", "node"],
  examples: ["data csv-pieces transactions.csv", "data csv-pieces transactions.csv --rows 500000"],
};

/** The most pieces one file can make. */
export const MAX_PIECES = 9_999;
const COUNTING = 1 / 4; // the share of the progress bar for counting, the quicker half
const LOOK = 65_536; // bytes read before deciding on the separator
const HEAD_MAX = 4 * 1024 * 1024; // a longer first row means a quote that never closes

const [LF, CR, QUOTE] = [10, 13, 34];
// Where the reader is: at the start of a row or a cell, in a plain or quoted cell,
// just past a quote inside quotes (the end, or half of ""), or just past a \r.
const [ROW, CELL, PLAIN, QUOTED, QUOTE_SEEN, CR_SEEN] = [0, 1, 2, 3, 4, 5];

/**
 * Finds where to cut. feed(bytes) takes the next bytes, however they were divided, and
 * returns which go where: [{ piece, from, to }], piece -1 being what every piece starts
 * with. end() returns the rows in each piece, and whether there was a row of column
 * names. The rows are those of parseCsv
 * (csv-json.js); an empty line isn't a row, and stays where it is in the file.
 */
function cutter(delim, limit, header, skip) {
  let state = ROW;
  let headed = !header; // past the row of column names
  let line = 1;
  let quoteLine = 0;
  const pieces = []; // rows in each

  function endRow(c) {
    if (headed) pieces[pieces.length - 1]++;
    headed = true;
    line++;
    state = c === CR ? CR_SEEN : ROW;
  }

  return {
    feed(b) {
      const out = [];
      const n = b.length;
      let from = 0;
      let i = skip;
      skip = 0;
      while (i < n) {
        let c = b[i];
        if (state === PLAIN || state === CELL) {
          if (state === CELL && c === QUOTE) {
            state = QUOTED;
            quoteLine = line;
            i++;
            continue;
          }
          while (c !== delim && c !== LF && c !== CR && ++i < n) c = b[i];
          if (i === n) state = PLAIN;
          else if (c === delim) state = CELL;
          else endRow(c);
          i++;
        } else if (state === QUOTED) {
          while (c !== QUOTE && i < n) {
            if (c === LF) line++;
            c = b[++i];
          }
          if (i < n) state = QUOTE_SEEN;
          i++;
        } else if (state === QUOTE_SEEN) {
          state = c === QUOTE ? QUOTED : PLAIN;
          if (c === QUOTE) i++;
        } else if (state === CR_SEEN) {
          state = ROW;
          if (c === LF) i++;
        } else if (c === LF || c === CR) {
          line++;
          if (c === CR) state = CR_SEEN;
          i++;
        } else {
          // The first byte of a row: it opens a new piece if this one is full.
          if (headed && (!pieces.length || pieces.at(-1) === limit)) {
            if (i > from) out.push({ piece: pieces.length - 1, from, to: i });
            from = i;
            pieces.push(0);
          }
          state = CELL;
        }
      }
      if (n > from) out.push({ piece: pieces.length - 1, from, to: n });
      return out;
    },
    end() {
      if (state === QUOTED) {
        throw fail("BAD_INPUT", `A quoted cell that starts on line ${quoteLine.toLocaleString("en")} is never closed.`, 'Add the missing " or remove the stray one.', { line: quoteLine });
      }
      if (state === CELL || state === PLAIN || state === QUOTE_SEEN) endRow(LF); // no line break at the end
      return { pieces, headed };
    },
  };
}

/** A cutter for this file, from its first bytes. Files that aren't text are refused here. */
function cutterFor(head, { rows, header, delimiter }) {
  if ((head[0] === 0xff && head[1] === 0xfe) || (head[0] === 0xfe && head[1] === 0xff)) {
    throw fail("BAD_INPUT", "This file is saved as UTF-16, which can't be cut.", "In Excel, save it again as CSV UTF-8.");
  }
  const text = toText(head).replace(/^[\r\n]+/, "");
  const delim = delimiter === "auto" ? detectDelimiter(text) : DELIMITERS[delimiter];
  const bom = head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf;
  return cutter(delim.charCodeAt(0), rows, header, bom ? 3 : 0);
}

function join(chunks) {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) out.set(c, at), (at += c.length);
  return out;
}

/** The same chunks, the first long enough to see the separator in. */
async function* fromStart(chunks) {
  let first = [];
  let size = 0;
  for await (const c of chunks) {
    if (!first) {
      yield c;
      continue;
    }
    first.push(c);
    size += c.length;
    if (size < LOOK) continue;
    yield join(first);
    first = null;
  }
  if (first) yield join(first);
}

/**
 * Read the file once, giving each(piece, bytes) in order. Progress goes from `start` to
 * `end`, with note() next to it. Returns the rows in each piece.
 */
async function read(source, params, ctx, { start = 0, end = 1, note, each }) {
  let cut = null;
  let done = 0;
  let head = 0;
  let told = -1;
  for await (const bytes of fromStart(source.chunks())) {
    ctx?.checkCancelled();
    cut ??= cutterFor(bytes.subarray(0, LOOK), params);
    for (const { piece, from, to } of cut.feed(bytes)) {
      if (piece < 0 && (head += to - from) > HEAD_MAX) {
        cut.end(); // says which quote is never closed, if that's why
        throw fail("BAD_INPUT", "The first row is over 4 MB, so this doesn't look like a CSV.");
      }
      if (piece >= MAX_PIECES) throw fail("TOO_LARGE", `That makes more than ${MAX_PIECES.toLocaleString("en")} files.`, "Put more rows in each piece.");
      if (each) await each(piece, bytes.subarray(from, to));
    }
    done += bytes.length;
    const percent = source.size ? Math.min(100, Math.floor((done / source.size) * 100)) : 0;
    if (percent !== told || !source.size) ctx?.progress(start + ((told = percent) / 100) * (end - start), note());
  }
  const { pieces, headed } = cut.end();
  if (pieces.length) return pieces;
  throw headed ? fail("BAD_INPUT", "There are no rows under the column names, so there's nothing to cut.") : fail("BAD_INPUT", "There's no CSV here.", "Give a .csv or .tsv file.");
}

/** "exports/transactions.csv" → ["transactions", "csv"], for the pieces' names. */
export function pieceNames(name) {
  const file = String(name ?? "").split(/[\\/]/).pop();
  return [file.replace(/\.[^.]*$/, "") || "piece", /\.tsv$/i.test(file) ? "tsv" : "csv"];
}

/**
 * Cut `source` into files that `sink` keeps.
 *   source: { name, size (bytes, if known), chunks() → its bytes, once: true if it can only be read once }
 *   sink:   { file(name) → { write(bytes), close() }, undo() → remove what was written }
 * Returns { rows, files: [{ name, rows, bytes }] }. If anything goes wrong, nothing is left behind.
 */
export async function stream(source, sink, params, ctx) {
  const [stem, ext] = pieceNames(source.name);
  // How many there will be. A source that can only be read once isn't counted first.
  const total = source.once ? 0 : (await read(source, params, ctx, { end: COUNTING, note: () => "Counting the rows" })).length;
  const digits = Math.max(2, String(total || MAX_PIECES).length);
  const files = [];
  const top = []; // what every piece starts with
  let file = null;
  async function each(piece, bytes) {
    if (piece < 0) return void top.push(bytes.slice());
    if (piece === files.length) {
      await file?.close();
      const name = `${stem}-${String(piece + 1).padStart(digits, "0")}.${ext}`;
      file = await sink.file(name);
      files.push({ name, rows: 0, bytes: 0 });
      for (const b of top) await put(b);
    }
    await put(bytes);
  }
  async function put(bytes) {
    await file.write(bytes);
    files.at(-1).bytes += bytes.length;
  }
  try {
    const note = () => `Writing file ${files.length || 1}${total ? ` of ${total.toLocaleString("en")}` : ""}`;
    const pieces = await read(source, params, ctx, { start: total ? COUNTING : 0, note, each });
    await file.close();
    if (total && pieces.length !== total) throw fail("BAD_INPUT", "The file changed while it was being read.", "Try again once nothing is writing to it.");
    pieces.forEach((n, i) => (files[i].rows = n));
    return { rows: pieces.reduce((a, b) => a + b, 0), files };
  } catch (e) {
    await sink.undo();
    throw e;
  }
}

/** For a flow: the whole file at once, and the pieces in a zip. */
export async function run(input, params, ctx) {
  const bytes = toBytes(input);
  const files = [];
  const sink = {
    file(path) {
      const parts = [];
      return { write: (b) => void parts.push(b), close: () => void files.push({ path, data: join(parts) }) };
    },
    undo() {},
  };
  await stream({ name: ctx?.inputNames?.[0] ?? "piece.csv", size: bytes.length, chunks: () => [bytes] }, sink, params, ctx);
  return zip(files);
}
