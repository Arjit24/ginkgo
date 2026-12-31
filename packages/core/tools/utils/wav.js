// WAV in pure JS: read PCM (8/16/24/32-bit integer, 32/64-bit float, mono to
// many channels) and write 16-bit PCM. Audio is { sampleRate, channels: Float32Array[] }
// with samples from -1 to 1. Other formats are decoded by the browser (ctx.services.audio).
import { fail } from "../../errors.js";

const ascii = (b, at, n) => String.fromCharCode(...b.subarray(at, at + n));

export const isWav = (b) => b?.length >= 12 && ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WAVE";

export function decodeWav(bytes) {
  const b = bytes;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (!isWav(b)) throw fail("BAD_INPUT", "This isn't a WAV file.");
  let fmt = null;
  let data = null;
  for (let p = 12; p + 8 <= b.length; ) {
    const id = ascii(b, p, 4);
    let size = v.getUint32(p + 4, true);
    if (id === "data" && (size === 0 || size === 0xffffffff || p + 8 + size > b.length)) size = b.length - p - 8; // streamed or cut short
    if (id === "fmt ") {
      let format = v.getUint16(p + 8, true);
      const channels = v.getUint16(p + 10, true);
      const sampleRate = v.getUint32(p + 12, true);
      const bits = v.getUint16(p + 22, true);
      if (format === 0xfffe && size >= 40) format = v.getUint16(p + 32, true); // WAVE_FORMAT_EXTENSIBLE: the real format is in the sub-format GUID
      fmt = { format, channels, sampleRate, bits };
    } else if (id === "data") {
      data = { at: p + 8, size };
    }
    p += 8 + size + (size & 1);
  }
  if (!fmt || !data) throw fail("BAD_INPUT", "This WAV file is damaged: it has no audio format or no audio.");
  const { format, channels: nch, sampleRate, bits } = fmt;
  if (!nch || !sampleRate) throw fail("BAD_INPUT", "This WAV file is damaged.");
  const bytesPer = bits / 8;
  const float = format === 3;
  if (!((format === 1 && [8, 16, 24, 32].includes(bits)) || (float && [32, 64].includes(bits)))) {
    throw fail("UNSUPPORTED", `This WAV uses a format that isn't read here (format ${format}, ${bits}-bit).`, "Plain PCM and float WAV files work; convert this one first.");
  }
  const frames = Math.floor(data.size / (bytesPer * nch));
  const channels = Array.from({ length: nch }, () => new Float32Array(frames));
  let p = data.at;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < nch; c++, p += bytesPer) {
      let s;
      if (float) s = bits === 32 ? v.getFloat32(p, true) : v.getFloat64(p, true);
      else if (bits === 8) s = (b[p] - 128) / 128;
      else if (bits === 16) s = v.getInt16(p, true) / 32768;
      else if (bits === 24) s = (((b[p + 2] << 24) | (b[p + 1] << 16) | (b[p] << 8)) >> 8) / 8388608;
      else s = v.getInt32(p, true) / 2147483648;
      channels[c][i] = s;
    }
  }
  return { sampleRate, channels };
}

/** 16-bit PCM WAV. */
export function encodeWav({ sampleRate, channels }) {
  const nch = channels.length;
  const frames = channels[0]?.length ?? 0;
  const dataSize = frames * nch * 2;
  const out = new Uint8Array(44 + dataSize);
  const v = new DataView(out.buffer);
  const str = (at, s) => [...s].forEach((ch, i) => (out[at + i] = ch.charCodeAt(0)));
  str(0, "RIFF");
  v.setUint32(4, 36 + dataSize, true);
  str(8, "WAVE");
  str(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, nch, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * nch * 2, true);
  v.setUint16(32, nch * 2, true);
  v.setUint16(34, 16, true);
  str(36, "data");
  v.setUint32(40, dataSize, true);
  let p = 44;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < nch; c++, p += 2) {
      const s = Math.max(-1, Math.min(1, channels[c][i]));
      v.setInt16(p, Math.round(s < 0 ? s * 32768 : s * 32767), true);
    }
  }
  return out;
}

/** The sample rate written in an MP3 or FLAC header, so the browser's decoder can keep it (it resamples otherwise). */
export function guessSampleRate(b) {
  if (!b || b.length < 40) return null;
  if (ascii(b, 0, 4) === "fLaC") return (b[18] << 12) | (b[19] << 4) | (b[20] >> 4);
  if (ascii(b, 0, 4) === "OggS" && ascii(b, 28, 8) === "OpusHead") return 48000;
  if (ascii(b, 0, 4) === "OggS" && ascii(b, 29, 6) === "vorbis") return new DataView(b.buffer, b.byteOffset).getUint32(40, true);
  if (ascii(b, 4, 4) === "ftyp") {
    // MP4/M4A: the audio sample entry ("mp4a") holds the rate as 16.16 fixed point, 28 bytes in
    for (let i = 8; i + 34 < Math.min(b.length, 4 << 20); i++) {
      if (b[i] === 0x6d && b[i + 1] === 0x70 && b[i + 2] === 0x34 && b[i + 3] === 0x61) {
        const rate = (b[i + 28] << 8) | b[i + 29];
        if (rate >= 8000) return rate;
      }
    }
    return null;
  }
  // MP3: after an ID3 tag (if any), the first frame header. Only for files that start like MP3,
  // since the sync pattern turns up by chance inside other formats' data.
  let p = 0;
  if (ascii(b, 0, 3) === "ID3") p = 10 + ((b[6] << 21) | (b[7] << 14) | (b[8] << 7) | b[9]);
  else if (!(b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) return null;
  for (const end = Math.min(b.length - 4, p + 65536); p < end; p++) {
    if (b[p] !== 0xff || (b[p + 1] & 0xe0) !== 0xe0) continue;
    const version = (b[p + 1] >> 3) & 3; // 3 = MPEG1, 2 = MPEG2, 0 = MPEG2.5
    const layer = (b[p + 1] >> 1) & 3;
    const idx = (b[p + 2] >> 2) & 3;
    if (version === 1 || layer === 0 || idx === 3) continue;
    return [44100, 48000, 32000][idx] / (version === 3 ? 1 : version === 2 ? 2 : 4);
  }
  return null;
}
