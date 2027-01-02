// tests/unit/list-rows-window.test.ts
//
// BC sends a window of a list. After a filter on a list read to its end, or on a page opened by
// bookmark, the window starts further down (`Data.Rows.CanReadRowsBackward`), and the rows above it
// were silently missing (live BC Online 29.2, page 16: 50 of 246). A filter value BC cannot use
// leaves a list whose ScrollRepeater ends the session (same server).
import { describe, it, expect } from 'vitest';
import { EventDecoder } from '../../src/protocol/event-decoder.js';
import { HANDLER_TYPES } from '../../src/protocol/handler-types.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { DataService } from '../../src/services/data-service.js';
import { FilterService } from '../../src/services/filter-service.js';
import { SortService } from '../../src/services/sort-service.js';
import { ReadDataOperation } from '../../src/operations/read-data.js';
import { ProtocolError } from '../../src/core/errors.js';
import { ok, err } from '../../src/core/result.js';
import type { BCEvent, BCInteraction } from '../../src/protocol/types.js';

const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const LIST = 'server:c[0]';
const FILC = 'server:c[1]';
const done = { type: 'InvokeCompleted', sequenceNumber: 1, completedInteractions: [] } as BCEvent;
const payload = (n: number) => ({ bookmark: `B${n}`, cells: { No: { stringValue: String(n) } } });
const changed = (controlPath: string, changes: Record<string, unknown>) => ({ type: 'PropertyChanged', formId: 'F1', controlPath, changes }) as BCEvent;

/** A list of `total` rows BC shows in windows of 10; `first..last` is loaded. */
function page(total: number, first: number, last: number, scrollFails = false) {
  const repo = new PageContextRepository();
  const tree = { t: 'lf', ServerId: 'F1', PageType: 1, Caption: 'Accounts', Children: [
    { t: 'rc', Columns: [{ t: 'rcc', Caption: 'No.', ColumnBinder: { Name: 'No' }, ColumnBinderPath: '15.1' }],
      Data: { Rows: { CanReadRowsBackward: first > 0, LoadedRows: Array.from({ length: last - first }, (_, i) => payload(first + i)) } } },
    { t: 'filc', Children: [] },
  ] };
  repo.create('pc:1', 'F1');
  repo.applyToPage('pc:1', new EventDecoder().decode([{ handlerType: HANDLER_TYPES.LogicalClientEventRaising, parameters: ['FormToShow', tree, {}] }]));
  const sent: string[] = [];
  const insert = (index: number, n: number) => ({ type: 'RowDelta', op: 'insert', formId: 'F1', controlPath: LIST, index, bookmark: `B${n}`, cells: payload(n).cells }) as BCEvent;
  const invoke = async (i: BCInteraction) => {
    if (i.type === 'ScrollRepeater') {
      sent.push(i.delta < 0 ? 'back' : 'forward');
      if (scrollFails) return err(new ProtocolError('InvalidOperationException'));
      if (i.delta < 0) {
        const from = Math.max(0, first - 10 * -i.delta);
        const rows = Array.from({ length: first - from }, (_, k) => insert(k, from + k));
        first = from;
        return ok([...rows, ...(first === 0 ? [changed(LIST, { 'Data.Rows.CanReadRowsBackward': false })] : []), done]);
      }
      const to = Math.min(total, last + 10);
      const rows = Array.from({ length: to - last }, (_, k) => insert(last - first + k, last + k));
      last = to;
      return ok([...rows, done]);
    }
    if (i.type === 'Filter' && i.filterOperation === 1 /* AddLine */) {
      sent.push('filter');
      if (i.filterValue === '<>x') {
        first = total - 10;
        return ok([
          { type: 'DataLoaded', formId: 'F1', controlPath: LIST, currentRowOnly: false, rows: Array.from({ length: 10 }, (_, k) => ({ DataRowInserted: [k, payload(first + k)] })) } as BCEvent,
          { type: 'ControlInserted', formId: 'F1', controlPath: FILC, index: 0, control: { t: 'flc', Children: [{ t: 'sec' }, { t: 'fvc', StringValue: '<>x' }] } } as BCEvent,
          changed(LIST, { 'Data.Rows.CanReadRowsBackward': true }),
          done,
        ]);
      }
      return ok([
        { type: 'DataLoaded', formId: 'F1', controlPath: LIST, currentRowOnly: false, rows: [] } as BCEvent,
        { type: 'ControlInserted', formId: 'F1', controlPath: FILC, index: 0, control: { t: 'flc', Children: [{ t: 'sec' }, { t: 'fvc', StringValue: '(' }] } } as BCEvent,
        changed(FILC, { ValidationResults: [{ Severity: 'Warning', Description: "The filter '(' is not valid." }] }),
        done,
      ]);
    }
    sent.push(i.type);
    return ok([changed(FILC, { ValidationResults: [] }), done]);
  };
  const session = { invoke, invokeSequence: invoke, validationErrorsOn: () => [] } as never;
  const op = new ReadDataOperation(new DataService(session, repo, logger), new FilterService(session, repo, logger), new SortService(session, repo, logger), repo);
  const numbers = (r: Awaited<ReturnType<typeof op.execute>>) => (r.ok ? r.value.section.rows!.map(x => Number(x.cells['No.'])) : r.error.message);
  return { op, sent, numbers };
}
const upTo = (n: number) => Array.from({ length: n }, (_, i) => i);

