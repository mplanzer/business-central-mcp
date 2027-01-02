// A part that fails to load. Its control tree holds blanks and zeros, and they were returned as if
// they were the data (live, BC Online 29.2: connection cut while the FactBoxes of page 22 loaded).
import { describe, expect, it, vi } from 'vitest';
import { BCSession } from '../../src/session/bc-session.js';
import { SessionManager } from '../../src/session/session-manager.js';
import { EventDecoder } from '../../src/protocol/event-decoder.js';
import { InteractionEncoder } from '../../src/protocol/interaction-encoder.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { PageService } from '../../src/services/page-service.js';
import { DataService } from '../../src/services/data-service.js';
import { ActionService } from '../../src/services/action-service.js';
import { FilterService } from '../../src/services/filter-service.js';
import { SortService } from '../../src/services/sort-service.js';
import { NavigationService } from '../../src/services/navigation-service.js';
import { OpenPageOperation } from '../../src/operations/open-page.js';
import { ReadDataOperation } from '../../src/operations/read-data.js';
import { NavigateOperation } from '../../src/operations/navigate.js';
import { ExecuteActionOperation } from '../../src/operations/execute-action.js';
import { OpenPageOutputSchema } from '../../src/mcp/schemas.js';
import { SessionLostError } from '../../src/core/errors.js';
import { ok, unwrap } from '../../src/core/result.js';
import { createFakeBCSocket, invokeCompleted } from '../helpers/fake-bc-socket.js';

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;
const raise = (data: unknown) => ({ handlerType: 'DN.LogicalClientEventRaisingHandler', parameters: ['FormToShow', data] });
const change = (formId: string, controlPath: string, changes: unknown) => ({
  handlerType: 'DN.LogicalClientChangeHandler', parameters: [formId, [{ t: 'PropertyChanges', ControlReference: { controlPath, formId }, Changes: changes }]],
});
const rowsOf = (formId: string, rows: string[]) => ({
  handlerType: 'DN.LogicalClientChangeHandler',
  parameters: [formId, [{ t: 'DataRefreshChange', ControlReference: { controlPath: 'server:c[0]', formId }, RowChanges: rows.map((b, n) => ({ DataRowInserted: [n, { bookmark: b, cells: { c1: { stringValue: b } } }] })) }]],
});
const LIST_CONTROL = { t: 'rc', Columns: [{ t: 'rcc', Caption: 'No.', ColumnBinder: { Name: 'c1' } }] };
const part = (ServerId: string, Caption: string, Children: unknown[], extra: object = { IsPart: true }) => ({ t: 'fhc', Children: [{ t: 'lf', ServerId, Caption, ...extra, Children }] });
const PAGES: Record<string, unknown> = {
  CARD: {
    t: 'lf', ServerId: 'CARD', PageType: 0, Caption: 'Card', Children: [
      { t: 'sc', Caption: 'Name', StringValue: '' },
      part('STATS', 'Statistics', [{ t: 'dc', Caption: 'Balance', StringValue: '0.00' }]),
      part('LINES', 'Lines', [LIST_CONTROL], { IsSubForm: true, IsPart: true }),
      part('BARE', 'Bare', []),
    ],
  },
  LIST: { t: 'lf', ServerId: 'LIST', PageType: 1, Caption: 'List', Children: [LIST_CONTROL, { t: 'ac', Caption: 'Post', SystemAction: 0 }] },
  HOME: { t: 'lf', ServerId: 'HOME', PageType: 2, Caption: 'Home', Children: [part('CUES', 'Activities', [{ t: 'dc', Caption: 'Orders', StringValue: '0' }])] },
};

