/** Stable error codes; the CLI maps them to exit codes and prints them under --json. */
export class AgentError extends Error {
  readonly code: string;
  readonly data: Record<string, unknown> | undefined;
  constructor(code: string, message: string, data?: Record<string, unknown>) {
    super(message);
    this.name = 'AgentError';
    this.code = code;
    this.data = data;
  }
}

/** Same numbers the existing `tron` automation commands use. */
export function exitCode(code: string): number {
  if (code === 'usage') return 2;
  if (code === 'no_session') return 4;
  if (code === 'stale_ref') return 5;
  return 1;
}
