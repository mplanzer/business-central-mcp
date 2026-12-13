/**
 * Probe: can a BC Online web-client session (/csh) be opened with an access token obtained on
 * Microsoft's own sign-in page, instead of the loopback password form + ESTS replay?
 *
 * The current SaaS flow already ends in `POST {cluster}/auth` AUTHENTICATETOKEN ['OAUTH', token]
 * (SaasClusterSession.authenticateToken); the token there comes from the portal shell after the
 * replayed password sign-in. This probe sends a token from our OWN app instead, obtained with the
 * authorization code flow + PKCE in the user's default browser (Microsoft's page, so an existing
 * browser sign-in, MFA, passkeys and Conditional Access all apply), and answers four questions:
 *
 *   1. Which claims does our token carry (aud, appid, scp, tid)?            -> printed, never the token
 *   2. Can the cluster be found without portal cookies?                     -> {portal}/{tenant}/{env}/deployment/url
 *   3. Does AUTHENTICATETOKEN accept our token?                             -> the decisive step
 *   4. Does /csh then open a session and read a page?                       -> OpenSession + page 22
 *
 * App registration (once, in your own tenant):
 *   - Entra admin center > App registrations > New registration (single tenant is fine).
 *   - Authentication > Add a platform > "Mobile and desktop applications" > redirect URI http://localhost
 *   - API permissions > Add > Dynamics 365 Business Central > Delegated > user_impersonation
 *     (+ Financials.ReadWrite.All), then grant consent if your tenant asks for it.
 *
 * Run (from the repo root):
 *   npx tsx scripts/probe-token-signin.ts --tenant <AAD tenant id> --env <environment name> --client-id <app id>
 * If step 2 cannot find the cluster, rerun with the values the normal server logs on sign-in
 * ("saas-web: deployment Ready" runtimeId + host):
 *   ... --cluster <cluster host> --runtime <runtime id>
 *
 * Prints no token, cookie or password. Read-only: opens the Customer list and closes it.
 */
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { PlatformBrowserOpener } from '../src/connection/auth/saas/browser-opener.js';
import { CookieJar } from '../src/connection/auth/saas/cookie-jar.js';
import { SaasClusterSession } from '../src/connection/auth/saas/cluster-session.js';
import { parseDeploymentJson } from '../src/connection/auth/saas/html-extract.js';
import { SAAS_BROWSER_UA, SAAS_PORTAL_ORIGIN, type PreparedConnection } from '../src/connection/auth/saas/ests-types.js';
import type { IBCAuthProvider, ConnectionBinding } from '../src/connection/auth/auth-provider.js';
import { ConnectionFactory } from '../src/connection/connection-factory.js';
import { SessionFactory } from '../src/session/session-factory.js';
import { EventDecoder } from '../src/protocol/event-decoder.js';
import { InteractionEncoder } from '../src/protocol/interaction-encoder.js';
import { PageContextRepository } from '../src/protocol/page-context-repo.js';
import { PageService } from '../src/services/page-service.js';
import { OpenPageOperation } from '../src/operations/open-page.js';
import { loadConfig } from '../src/core/config.js';
import { createNullLogger } from '../src/core/logger.js';
import { ok, isErr } from '../src/core/result.js';

