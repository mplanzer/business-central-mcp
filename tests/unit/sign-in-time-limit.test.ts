// A server that takes the connection and never answers held a sign-in for more than 500 s.
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NTLMAuthProvider } from '../../src/connection/auth/ntlm-provider.js';
import { fetchWithJar } from '../../src/connection/auth/saas/saas-http.js';
import { CookieJar } from '../../src/connection/auth/saas/cookie-jar.js';
import { SIGN_IN_REQUEST_TIMEOUT_MS } from '../../src/connection/auth/request-limit.js';
import { ConnectionError } from '../../src/core/errors.js';
import { createNullLogger } from '../../src/core/logger.js';

const LOGIN = '<form><input name="__RequestVerificationToken" value="t" /></form>';
type Step = 'page' | 'post' | 'csrf';

describe('a sign-in server that stops answering', () => {
  let server: Server;
  let base: string;
  let answer: (step: Step, res: ServerResponse) => void;
  beforeEach(async () => {
    server = createServer((req, res) => {
      req.resume();
      answer(req.url!.includes('/csrf') ? 'csrf' : req.method === 'POST' ? 'post' : 'page', res);
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/BC`;
  });
  afterEach(() => { server.closeAllConnections(); server.close(); });

  const normal = (step: Step, res: ServerResponse): void => {
    if (step === 'page') res.end(LOGIN);
    else if (step === 'post') res.writeHead(302).end();
    else res.end(JSON.stringify({ csrfToken: 'c' }));
  };
  const signIn = (requestTimeoutMs = 80) => new NTLMAuthProvider({ baseUrl: base, username: 'u', password: 'p', tenantId: 'default', requestTimeoutMs }, createNullLogger()).authenticate();

  it.each<Step>(['page', 'post', 'csrf'])('on-premises, at the %s request', async (silent) => {
    answer = (step, res) => { if (step !== silent) normal(step, res); };
    expect(await signIn()).toMatchObject({ ok: false, error: { code: 'CONNECTION_ERROR', message: 'Could not reach BC to sign in: the server did not answer within 0.08 s' } });
  });

  it.each<Step>(['page', 'csrf'])('on-premises, in the middle of the %s answer', async (silent) => {
    answer = (step, res) => { if (step !== silent) return normal(step, res); res.writeHead(200); res.write('<form'); };
    expect(await signIn()).toMatchObject({ ok: false, error: { code: 'CONNECTION_ERROR' } });
  });

  it('on-premises, gives each request its own time', async () => {
    answer = (step, res) => { setTimeout(() => normal(step, res), 60); };
    expect(await signIn(150)).toMatchObject({ ok: true });
  });

  it.each([false, true])('BC Online (discardBody: %s)', async (discardBody) => {
    answer = () => {};
    const e = await fetchWithJar(fetch, new CookieJar(), base, {}, { timeoutMs: 80, discardBody }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ConnectionError);
    expect((e as Error).message).toBe('SaaS request failed: the server did not answer within 0.08 s');
  });

  it('has a limit without being asked', async () => {
    let signal: AbortSignal | null | undefined;
    await fetchWithJar((async (_url: unknown, init: RequestInit) => { signal = init.signal; return new Response('x'); }) as typeof fetch, new CookieJar(), base);
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(SIGN_IN_REQUEST_TIMEOUT_MS).toBe(30_000);
  });
});