/** `trouble` names a request (`LoadForm STATS`, `Refresh LINES`) and what happens to it. */
function rig(trouble: Record<string, 'cut' | 'refuse'> = {}) {
  const sent: string[] = [];
  const connect = () => {
    const { bcws } = createFakeBCSocket((req, s) => {
      const i = req.interactions[0] as unknown as { interactionName: string; callbackId: string; formId: string; namedParameters: string };
      const params = JSON.parse(i.namedParameters) as { query?: string; systemAction?: number; key?: string };
      const name = i.interactionName === 'InvokeAction' ? ({ 30: 'Refresh', 40: 'Edit' } as Record<number, string>)[params.systemAction!] ?? 'Action' : i.interactionName;
      sent.push(`${name} ${i.formId ?? ''}`.trim());
      const what = trouble[sent.at(-1)!];
      if (what === 'cut') return s.drop();
      if (what === 'refuse') return s.error(req.id, { code: 2, errorType: 'SomeException', message: 'part refused' });
      const out: unknown[] = [];
      if (name === 'OpenForm') {
        const id = { 21: 'CARD', 22: 'LIST', 9022: 'HOME' }[/page=(\d+)/.exec(params.query!)![1]!]!;
        out.push(raise(PAGES[id]), ...(id === 'LIST' ? [rowsOf('LIST', ['B1'])] : []));
      }
      if (name === 'Edit' || name === 'Action') out.push(raise(PAGES['CARD']));
      if (name === 'LoadForm' && i.formId === 'CARD') out.push(change('CARD', 'server:c[0]', { StringValue: 'Adatum' }));
      if (name === 'LoadForm' && i.formId === 'STATS') out.push(change('STATS', 'server:c[0]', { StringValue: '45,715.19' }));
      if (name === 'Refresh' && i.formId === 'LINES') out.push(rowsOf('LINES', ['L1', 'L2']));
      if (name === 'Refresh' && i.formId === 'CUES') out.push(change('CUES', 'server:c[0]', { StringValue: '10' }));
      s.reply(req.id, [invokeCompleted(i.callbackId), ...out]);
    });
    const session = new BCSession(bcws, new EventDecoder(), new InteractionEncoder('29.0.0.0'), logger, 'default', 5_000, '', { pollIntervalMs: 60_000, maxDurationMs: 600_000 });
    Object.assign(session as unknown as Record<string, unknown>, { sessionId: 's', sessionKey: 'k', company: 'CRONUS', _initialized: true });
    return session;
  };
  const session = connect();
  const repo = new PageContextRepository();
  const data = new DataService(session, repo, logger);
  const filters = new FilterService(session, repo, logger);
  const nav = new NavigationService(session, repo, logger);
  const readData = new ReadDataOperation(data, filters, new SortService(session, repo, logger), repo);
  return {
    sent, session, repo, connect, trouble,
    open: (pageId: string) => new OpenPageOperation(new PageService(session, repo, logger), { readData, filters, logger }).execute({ pageId }),
    read: (pageContextId: string, section: string) => readData.execute({ pageContextId, section }),
    drill: (pageContextId: string) => new NavigateOperation(nav, repo).execute({ pageContextId, bookmark: 'B1', action: 'drill_down' }),
    act: (pageContextId: string) => new ExecuteActionOperation(new ActionService(session, repo, logger), repo, nav, { capture: async () => ({ downloads: [], externalUris: [] }) } as never, 100).execute({ pageContextId, action: 'Post' }),
  };
}

const STATS = 'factbox:Statistics';
type Sections = readonly { sectionId: string; notLoaded?: string; fields?: readonly unknown[]; rows?: readonly unknown[] }[];
const find = (sections: Sections, id: string) => sections.find(s => s.sectionId === id);