const BC_SCOPE = 'https://api.businesscentral.dynamics.com/user_impersonation offline_access openid profile';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}
const say = (msg: string) => process.stderr.write(`${msg}\n`);
const b64url = (b: Buffer) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function claims(jwt: string): Record<string, unknown> {
  try {
    return JSON.parse(Buffer.from(jwt.split('.')[1]!, 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** Step 1: authorization code + PKCE on Microsoft's page, loopback redirect. */
async function signIn(tenant: string, clientId: string): Promise<{ accessToken: string; tid: string }> {
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  const state = b64url(randomBytes(16));

  let resolveCode!: (code: string) => void;
  let rejectCode!: (e: Error) => void;
  const codeP = new Promise<string>((res, rej) => { resolveCode = res; rejectCode = rej; });
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const code = url.searchParams.get('code');
    const error = url.searchParams.get('error');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<p>Signed in. You can close this tab and go back to the terminal.</p>');
    if (url.searchParams.get('state') !== state) return rejectCode(new Error('state mismatch'));
    if (error) return rejectCode(new Error(`${error}: ${url.searchParams.get('error_description') ?? ''}`));
    if (code) resolveCode(code);
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  const redirectUri = `http://localhost:${(server.address() as AddressInfo).port}`;

  const authorize = `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/authorize?${new URLSearchParams({
    client_id: clientId, response_type: 'code', redirect_uri: redirectUri, scope: BC_SCOPE,
    code_challenge: challenge, code_challenge_method: 'S256', state,
  })}`;
  say('1. Opening Microsoft sign-in in your browser. If nothing opens, paste this URL:');
  say(`   ${authorize}`);
  new PlatformBrowserOpener().open(authorize);

  const timer = setTimeout(() => rejectCode(new Error('no sign-in within 5 minutes')), 300_000);
  try {
    const code = await codeP;
    const res = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId, grant_type: 'authorization_code', code, redirect_uri: redirectUri,
        code_verifier: verifier, scope: BC_SCOPE,
      }),
    });
    const body = await res.json() as { access_token?: string; error?: string; error_description?: string };
    if (!body.access_token) throw new Error(`token endpoint: ${body.error ?? res.status} ${body.error_description ?? ''}`);
    const c = claims(body.access_token);
    say(`   token ok: aud=${String(c.aud)} appid=${String(c.appid ?? c.azp)} scp=${String(c.scp)} tid=${String(c.tid)} ver=${String(c.ver)}`);
    return { accessToken: body.access_token, tid: String(c.tid ?? '') };
  } finally {
    clearTimeout(timer);
    server.close();
  }
}

/** Step 2: find the cluster with the Bearer token (no portal cookies). */
async function discover(tenant: string, env: string, token: string): Promise<{ host: string; runtimeId: string; tid: string } | undefined> {
  // Live (2026-12-13, BC Online 29.2): {portal}/{tenant}/{env}/deployment/url answers
  // {"status":"Ready","data":"https://<cluster>/?tenant=<runtimeId>&tid=...","runtimeId":...}
  // even without a token; the API host's v2.0/.../deployment/url answers 400 and the portal's
  // /api/deployment redirects to sign-in (it wants the portal cookies).
  const candidates = [
    `${SAAS_PORTAL_ORIGIN}/${encodeURIComponent(tenant)}/${encodeURIComponent(env)}/deployment/url`,
  ];
  for (const url of candidates) {
    try {
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'User-Agent': SAAS_BROWSER_UA },
        redirect: 'manual',
      });
      const text = await res.text();
      const parsed = parseDeploymentJson(text);
      say(`   ${new URL(url).host}${new URL(url).pathname}: HTTP ${res.status}${parsed ? ' -> Ready' : ''} ${parsed ? '' : text.slice(0, 160).replace(/\s+/g, ' ')}`);
      if (parsed) return { host: new URL(parsed.clusterAddress).host, runtimeId: parsed.runtimeId, tid: parsed.tid };
    } catch (e) {
      say(`   ${url}: ${(e as Error).message}`);
    }
  }
  return undefined;
}

