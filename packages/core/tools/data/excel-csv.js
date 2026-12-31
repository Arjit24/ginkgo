// data.excel-csv — one sheet of an Excel workbook as CSV. The reader: ./xlsx.js.
import { fail } from "../../errors.js";
import { toCsv, DELIMITERS } from "./csv.js";
import { openWorkbook, firstSheet } from "./xlsx.js";

export const manifest = {
  id: "data.excel-csv",
  title: "Excel to CSV",
  description: "Turn a sheet of an Excel workbook (.xlsx) into CSV. Formulas give their saved results; dates become 2024-01-31.",
  category: "data",
  tags: ["excel", "xlsx", "spreadsheet", "workbook", "sheet", "convert", "csv", "export"],
  input: { type: "xlsx" },
  output: { type: "csv" },
  params: {
    type: "object",
    properties: {
      sheet: { type: "string", default: "", description: "Sheet (name or number)", placeholder: "the first one" },
      output: { type: "string", enum: Object.keys(DELIMITERS), default: "comma", description: "Separator" },
    },
  },
  limits: { desktopMB: 100, mobileMB: 20 },
  runtimes: ["browser", "node"],
  examples: ["data excel-csv budget.xlsx", 'data excel-csv budget.xlsx --sheet "Q2"', 'data excel-csv budget.xlsx --sheet 2 | data csv-stats'],
};

export async function run(input, { sheet = "", output = "comma" } = {}) {
  const book = await openWorkbook(Array.isArray(input) ? input[0] : input);
  const want = sheet.trim().toLowerCase();
  let index;
  if (!want) index = (await firstSheet(book)).index;
  else {
    index = book.sheets.findIndex((s) => s.name.trim().toLowerCase() === want);
    if (index < 0 && /^\d+$/.test(want)) index = book.sheets[+want - 1] ? +want - 1 : -1;
    if (index < 0) throw fail("BAD_PARAM", `There's no sheet "${sheet}".`, `Sheets: ${book.sheets.map((s) => s.name).join(", ")}.`);
  }
  const [head = [], ...rows] = await book.rows(index);
  return toCsv(head, rows, DELIMITERS[output]);
}