describe('the connection ends while parts load', () => {
  it.each(['LoadForm STATS', 'LoadForm LINES', 'Refresh LINES', 'LoadForm BARE'])('bc_open_page fails at %s and sends nothing more', async (at) => {
    const t = rig({ [at]: 'cut' });
    const r = await t.open('21');
    expect(r).toMatchObject({ ok: false, error: { code: 'PROTOCOL_ERROR' } });
    expect(t.session.isAlive).toBe(false);
    expect(t.sent.at(-1)).toBe(at);
  });

  it('bc_open_page fails on a Role Center whose cues were not computed', async () => {
    expect(await rig({ 'Refresh CUES': 'cut' }).open('9022')).toMatchObject({ ok: false });
  });

  it('the caller gets SESSION_LOST', async () => {
    const t = rig({ 'LoadForm STATS': 'cut' });
    const manager = new SessionManager({ create: vi.fn().mockResolvedValueOnce(ok(t.session)).mockResolvedValueOnce(ok(t.connect())) } as never, t.repo, logger);
    await manager.getSession();
    await expect(t.open('21').then(r => manager.recoverAfterFatal(r))).rejects.toBeInstanceOf(SessionLostError);
  });

  it.each(['LoadForm CARD', 'LoadForm STATS'])('a drill-down fails at %s', async (at) => {
    const t = rig({ [at]: 'cut' });
    const list = unwrap(await t.open('22'));
    expect(await t.drill(list.pageContextId)).toMatchObject({ ok: false });
  });

  it('an action that opened the page keeps its result, and says that the page is gone', async () => {
    const t = rig({ 'LoadForm STATS': 'cut' });
    const list = unwrap(await t.open('22'));
    const r = unwrap(await t.act(list.pageContextId));
    expect(r).toMatchObject({ success: true, openedPages: [] });
    expect(r.messages).toEqual([expect.objectContaining({ type: 'Warning', text: expect.stringMatching(/^The action ran, but the connection to BC was lost/) })]);
  });
});

describe('BC refuses one part', () => {
  it('keeps the page and marks the part, without its placeholder values', async () => {
    const r = unwrap(await rig({ 'LoadForm STATS': 'refuse' }).open('21'));
    expect(find(r.sections, STATS)).toEqual({ sectionId: STATS, kind: 'factbox', caption: 'Statistics', notLoaded: expect.stringContaining('part refused') });
    expect(find(r.sections, 'lines')!.rows).toHaveLength(2);
    expect(OpenPageOutputSchema.safeParse(r).error).toBeUndefined();
  });

  it('does not show a list without rows as empty', async () => {
    const r = unwrap(await rig({ 'Refresh LINES': 'refuse' }).open('21'));
    expect(find(r.sections, 'lines')).toMatchObject({ notLoaded: expect.any(String) });
    expect(find(r.sections, 'lines')).not.toHaveProperty('rows');
  });

  it('keeps a part without fields in the list when it failed', async () => {
    const r = unwrap(await rig({ 'LoadForm BARE': 'refuse' }).open('21'));
    expect(find(r.sections, 'factbox:Bare')?.notLoaded).toBeDefined();
    expect(find(unwrap(await rig().open('21')).sections, 'factbox:Bare')).toBeUndefined();
  });

  it('bc_read_data loads the part again, or answers with the error', async () => {
    const t = rig({ 'LoadForm STATS': 'refuse' });
    const { pageContextId } = unwrap(await t.open('21'));
    const again = await t.read(pageContextId, STATS);
    expect(again).toMatchObject({ ok: false, error: { message: expect.stringMatching(/could not be loaded, so its content is unknown: .*part refused/) } });
    delete t.trouble['LoadForm STATS'];
    expect(unwrap(await t.read(pageContextId, STATS)).section).toMatchObject({ fields: [{ name: 'Balance', value: '45,715.19' }] });
  });

  it('marks the header of a drilled-down card whose values did not come', async () => {
    const t = rig({ 'LoadForm CARD': 'refuse' });
    const list = unwrap(await t.open('22'));
    const r = unwrap(await t.drill(list.pageContextId));
    expect(find(r.sections!, 'header')).toMatchObject({ notLoaded: expect.stringContaining('part refused') });
    expect(find(r.sections!, STATS)!.fields).toHaveLength(1);
  });
});