async function main(): Promise<void> {
  const tenant = arg('tenant');
  const env = arg('env');
  const clientId = arg('client-id') ?? process.env.BC_CLIENT_ID;
  if (!tenant || !env || !clientId) {
    say('usage: npx tsx scripts/probe-token-signin.ts --tenant <AAD tenant id> --env <environment> --client-id <app id> [--cluster <host> --runtime <runtime id>]');
    process.exit(2);
  }

  const { accessToken, tid } = await signIn(tenant, clientId);

  say('2. Finding the cluster without portal cookies');
  let cluster = arg('cluster') && arg('runtime') ? { host: arg('cluster')!, runtimeId: arg('runtime')!, tid } : undefined;
  if (cluster) say(`   using --cluster/--runtime: ${cluster.host}`);
  else cluster = await discover(tenant, env, accessToken);
  if (!cluster) {
    say('   no endpoint gave the cluster. Rerun with --cluster and --runtime (see the header of this file).');
    process.exit(1);
  }
  say(`   cluster ${cluster.host}, runtime ${cluster.runtimeId}`);

  say('3. AUTHENTICATETOKEN with our token');
  const jar = new CookieJar();
  const clusterSession = new SaasClusterSession(fetch, createNullLogger());
  const portalUrl = `${SAAS_PORTAL_ORIGIN}/${tenant}/${env}`;
  const authed = await clusterSession.authenticateToken(jar, cluster.host, cluster.runtimeId, cluster.tid || tid, {
    accessToken, authorizationCode: '', homeAccountId: '', sharedAuthCookieName: '',
  });
  if (isErr(authed)) {
    say(`   REFUSED: ${authed.error.message}`);
    process.exit(1);
  }
  say('   accepted');
  const tab = await clusterSession.mintTab(jar, cluster.host, cluster.runtimeId, portalUrl, authed.value);
  if (isErr(tab)) {
    say(`   tab refused: ${tab.error.message}`);
    process.exit(1);
  }
  say('   tab ok (/v, /boot, /csrf)');

  say('4. OpenSession on /csh and read the Customer list');
  const prepared: PreparedConnection = tab.value;
  const binding: ConnectionBinding = {
    wsUrl: `${prepared.tabBaseUrl.replace(/^https/, 'wss')}/csh`,
    origin: SAAS_PORTAL_ORIGIN,
    httpBaseUrl: prepared.tabBaseUrl,
    sessionTenantId: prepared.runtimeId,
  };
  const provider: IBCAuthProvider = {
    authenticate: async () => ok({ cookies: '', csrfToken: prepared.csrfToken }),
    prepare: async () => ok(binding),
    getWebSocketHeaders: () => ({ 'User-Agent': SAAS_BROWSER_UA, Referer: portalUrl, Cookie: jar.headerFor(prepared.tabBaseUrl) }),
    getWebSocketQueryParams: (): Record<string, string> => (prepared.csrfToken ? { csrftoken: prepared.csrfToken } : {}),
    isAuthenticated: () => true,
    invalidate: () => {},
    unboundCluster: () => {},
  };
  process.env.BC_BASE_URL = portalUrl;
  const config = loadConfig();
  const logger = createNullLogger();
  const sessions = new SessionFactory(
    new ConnectionFactory(provider, config.bc, logger), new EventDecoder(),
    new InteractionEncoder(config.bc.clientVersionString, config.bc.applicationId), logger,
    config.bc.tenantId, config.bc.invokeTimeoutMs, config.bc.profile,
  );
  const session = await sessions.create();
  if (isErr(session)) {
    say(`   OpenSession failed: ${session.error.message}`);
    process.exit(1);
  }
  say(`   session open, company "${session.value.companyName}"`);
  const repo = new PageContextRepository();
  const pages = new PageService(session.value, repo, logger);
  const list = await new OpenPageOperation(pages).execute({ pageId: '22' });
  if (isErr(list)) {
    say(`   page 22 failed: ${list.error.message}`);
  } else {
    const rows = list.value.sections.find(s => s.kind === 'header')?.rows?.length ?? 0;
    say(`   Customer list read: ${rows} rows`);
    await pages.closePage(list.value.pageContextId, { discardChanges: true });
  }
  say('DONE: a token from Microsoft\'s own sign-in page opened a web-client session.');
  process.exit(0);
}

main().catch(e => { say(`failed: ${(e as Error).message}`); process.exit(1); });
