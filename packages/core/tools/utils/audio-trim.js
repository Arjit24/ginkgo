// utils.audio-trim — cut a piece out of a recording, with fades, and save it as WAV.
// WAV is read here in pure JS (so the CLI handles it); MP3, M4A, OGG and FLAC are
// decoded by the browser (ctx.services.audio). The result is always 16-bit WAV:
// there's no MP3 encoder without a library.
import { fail } from "../../errors.js";
import { toBytes } from "../shared.js";
import { isWav, decodeWav, encodeWav } from "./wav.js";

export const manifest = {
  id: "utils.audio-trim",
  title: "Trim audio",
  description: "Cut a recording to the part you want, add fades, and save it as WAV. Shows the waveform.",
  category: "utils",
  tags: ["audio", "trim", "cut", "mp3", "wav", "sound", "fade", "clip", "ringtone", "podcast", "voice", "music", "waveform"],
  input: { type: "audio" },
  output: { type: "audio" },
  params: {
    type: "object",
    properties: {
      start: { type: "string", default: "0", description: 'Start, in seconds or m:ss (e.g. "1:05.5")' },
      end: { type: "string", default: "", description: 'End; empty for the end of the file, or negative to count back from it (e.g. "-2")' },
      fadeIn: { type: "number", minimum: 0, maximum: 60, default: 0, description: "Fade in, seconds" },
      fadeOut: { type: "number", minimum: 0, maximum: 60, default: 0, description: "Fade out, seconds" },
      normalize: { type: "boolean", default: false, description: "Make it as loud as possible without clipping (peak at -1 dB)" },
      mono: { type: "boolean", default: false, description: "Mix down to one channel (half the size)" },
    },
  },
  limits: { desktopMB: 300, mobileMB: 80 },
  runtimes: ["browser", "node"],
  examples: ['utils audio-trim talk.wav --start 0:12 --end 1:30 --fadeOut 2', "utils audio-trim song.mp3 --end -5 --normalize"],
};

/** "1:05.5" / "65.5" / "" → seconds (null for empty). Negative counts back from `duration`. */
export function parseTime(s, duration, what) {
  const t = String(s ?? "").trim();
  if (!t) return null;
  const m = /^(-)?(?:(\d+):)?(?:(\d+):)?(\d+(?:[.,]\d+)?)$/.exec(t);
  if (!m) throw fail("BAD_PARAM", `${what} "${t}" isn't a time.`, 'Write seconds ("75.5") or minutes:seconds ("1:15.5").');
  const parts = [m[2], m[3]].filter((x) => x !== undefined).map(Number);
  const secs = Number(m[4].replace(",", "."));
  const total = parts.length === 2 ? parts[0] * 3600 + parts[1] * 60 + secs : parts.length === 1 ? parts[0] * 60 + secs : secs;
  return m[1] ? duration - total : total;
}

/** Decoded audio: WAV here, anything else by the browser. */
export async function decodeAudio(bytes, ctx) {
  if (isWav(bytes)) return decodeWav(bytes);
  const audio = ctx?.services?.audio;
  if (!audio) throw fail("UNSUPPORTED", "Only WAV files can be read here.", "Open the app in a browser for MP3, M4A, OGG and FLAC, or convert to WAV first.");
  return audio.decode(bytes);
}

const fmt = (s) => `${Math.floor(s / 60)}:${(s % 60).toFixed(2).padStart(5, "0")}`;

export async function run(input, p, ctx) {
  const audio = await decodeAudio(toBytes(input), ctx);
  const { sampleRate } = audio;
  const frames = audio.channels[0]?.length ?? 0;
  const duration = frames / sampleRate;
  if (!frames) throw fail("BAD_INPUT", "This file has no sound in it.");
  const start = parseTime(p.start, duration, "The start") ?? 0;
  const end = parseTime(p.end, duration, "The end") ?? duration;
  if (start < 0 || start >= duration) throw fail("BAD_PARAM", `The start (${fmt(Math.max(0, start))}) is outside the recording, which is ${fmt(duration)} long.`);
  if (end <= start) throw fail("BAD_PARAM", `The end (${fmt(Math.max(0, end))}) must come after the start (${fmt(start)}).`);
  const a = Math.round(start * sampleRate);
  const b = Math.min(frames, Math.round(end * sampleRate));
  let channels = audio.channels.map((c) => c.slice(a, b));
  if (p.mono && channels.length > 1) {
    const mix = new Float32Array(b - a);
    for (const c of channels) for (let i = 0; i < mix.length; i++) mix[i] += c[i] / channels.length;
    channels = [mix];
  }
  const n = b - a;
  const fin = Math.min(n, Math.round(p.fadeIn * sampleRate));
  const fout = Math.min(n, Math.round(p.fadeOut * sampleRate));
  for (const c of channels) {
    for (let i = 0; i < fin; i++) c[i] *= i / fin;
    for (let i = 0; i < fout; i++) c[n - 1 - i] *= i / fout;
  }
  if (p.normalize) {
    let peak = 0;
    for (const c of channels) for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(c[i]));
    if (peak > 0) {
      const gain = 10 ** (-1 / 20) / peak; // -1 dBFS
      for (const c of channels) for (let i = 0; i < n; i++) c[i] *= gain;
    }
  }
  return encodeWav({ sampleRate, channels });
}
