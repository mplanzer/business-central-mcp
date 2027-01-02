// A call that changes data and loses its session: the change may be stored, so the answer must not
// say "then retry" (live, BC Online 29.2: connection cut right after a delete was confirmed; the
// record was gone, and 3.7.1 calls that answer retryable).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { MCPHandler } from '../../src/mcp/handler.js';
import { IdempotencyGate } from '../../src/mcp/idempotency-gate.js';
import { OperationLedger } from '../../src/mcp/operation-ledger.js';
import type { Operations, ToolDefinition } from '../../src/mcp/tool-registry.js';
import { createApiRoutes } from '../../src/api/routes.js';
import { SessionManager } from '../../src/session/session-manager.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import {
  ConnectionError, ModalReconcileError, OTHER_COMPANY_HINT, ProtocolError, SessionLostError, SignInRequiredError, TimeoutError, UNKNOWN_OUTCOME_HINT, type BCError,
} from '../../src/core/errors.js';
import { err, ok } from '../../src/core/result.js';
import { errorBody } from '../helpers/error-body.js';

const logger = () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() });
const lost = (o: ConstructorParameters<typeof SessionLostError>[2] = {}) => new SessionLostError('Session was lost and has been recreated.', ['pc:1'], o);

describe('MCP', () => {
  let dir: string;
  let ledger: OperationLedger;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'bcmcp-advice-')); ledger = new OperationLedger(dir); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  async function fail(error: BCError, readOnly = false) {
    const tool: ToolDefinition = {
      name: 't', description: 't', inputSchema: {}, zodSchema: z.object({}), annotations: { readOnlyHint: readOnly, openWorldHint: false },
      execute: async () => { if (error instanceof SessionLostError) throw error; return err(error); },
    };
    await ledger.release('op'); // from an earlier call of the test
    const handler = new MCPHandler([tool], logger(), [], { gate: new IdempotencyGate(ledger, logger()) });
    const r = await handler.handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 't', arguments: readOnly ? {} : { operationId: 'op' } } });
    return { body: errorBody(r.result), status: (await ledger.get('op'))?.status };
  }

  it.each([
    lost(), new ModalReconcileError('violation persisted'), new TimeoutError('slow'), new ProtocolError('bad frame'), new ConnectionError('reset'),
  ])('$code of a changing call: read it back first, not retryable, outcome in doubt', async (error) => {
    const { body, status } = await fail(error);
    expect(body.error).toMatchObject({ retryable: false, details: { replaySafe: false } });
    expect(body.nextSteps.at(-1)).toBe(UNKNOWN_OUTCOME_HINT);
    expect(body.nextSteps.join(' ')).not.toMatch(/then retry|and retry|Retry;/);
    expect(status).toBe('unknown');
  });

  it('keeps the present advice when nothing was sent, and frees the operationId', async () => {
    const { body, status } = await fail(lost({ nothingSent: true }));
    expect(body.error).toMatchObject({ code: 'SESSION_LOST', retryable: true });
    expect(body.error.details).not.toHaveProperty('replaySafe');
    expect(body.nextSteps).toEqual(['The session was reconnected. Re-open any pages with bc_open_page, then retry.']);
    expect(status).toBeUndefined();
  });

  it('keeps the present advice for a read', async () => {
    for (const error of [lost(), new TimeoutError('slow'), new ModalReconcileError('x')]) {
      const { body } = await fail(error, true);
      expect(body.error.retryable).toBe(true);
      expect(body.nextSteps.join(' ')).toMatch(/retry/i);
    }
  });

  it('says first what stands in the way: another company, or no connection', async () => {
    expect((await fail(lost({ company: 'B', previousCompany: 'A' }))).body.nextSteps).toEqual([OTHER_COMPANY_HINT, UNKNOWN_OUTCOME_HINT]);
    expect((await fail(lost({ reconnectFailed: true }))).body.nextSteps[0]).toContain('reconnecting to BC failed');
  });
});

