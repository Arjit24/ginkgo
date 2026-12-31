// The `ctx` passed to every tool: run(inputs, params, ctx).
// Anything that depends on the environment (canvas, workers, progress UI,
// cancellation) lives here, so tool code stays pure and DOM-free.

import { fail } from "./errors.js";

/**
 * @param {object} [opts]
 * @param {"browser"|"node"} [opts.runtime]
 * @param {AbortSignal} [opts.signal]
 * @param {(fraction: number, note?: string) => void} [opts.onProgress]
 * @param {boolean} [opts.mobile]
 * @param {object} [opts.services] runtime services, e.g. { canvas, worker }
 * @param {string[]} [opts.inputNames] file names of the inputs, when known
 */
export function createContext(opts = {}) {
  const signal = opts.signal ?? new AbortController().signal;
  const onProgress = opts.onProgress ?? (() => {});
  return Object.freeze({
    runtime: opts.runtime ?? (typeof window === "undefined" ? "node" : "browser"),
    mobile: !!opts.mobile,
    /** File names of the inputs, when known (e.g. SQL table names). */
    inputNames: Object.freeze([...(opts.inputNames ?? [])]),
    signal,
    services: Object.freeze({ ...(opts.services ?? {}) }),
    /** Report progress in [0, 1]; also a good place to check for cancel. */
    progress(fraction, note) {
      this.checkCancelled();
      onProgress(Math.max(0, Math.min(1, fraction)), note);
    },
    /** Throws CANCELLED if the job was aborted. Call it inside long loops. */
    checkCancelled() {
      if (signal.aborted) throw fail("CANCELLED", "The job was cancelled.");
    },
    /** Get a runtime service or fail with a clear UNSUPPORTED error. */
    need(name) {
      const s = opts.services?.[name];
      if (!s) throw fail("UNSUPPORTED", `This tool needs "${name}", which isn't available here.`, "Try the web version.");
      return s;
    },
  });
}
