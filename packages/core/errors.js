// Structured errors: { code, message, hint }.
// Every interface (web, pipes, CLI, MCP) shows these the same way, and agents
// can branch on `code` to recover on their own.

export const ErrorCodes = Object.freeze({
  BAD_INPUT: "BAD_INPUT", // input missing, wrong type, or unreadable
  BAD_PARAM: "BAD_PARAM", // a parameter failed validation
  TOO_LARGE: "TOO_LARGE", // over the manifest limits for this device
  OUT_OF_MEMORY: "OUT_OF_MEMORY",
  UNSUPPORTED: "UNSUPPORTED", // tool or feature not available in this runtime
  NOT_FOUND: "NOT_FOUND", // unknown tool id / command
  CANCELLED: "CANCELLED", // user or agent aborted the job
  PIPE_TYPE: "PIPE_TYPE", // incompatible types between pipe steps
  PIPE_SYNTAX: "PIPE_SYNTAX",
  INTERNAL: "INTERNAL",
});

export class ToolError extends Error {
  constructor(code, message, hint = "", details = undefined) {
    super(message);
    this.name = "ToolError";
    this.code = ErrorCodes[code] ? code : ErrorCodes.INTERNAL;
    this.hint = hint;
    if (details !== undefined) this.details = details;
  }

  toJSON() {
    const out = { code: this.code, message: this.message, hint: this.hint };
    if (this.details !== undefined) out.details = this.details;
    return out;
  }
}

/** Shorthand: `throw fail("BAD_PARAM", "…", "…")`. */
export const fail = (code, message, hint, details) => new ToolError(code, message, hint, details);

/**
 * Turn anything thrown into a ToolError, so callers never have to inspect raw
 * exceptions. Out-of-memory errors from the browser get a helpful hint.
 */
export function toToolError(err) {
  if (err instanceof ToolError) return err;
  if (err?.name === "AbortError") {
    return new ToolError(ErrorCodes.CANCELLED, "The job was cancelled.");
  }
  if (err?.code === "ENOSPC" || err?.name === "QuotaExceededError") {
    return new ToolError(ErrorCodes.TOO_LARGE, "There isn't enough free space to write the result.", "Free up some space, or choose another disk.");
  }
  const msg = String(err?.message ?? err ?? "Unknown error");
  if (err instanceof RangeError && /array buffer|allocation|memory/i.test(msg)) {
    return new ToolError(
      ErrorCodes.OUT_OF_MEMORY,
      "The browser ran out of memory for this file.",
      "Try splitting the file first, processing fewer files at once, or using a desktop browser."
    );
  }
  return new ToolError(ErrorCodes.INTERNAL, msg, "This looks like a bug. Please report it with the steps to reproduce.");
}

/** One-line human format, used by the prompt and later the CLI. */
export function formatError(err) {
  const e = toToolError(err);
  return `error[${e.code}]: ${e.message}${e.hint ? `\n  hint: ${e.hint}` : ""}`;
}