describe('REST', () => {
  const post = async (path: string, execute: () => Promise<unknown>) => {
    let status = 0;
    let text = '';
    const res = { writeHead: (s: number) => { status = s; }, end: (t: string) => { text = t; } };
    const ops = { writeData: { execute }, openPage: { execute } } as unknown as Operations;
    await createApiRoutes(ops, logger() as never).get(`POST /api/v1/${path}`)!({ headers: {} } as never, res as never, path === 'pages/write' ? { pageContextId: 'p', fields: { A: 'x' } } : { pageId: 22 });
    return { status, body: JSON.parse(text) as Record<string, unknown> };
  };

  it('gives the same advice on a changing route', async () => {
    const r = await post('pages/write', async () => { throw lost(); });
    expect(r).toMatchObject({ status: 503, body: { code: 'SESSION_LOST', replaySafe: false, hint: UNKNOWN_OUTCOME_HINT } });
    const moved = await post('pages/write', async () => { throw lost({ company: 'B', previousCompany: 'A' }); });
    expect(moved.body['hint']).toMatch(/^REST has no route to switch company.*may already be stored/);
  });

  it('keeps the plain advice when nothing was sent, and for a read', async () => {
    const unsent = await post('pages/write', async () => { throw lost({ nothingSent: true }); });
    expect(unsent.body['hint']).toContain('then retry');
    expect(unsent.body).not.toHaveProperty('replaySafe');
    expect((await post('pages/open', async () => { throw lost(); })).body['hint']).toContain('then retry');
  });
});

describe('SessionManager', () => {
  const failed = err(new ProtocolError('WebSocket closed while waiting for response 7'));
  const session = () => ({ isAlive: true, companyName: 'CRONUS', close: vi.fn() });
  function manager(...rest: unknown[]) {
    const first = session();
    const create = vi.fn();
    for (const r of [ok(first), ...rest]) create.mockResolvedValueOnce(r);
    return { first, create, m: new SessionManager({ create } as never, new PageContextRepository(), logger() as never, { maxRetries: 0, baseDelayMs: 0 }) };
  }
  const caught = (p: Promise<unknown>) => p.then(() => { throw new Error('did not throw'); }, (e: unknown) => e as SessionLostError);

  it('a call that finds the session dead sent nothing; the one that lost it may have, and says how it ended', async () => {
    const { m, first } = manager(ok(session()));
    await m.getSession();
    first.isAlive = false;
    const e = await caught(m.recoverAfterFatal(failed));
    expect(e).toMatchObject({ code: 'SESSION_LOST', nothingSent: false, company: 'CRONUS' });
    expect(e.message).toMatch(/The call ended with: WebSocket closed while waiting/);

    const other = manager(ok(session()));
    await other.m.getSession();
    other.first.isAlive = false;
    expect(await caught(other.m.getSession())).toMatchObject({ code: 'SESSION_LOST', nothingSent: true });
  });

  it('answers SESSION_LOST too while another call is replacing the session', async () => {
    let connected: (v: unknown) => void = () => {};
    const { m, first, create } = manager();
    create.mockReturnValueOnce(new Promise(r => { connected = r; }));
    await m.getSession();
    first.isAlive = false;
    const recovering = caught(m.getSession());
    await vi.waitFor(() => expect(m.currentSession).toBeNull());
    const second = caught(m.recoverAfterFatal(err(new ProtocolError('Session is dead'))));
    connected(ok(session()));
    expect(await second).toMatchObject({ code: 'SESSION_LOST', nothingSent: false });
    expect(await recovering).toMatchObject({ nothingSent: true });
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('does not hide the lost call behind a sign-in that is needed for the next session', async () => {
    const signIn = new SignInRequiredError('Complete the sign-in.', { openedWindow: true, reason: 'expired' });
    const { m, first } = manager(err(signIn), err(signIn));
    await m.getSession();
    first.isAlive = false;
    expect(await caught(m.recoverAfterFatal(failed))).toMatchObject({ code: 'SESSION_LOST', reconnectFailed: true, nothingSent: false, message: expect.stringContaining('Complete the sign-in.') });
    expect(await caught(m.getSession())).toBe(signIn); // the next call is asked to sign in
  });
});
