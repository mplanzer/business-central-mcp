/**
 * How long one sign-in request may take, body included. fetch has no limit of its own, so a server
 * that took the connection and never answered held the call for more than 500 s. A wait for the user
 * (an approval, a typed code) is many short requests, never one long one, so it is not cut short.
 */
export const SIGN_IN_REQUEST_TIMEOUT_MS = 30_000;

const limitEnded = (e: unknown): boolean => e instanceof Error && e.name === 'TimeoutError';
const causeCode = (e: unknown): unknown => (e as { cause?: { code?: unknown } } | null)?.cause?.code;

/** A time limit ended the request: ours (AbortSignal.timeout), or fetch's own 10 s for the connection. */
export const isTimeLimit = (e: unknown): boolean => limitEnded(e) || causeCode(e) === 'UND_ERR_CONNECT_TIMEOUT';

/** What a failed fetch says, with the reason undici keeps on the cause and a plain text for the limit. */
export function requestFailure(e: unknown, limitMs: number): string {
  if (limitEnded(e)) return `the server did not answer within ${limitMs / 1000} s`;
  const code = causeCode(e);
  return `${e instanceof Error ? e.message : String(e)}${typeof code === 'string' ? ` (${code})` : ''}`;
}
