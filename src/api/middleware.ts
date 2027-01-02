import type { IncomingMessage } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import {
  BCError,
  CompanyNotRestoredError,
  DeviceLoginRequiredError,
  InvalidBookmarkError,
  LOCAL_BOOKMARK_HINT,
  REST_OTHER_COMPANY_HINT,
  SessionLostError,
  SignInRequiredError,
  UrlElicitationRequiredError,
  errorHint,
} from '../core/errors.js';

const MAX_BODY_SIZE = 5 * 1024 * 1024; // 5 MB

/** The caller's request is at fault, not BC or this server: answered with `status` and the message. */
export class HttpRequestError extends Error {
  constructor(readonly status: 400 | 403 | 415, message: string) {
    super(message);
  }
}

const LOOPBACK_HOSTS: readonly string[] = ['localhost', '127.0.0.1', '[::1]'];

/** The hostname of an `Origin` or of a `Host` header (given as `http://<host>`); undefined when it is neither. */
function hostnameOf(url: string): string | undefined {
  try {
    return new URL(url).hostname || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Refuse requests a website makes through the user's browser. Without this, any page the user
 * visits could run tools on their BC session: a `text/plain` POST needs no CORS preflight, and DNS
 * rebinding makes the page same-origin. MCP (Streamable HTTP, "Security Warning"): servers MUST
 * validate Origin. Other clients send no Origin.
 *
 * Host is checked only without an API token. With one a website cannot authenticate, and a reverse
 * proxy in front may pass its own public host name.
 */
export function assertTrustedRequest(
  req: Pick<IncomingMessage, 'headers' | 'method'>,
  opts: { allowedHosts: readonly string[]; apiToken?: string },
): void {
  const trusted = (hostname: string | undefined): boolean =>
    hostname !== undefined && (LOOPBACK_HOSTS.includes(hostname) || opts.allowedHosts.includes(hostname));
  const { origin, host } = req.headers;
  if (origin !== undefined && !trusted(hostnameOf(origin))) {
    throw new HttpRequestError(403, 'Requests from this Origin are refused. To allow it, add its host name to ALLOWED_HOSTS.');
  }
  if (!opts.apiToken && !trusted(hostnameOf(`http://${host ?? ''}`))) {
    throw new HttpRequestError(403, 'Requests to this Host are refused. To allow it, add the host name to ALLOWED_HOSTS or set API_TOKEN.');
  }
  if (req.method === 'POST' && req.headers['content-type']?.split(';')[0]!.trim().toLowerCase() !== 'application/json') {
    throw new HttpRequestError(415, 'Send the request body with Content-Type: application/json.');
  }
}

export function parseJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let received = 0;
    req.on('data', (chunk: Buffer) => {
      received += chunk.length;
      if (received > MAX_BODY_SIZE) {
        req.destroy();
        reject(new Error('Request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) { resolve({}); return; }
      try { resolve(JSON.parse(raw)); }
      catch { reject(new HttpRequestError(400, 'Invalid JSON body')); }
    });
    req.on('error', reject);
  });
}

const UNAVAILABLE_CODES = new Set(['CONNECTION_ERROR', 'TIMEOUT_ERROR', 'SESSION_LOST']);

/**
 * Translate an error thrown by a REST request (including session creation
 * inside ensureReady) into an HTTP status + JSON body. Sign-in-flow errors
 * keep their code and payload (verification URL, user code, elicitations,
 * openedWindow/reason) — the same information the MCP path surfaces —
 * instead of collapsing into an opaque 500.
 *
 * The body is an EXPLICIT projection: only the fields listed here reach REST
 * clients. Do NOT spread e.context or toJSON() into the body — context is an
 * internal diagnostic bag, and anything a future error site puts there
 * (backend URLs, identifiers) would silently become wire output.
 */
export function bcErrorToHttp(e: unknown): { status: number; body: Record<string, unknown> } {
  if (e instanceof HttpRequestError) {
    return { status: e.status, body: { error: e.message } };
  }
  if (!(e instanceof BCError)) {
    return { status: 500, body: { error: e instanceof Error ? e.message : 'Internal error' } };
  }
  const body: Record<string, unknown> = { error: e.message, code: e.code };
  const hint = errorHint(e.code);
  if (hint) body['hint'] = hint;
  if (e instanceof SignInRequiredError) {
    body['openedWindow'] = e.openedWindow;
    body['reason'] = e.reason;
  } else if (e instanceof DeviceLoginRequiredError) {
    body['verificationUri'] = e.verificationUri;
    body['userCode'] = e.userCode;
    body['expiresAt'] = e.expiresAt;
  } else if (e instanceof UrlElicitationRequiredError) {
    body['elicitations'] = e.elicitations;
  } else if (e instanceof SessionLostError) {
    body['impactedPageContextIds'] = e.impactedPageContextIds;
    body['reconnectFailed'] = e.reconnectFailed;
    if (e.company !== undefined) body['company'] = e.company;
    if (e.previousCompany !== undefined) {
      body['previousCompany'] = e.previousCompany;
      body['hint'] = REST_OTHER_COMPANY_HINT;
    }
  } else if (e instanceof CompanyNotRestoredError) {
    body['company'] = e.company;
    body['previousCompany'] = e.previousCompany;
    body['hint'] = REST_OTHER_COMPANY_HINT;
  } else if (e instanceof InvalidBookmarkError) {
    // Refused locally, nothing sent: the generic hint ("BC ended the session") would be wrong.
    body['sent'] = e.sent;
    if (!e.sent) body['hint'] = e.hint ?? LOCAL_BOOKMARK_HINT;
  }
  const status = e.authRequired ? 401
    : UNAVAILABLE_CODES.has(e.code) ? 503
    : 500;
  return { status, body };
}

export function checkApiToken(req: IncomingMessage, apiToken: string | undefined): boolean {
  if (!apiToken) return true; // No token required
  const auth = req.headers.authorization;
  if (typeof auth !== 'string') return false;
  const expected = Buffer.from(`Bearer ${apiToken}`, 'utf8');
  const actual = Buffer.from(auth, 'utf8');
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}
