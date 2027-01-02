// A server that takes the connection and never answers held a sign-in for more than 500 s.
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NTLMAuthProvider } from '../../src/connection/auth/ntlm-provider.js';
import { fetchWithJar } from '../../src/connection/auth/saas/saas-http.js';
import { CookieJar } from '../../src/connection/auth/saas/cookie-jar.js';
import { SIGN_IN_REQUEST_TIMEOUT_MS } from '../../src/connection/auth/request-limit.js';
import { OAuthTokenClient } from '../../src/connection/auth/oauth-token-client.js';
import { BCWebSocket } from '../../src/connection/bc-websocket.js';
import { SessionFactory } from '../../src/session/session-factory.js';
import { EventDecoder } from '../../src/protocol/event-decoder.js';
import { InteractionEncoder } from '../../src/protocol/interaction-encoder.js';
import { ok } from '../../src/core/result.js';
import { ConnectionError } from '../../src/core/errors.js';
import { createNullLogger } from '../../src/core/logger.js';
import { createFakeBCSocket } from '../helpers/fake-bc-socket.js';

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
    expect(await signIn()).toMatchObject({ ok: false, error: { code: 'CONNECTION_ERROR', message: 'Could not reach BC to sign in: the server did not answer within 0.08 s', timedOut: true } });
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
    expect(e).toMatchObject({ message: 'SaaS request failed: the server did not answer within 0.08 s', timedOut: true });
  });

  it('has a limit without being asked', async () => {
    let signal: AbortSignal | null | undefined;
    await fetchWithJar((async (_url: unknown, init: RequestInit) => { signal = init.signal; return new Response('x'); }) as typeof fetch, new CookieJar(), base);
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(SIGN_IN_REQUEST_TIMEOUT_MS).toBe(30_000);
  });

  it('marks the time limit of the web socket connect, and of OpenSession', async () => {
    // A socket that opens and stays silent: no upgrade answer, then no answer to the first request.
    answer = () => {};
    const ws = new BCWebSocket(createNullLogger());
    expect(await ws.connect({ url: `${base.replace('http', 'ws')}/csh`, headers: {}, timeoutMs: 80 })).toMatchObject({ ok: false, error: { code: 'CONNECTION_ERROR', timedOut: true } });

    const { bcws } = createFakeBCSocket(() => {});
    const factory = new SessionFactory(
      { create: async () => ok(bcws), invalidateAuth: () => {}, sessionOpened: () => {} } as never,
      new EventDecoder(), new InteractionEncoder('29.0.0.0'), createNullLogger(), 'default', 80,
    );
    expect(await factory.create()).toMatchObject({ ok: false, error: { code: 'CONNECTION_ERROR', timedOut: true } });
  });

  it('marks it on the OAuth paths, wrapped errors included', async () => {
    const timeout = (async () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); }) as unknown as typeof fetch;
    const client = new OAuthTokenClient({ aadTenantId: 't', clientId: 'c', scope: 's' }, timeout);
    expect(await client.startDeviceCode()).toMatchObject({ ok: false, error: { code: 'AUTHENTICATION_ERROR', timedOut: true } });
    expect(await client.refresh('r')).toMatchObject({ ok: false, error: { timedOut: true } });
  });

  it('does not mark a refused connection; marks fetch\'s own connect limit', async () => {
    server.closeAllConnections();
    await new Promise(r => server.close(r));
    expect(await signIn()).toMatchObject({ ok: false, error: { code: 'CONNECTION_ERROR', timedOut: false } });
    const noConnect = (async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }); }) as unknown as typeof fetch;
    await expect(fetchWithJar(noConnect, new CookieJar(), base)).rejects.toMatchObject({ timedOut: true, message: 'SaaS request failed: fetch failed (UND_ERR_CONNECT_TIMEOUT)' });
  });
});
