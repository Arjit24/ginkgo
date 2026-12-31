// utils.screen-record — record the screen, a window or a tab, with sound if wanted.
// Browser only: the browser asks what to share (getDisplayMedia) and records it
// with MediaRecorder, as WebM (or MP4 where WebM isn't recorded, e.g. Safari).
// Nothing leaves the device. The recording ends with "Stop" or the browser's own
// "Stop sharing" button.
import { fail } from "../../errors.js";

export const manifest = {
  id: "utils.screen-record",
  title: "Record the screen",
  description: "Record your screen, a window or a browser tab, with sound from the computer or your microphone. Saved as a video file on this device.",
  category: "utils",
  tags: ["screen", "record", "recorder", "capture", "video", "screencast", "webm", "tutorial", "demo", "bug report", "microphone"],
  input: null,
  output: { type: "video" },
  params: {
    type: "object",
    properties: {
      sound: { type: "string", enum: ["none", "system", "mic", "both"], default: "none", description: "Sound: none, the computer's (tab or system), your microphone, or both" },
      fps: { type: "integer", minimum: 5, maximum: 60, default: 30, description: "Frames per second" },
      quality: { type: "string", enum: ["small", "standard", "high"], default: "standard", description: "Smaller files or sharper video" },
      maxMinutes: { type: "number", minimum: 0, maximum: 240, default: 0, description: "Stop by itself after this many minutes (0 for no limit)" },
    },
  },
  runtimes: ["browser"],
  examples: [],
};

/** Video bits per second for a quality and frame rate (audio is extra, 128 kb/s). */
export function videoBitrate(quality, fps) {
  const base = { small: 1_000_000, standard: 2_500_000, high: 6_000_000 }[quality] ?? 2_500_000;
  return Math.round(base * Math.min(1.5, Math.max(0.5, fps / 30)));
}

export async function run(_input, p, ctx) {
  const recorder = ctx?.services?.recorder;
  if (!recorder) throw fail("UNSUPPORTED", "Recording the screen needs a browser.", "Open the app in Chrome, Edge, Firefox or Safari on a computer.");
  const { bytes } = await recorder.record(p);
  return bytes;
}
