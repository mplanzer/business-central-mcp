import { ConnectionError } from '../../../core/errors.js';
import type { CookieJar } from './cookie-jar.js';
import { isTimeLimit, requestFailure, SIGN_IN_REQUEST_TIMEOUT_MS } from '../request-limit.js';
import { SAAS_BROWSER_UA } from './ests-types.js';

/**
 * The one HTTP primitive for SaaS portal, cluster, and ESTS calls: browser
 * UA, jar cookies attached, manual redirects, Set-Cookie absorbed, body
 * drained, one time limit for all of it — and a rejected fetch (DNS, socket, aborted body, time limit) surfaced as a
 * typed retryable ConnectionError so every caller classifies the same
 * outage the same way. Both SaasClusterSession.request and
 * EstsLoginClient.request delegate here; a header/redirect/error-policy
 * change lands once.
 */
export async function fetchWithJar(
  fetchFn: typeof fetch,
  jar: CookieJar,
  url: string,
  init: RequestInit = {},
  opts: { discardBody?: boolean; timeoutMs?: number } = {},
): Promise<{ res: Response; html: string }> {
  const headers = new Headers(init.headers);
  headers.set('User-Agent', SAAS_BROWSER_UA);
  const cookie = jar.headerFor(url);
  if (cookie) headers.set('Cookie', cookie);
  const limitMs = opts.timeoutMs ?? SIGN_IN_REQUEST_TIMEOUT_MS;
  try {
    const res = await fetchFn(url, { ...init, headers, redirect: 'manual', signal: AbortSignal.timeout(limitMs) });
    jar.absorb(res, url);
    if (opts.discardBody) {
      // Status/header-only callers: release the socket without downloading
      // (the tab boot payload is the full web-client bundle).
      await res.body?.cancel();
      return { res, html: '' };
    }
    return { res, html: await res.text() };
  } catch (e) {
    throw new ConnectionError(`SaaS request failed: ${requestFailure(e, limitMs)}`, { timedOut: isTimeLimit(e) });
  }
}