describe('a list whose window starts further down', () => {
  it('shows the rows BC put in FormToShow', async () => {
    const { op, sent, numbers } = page(40, 20, 30);
    expect(numbers(await op.execute({ pageContextId: 'pc:1' }))).toEqual(upTo(40).slice(20, 30));
    expect(sent).toEqual([]);
  });

  it('a range counts from the first row: the rows above are loaded, then those below', async () => {
    const { op, sent, numbers } = page(40, 20, 30);
    const r = await op.execute({ pageContextId: 'pc:1', range: { offset: 0, limit: 100 } });
    expect(numbers(r)).toEqual(upTo(40));
    expect(r.ok && r.value.section.hasMore).toBe(false);
    expect(sent).toEqual(['back', 'forward', 'forward']);
  });

  it('scrolls back only when BC has rows above', async () => {
    const { op, sent } = page(40, 0, 30);
    await op.execute({ pageContextId: 'pc:1', range: { offset: 0, limit: 5 } });
    expect(sent).toEqual([]);
  });

  it('a failed scroll fails the read instead of passing for the end of the list', async () => {
    const { op } = page(40, 0, 10, true);
    expect(await op.execute({ pageContextId: 'pc:1', range: { offset: 0, limit: 20 } })).toMatchObject({ ok: false, error: { message: 'InvalidOperationException' } });
  });
});

describe('a filter that leaves BC at the end of the list', () => {
  it('shows the first rows, as many as BC answered with, and says that more follow', async () => {
    const { op, sent, numbers } = page(40, 0, 40);
    const r = await op.execute({ pageContextId: 'pc:1', filters: [{ column: 'No.', value: '<>x' }] });
    expect(numbers(r)).toEqual(upTo(10));
    expect(r.ok && r.value.section.hasMore).toBe(true);
    expect(sent).toEqual(['filter', 'back']);
  });
});

describe('a filter value BC cannot use', () => {
  it('is never followed by a scroll, also not in a later call, until the filter is gone', async () => {
    const { op, sent, numbers } = page(40, 0, 10);
    const range = { offset: 0, limit: 20 };
    const warning = { validationWarnings: [{ message: "The filter '(' is not valid." }] };
    const first = await op.execute({ pageContextId: 'pc:1', filters: [{ column: 'No.', value: '(' }], range });
    expect(first).toMatchObject({ ok: true, value: warning });
    expect(first.ok && first.value.validationWarnings).toHaveLength(1);
    expect(numbers(first)).toEqual([]);
    expect(await op.execute({ pageContextId: 'pc:1', range })).toMatchObject({ ok: true, value: warning });
    expect(sent).toEqual(['filter']);

    const cleared = await op.execute({ pageContextId: 'pc:1', clearFilters: true, range });
    expect(cleared.ok && cleared.value.validationWarnings).toBeUndefined();
    expect(sent).toContain('forward');
  });
});
