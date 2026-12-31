// Every tool, in the order they appear within a category.
import * as jsonFormat from "./data/json-format.js";
import * as excelCsv from "./data/excel-csv.js";
import * as csvJson from "./data/csv-json.js";
import * as csvView from "./data/csv-view.js";
import * as csvStats from "./data/csv-stats.js";
import * as csvClean from "./data/csv-clean.js";
import * as csvSplit from "./data/csv-split.js";
import * as csvMerge from "./data/csv-merge.js";
import * as csvPieces from "./data/csv-pieces.js";
import * as yaml from "./data/yaml.js";
import * as sql from "./data/sql.js";
import * as chart from "./data/chart.js";
import * as plot from "./data/plot.js";
import * as sqlFormat from "./sql/format.js";
import * as sqlCase from "./sql/case.js";
import * as sqlDialect from "./sql/dialect.js";
import * as sqlLint from "./sql/lint.js";
import * as sqlTables from "./sql/tables.js";
import * as sqlFromCsv from "./sql/from-csv.js";
import * as sqlToCsv from "./sql/to-csv.js";
import * as sqlDbt from "./sql/dbt.js";
import * as sqlSchemaDiff from "./sql/schema-diff.js";
import * as encode from "./dev/encode.js";
import * as timestamp from "./dev/timestamp.js";
import * as jwt from "./dev/jwt.js";
import * as regex from "./dev/regex.js";
import * as count from "./text/count.js";
import * as transform from "./text/transform.js";
import * as diff from "./text/diff.js";
import * as markdown from "./text/markdown.js";
import * as color from "./design/color.js";
import * as contrast from "./design/contrast.js";
import * as gradient from "./design/gradient.js";
import * as shadow from "./design/shadow.js";
import * as utilsQr from "./utils/qr.js";
import * as utilsInvoice from "./utils/invoice.js";
import * as utilsAudioTrim from "./utils/audio-trim.js";
import * as utilsScreenRecord from "./utils/screen-record.js";
import * as pdfMerge from "./pdf/merge.js";
import * as pdfSplit from "./pdf/split.js";
import * as pdfPages from "./pdf/pages.js";
import * as pdfDelete from "./pdf/delete.js";
import * as pdfReorder from "./pdf/reorder.js";
import * as pdfRotate from "./pdf/rotate.js";
import * as pdfFromImages from "./pdf/from-images.js";
import * as pdfToImages from "./pdf/to-images.js";
import * as pdfCompress from "./pdf/compress.js";
import * as pdfInfo from "./pdf/info.js";
import * as pdfSign from "./pdf/sign.js";
import * as pdfRedact from "./pdf/redact.js";
import * as imgCompress from "./images/compress.js";
import * as imgConvert from "./images/convert.js";
import * as imgResize from "./images/resize.js";
import * as imgCrop from "./images/crop.js";
import * as imgRotate from "./images/rotate.js";
import * as imgExif from "./images/exif.js";
import * as imgStrip from "./images/strip.js";
import * as imgDiff from "./images/diff.js";
import * as hash from "./security/hash.js";
import * as generate from "./security/generate.js";
import * as redact from "./security/redact.js";

export const tools = [
  pdfMerge, pdfCompress, pdfSplit, pdfPages, pdfDelete, pdfReorder, pdfRotate, pdfFromImages, pdfToImages, pdfSign, pdfRedact, pdfInfo,
  imgCompress, imgConvert, imgResize, imgCrop, imgRotate, imgExif, imgStrip, imgDiff,
  excelCsv, jsonFormat, csvJson, csvView, csvStats, csvClean, csvSplit, csvMerge, csvPieces, sql, yaml, chart, plot,
  sqlFormat, sqlCase, sqlDialect, sqlLint, sqlTables, sqlFromCsv, sqlToCsv, sqlDbt, sqlSchemaDiff,
  encode, timestamp, jwt, regex,
  count, transform, diff, markdown,
  color, contrast, gradient, shadow,
  hash, generate, redact,
  utilsQr,
  utilsInvoice,
  utilsAudioTrim,
  utilsScreenRecord,
];
