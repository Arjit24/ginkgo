// text.count — words, characters, sentences, paragraphs, reading time.
import { toText } from "../shared.js";

export const manifest = {
  id: "text.count",
  title: "Word counter",
  description: "Count words, characters, sentences and reading time.",
  category: "text",
  tags: ["words", "characters", "count", "length", "reading time"],
  input: { type: "text" },
  output: { type: "json" },
  params: { type: "object", properties: {} },
  limits: { desktopMB: 50, mobileMB: 10 },
  runtimes: ["browser", "node"],
  examples: ["text count essay.txt"],
};

const READ_WPM = 238; // average silent reading speed
const SPEAK_WPM = 150;

const segmenter = (granularity) =>
  typeof Intl !== "undefined" && Intl.Segmenter ? new Intl.Segmenter(undefined, { granularity }) : null;
const graphemes = segmenter("grapheme");
const wordSeg = segmenter("word");

function countGraphemes(s) {
  if (!graphemes) return [...s].length;
  let n = 0;
  for (const _ of graphemes.segment(s)) n++;
  return n;
}

function countWords(s) {
  if (wordSeg) {
    // Count like most editors do: "stop-me" is one word, so a word joined to the
    // previous one by a single hyphen (no spaces) doesn't start a new word.
    let n = 0;
    let prev = null; // previous segment
    let joined = false; // previous segment was a hyphen right after a word
    for (const seg of wordSeg.segment(s)) {
      if (seg.isWordLike) {
        if (!joined) n++;
        joined = false;
      } else {
        joined = /^[-‐‑]$/.test(seg.segment) && !!prev?.isWordLike;
      }
      prev = seg;
    }
    return n;
  }
  return (s.match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu) ?? []).length;
}

export function run(input) {
  const text = toText(input);
  const trimmed = text.trim();
  const words = countWords(text);
  return {
    characters: countGraphemes(text),
    charactersNoSpaces: countGraphemes(text.replace(/\s+/g, "")),
    words,
    sentences: trimmed ? (trimmed.match(/[^.!?…。！？]+(?:[.!?…。！？]+|$)/g) ?? []).filter((s) => /[\p{L}\p{N}]/u.test(s)).length : 0,
    paragraphs: trimmed ? trimmed.split(/\n\s*\n/).filter((p) => p.trim()).length : 0,
    lines: text ? text.split(/\r\n|\r|\n/).length : 0,
    readingSeconds: Math.round((words / READ_WPM) * 60),
    speakingSeconds: Math.round((words / SPEAK_WPM) * 60),
  };
}
