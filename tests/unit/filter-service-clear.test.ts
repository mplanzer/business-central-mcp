// tests/unit/filter-service-clear.test.ts
//
// Unit tests for FilterService.clearFilters.
// Verifies that clearFilters sends a Filter interaction with
// filterOperation === FilterOperation.Reset (3) against the resolved
// filter/repeater control path.
//
// The method already exists at src/services/filter-service.ts:91.
// These tests confirm the interaction shape without hitting BC.

import { describe, it, expect, vi } from 'vitest';
import { FilterService, tableNameCandidates } from '../../src/services/filter-service.js';
import { ClosePageOperation } from '../../src/operations/close-page.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { FilterOperation } from '../../src/protocol/types.js';
import { ok, err } from '../../src/core/result.js';
import { ProtocolError } from '../../src/core/errors.js';
import { createNullLogger } from '../../src/core/logger.js';
import type { BCEvent } from '../../src/protocol/types.js';

// Minimal list page context with a repeater but no filc node.
// clearFilters falls back to repeater.controlPath when filterControlPath returns null.
function makeListPageContext(repo: PageContextRepository, pcId: string, formId: string) {
  repo.create(pcId, formId);
  repo.applyToPage(pcId, [{
    type: 'FormCreated',
    formId,
    isReload: false,
    controlTree: {
      t: 'lf', ServerId: formId, PageType: 1, Caption: 'Customer List',
      Children: [{
        t: 'rc',
        Columns: [
          { t: 'rcc', Caption: 'No.', ColumnBinder: { Name: 'c1' }, ColumnBinderPath: '18.1' },
          { t: 'rcc', Caption: 'Name', ColumnBinder: { Name: 'c2' }, ColumnBinderPath: '18.2' },
        ],
      }],
    },
  } as BCEvent]);
}

// Card page context — has no repeater, so clearFilters must return an error.
function makeCardPageContext(repo: PageContextRepository, pcId: string, formId: string) {
  repo.create(pcId, formId);
  repo.applyToPage(pcId, [{
    type: 'FormCreated',
    formId,
    isReload: false,
    controlTree: {
      t: 'lf', ServerId: formId, PageType: 2, Caption: 'Customer Card',
      Children: [
        { t: 'sc', Caption: 'Name', ColumnBinder: { Name: 'c1' }, Editable: true, Visible: true },
      ],
    },
  } as BCEvent]);
}

function makeSession(invokeResult: unknown = ok([] as BCEvent[])) {
  return {
    invoke: vi.fn(async (..._args: unknown[]) => invokeResult),
  };
}

describe('FilterService.clearFilters — interaction shape', () => {
  it('sends a Filter interaction with filterOperation === FilterOperation.Reset (3)', async () => {
    const repo = new PageContextRepository();
    makeListPageContext(repo, 'pc:1', 'F1');
    const session = makeSession();
    const service = new FilterService(session as any, repo, createNullLogger());

    const result = await service.clearFilters('pc:1');

    expect(result.ok).toBe(true);
    expect(session.invoke).toHaveBeenCalledOnce();

    const interaction = session.invoke.mock.calls[0]![0] as any;
    expect(interaction.type).toBe('Filter');
    expect(interaction.filterOperation).toBe(FilterOperation.Reset);
    expect(interaction.filterOperation).toBe(3);
  });

  it('sends the Filter with the correct formId', async () => {
    const repo = new PageContextRepository();
    makeListPageContext(repo, 'pc:1', 'FormABC');
    const session = makeSession();
    const service = new FilterService(session as any, repo, createNullLogger());

    await service.clearFilters('pc:1');

    const interaction = session.invoke.mock.calls[0]![0] as any;
    expect(interaction.formId).toBe('FormABC');
  });

  it('does NOT set filterColumnId or filterValue on the Reset interaction', async () => {
    const repo = new PageContextRepository();
    makeListPageContext(repo, 'pc:1', 'F1');
    const session = makeSession();
    const service = new FilterService(session as any, repo, createNullLogger());

    await service.clearFilters('pc:1');

    const interaction = session.invoke.mock.calls[0]![0] as any;
    // Reset does not need a column or value — only the operation flag
    expect(interaction.filterColumnId).toBeUndefined();
    expect(interaction.filterValue).toBeUndefined();
  });

  it('returns err when pageContextId is unknown', async () => {
    const repo = new PageContextRepository();
    const session = makeSession();
    const service = new FilterService(session as any, repo, createNullLogger());

    const result = await service.clearFilters('nonexistent');

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toContain('nonexistent');
    }
    expect(session.invoke).not.toHaveBeenCalled();
  });

  it('returns err for a card page that has no repeater', async () => {
    const repo = new PageContextRepository();
    makeCardPageContext(repo, 'pc:card', 'Fcard');
    const session = makeSession();
    const service = new FilterService(session as any, repo, createNullLogger());

    const result = await service.clearFilters('pc:card');

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('INPUT_VALIDATION_ERROR');
    }
    expect(session.invoke).not.toHaveBeenCalled();
  });

  it('propagates session.invoke error', async () => {
    const repo = new PageContextRepository();
    makeListPageContext(repo, 'pc:1', 'F1');
    const session = makeSession(err(new ProtocolError('network failure')));
    const service = new FilterService(session as any, repo, createNullLogger());

    const result = await service.clearFilters('pc:1');

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toContain('network failure');
    }
  });
});

// #57: BC keeps a filter that is active when the page closes for the rest of the session and
// applies it to the page's UserFilter on reopen, where Reset does not remove it (live
// cronus291, page 143). clearFilters therefore clears UserFilter and re-executes the filter
// control, so the session stores empty filters too.
describe('FilterService.clearFilters with a filter control (#57)', () => {
  function makeFilteredList(repo: PageContextRepository) {
    repo.create('pc:list', 'L1');
    repo.applyToPage('pc:list', [{
      type: 'FormCreated', formId: 'L1', isReload: false,
      controlTree: {
        t: 'lf', ServerId: 'L1', PageType: 1, Caption: 'Posted Sales Invoices',
        Children: [
          { t: 'gc', Children: [] },
          { t: 'gc', Children: [] },
          { t: 'filc', Children: [] },
          { t: 'rc', Columns: [{ t: 'rcc', Caption: 'No.', ColumnBinder: { Name: 'c1' }, ColumnBinderPath: '112_Sales Invoice Header.3' }] },
        ],
      },
    } as BCEvent]);
  }

  it('sends Reset, Execute(UserFilter "") on the form, then Execute on the filter control', async () => {
    const repo = new PageContextRepository();
    makeFilteredList(repo);
    const session = makeSession();
    await new FilterService(session as any, repo, createNullLogger()).clearFilters('pc:list');
    expect(session.invoke.mock.calls.map(c => c[0])).toMatchObject([
      { type: 'Filter', formId: 'L1', controlPath: 'server:c[2]', filterOperation: FilterOperation.Reset },
      { type: 'Filter', formId: 'L1', controlPath: 'server:', filterOperation: FilterOperation.Execute, userFilter: '' },
      { type: 'Filter', formId: 'L1', controlPath: 'server:c[2]', filterOperation: FilterOperation.Execute, filterColumnId: '', filterValue: '' },
    ]);
  });

  it('refuses an empty filter value and sends nothing (BC ignores it)', async () => {
    const repo = new PageContextRepository();
    makeFilteredList(repo);
    const session = makeSession();
    const result = await new FilterService(session as any, repo, createNullLogger()).applyFilters('pc:list', [{ column: 'No.', value: '' }]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toContain('clearFilters');
    expect(session.invoke).not.toHaveBeenCalled();
  });

  // BC 23.3 (live, Customer list 22): AddLine inserts the line but leaves
  // its value control empty and the rows unfiltered; SaveValue on that control filters them.
  const insertedLine = (value: string): BCEvent => ({
    type: 'ControlInserted', formId: 'L1', refFormId: 'L1', controlPath: 'server:c[2]', index: 2,
    control: { t: 'flc', Children: [{ t: 'sec', StringValue: 'No.' }, { t: 'fvc', Caption: 'No.', StringValue: value }] },
  });
  const valueEcho = (value: string): BCEvent => ({
    type: 'PropertyChanged', formId: 'L1', refFormId: 'L1', controlPath: 'server:c[2]/c[2]/c[1]',
    changes: { ResolvedFilterValue: value, UserTypedFilterValue: value, StringValue: value, ObjectValue: value },
  });

  it('writes the value into the new filter line when AddLine leaves it empty (BC 23.3)', async () => {
    const repo = new PageContextRepository();
    makeFilteredList(repo);
    const session = makeSession();
    session.invoke
      .mockResolvedValueOnce(ok([insertedLine('')]))
      .mockResolvedValueOnce(ok([valueEcho('103293')]));
    const result = await new FilterService(session as any, repo, createNullLogger()).applyFilters('pc:list', [{ column: 'No.', value: '103293' }]);
    expect(result.ok).toBe(true);
    expect(session.invoke.mock.calls.map(c => c[0])).toMatchObject([
      { type: 'Filter', formId: 'L1', controlPath: 'server:c[2]', filterOperation: FilterOperation.AddLine, filterValue: '103293' },
      { type: 'SaveValue', formId: 'L1', controlPath: 'server:c[2]/c[2]/c[1]', newValue: '103293' },
    ]);
  });

  it('sends only AddLine when BC set the value (in the insert or a PropertyChanged)', async () => {
    for (const events of [[insertedLine('103293')], [insertedLine(''), valueEcho('103293')]]) {
      const repo = new PageContextRepository();
      makeFilteredList(repo);
      const session = makeSession(ok(events));
      const result = await new FilterService(session as any, repo, createNullLogger()).applyFilters('pc:list', [{ column: 'No.', value: '103293' }]);
      expect(result.ok).toBe(true);
      expect(session.invoke).toHaveBeenCalledOnce();
    }
  });

  it('fails when BC does not take the value on SaveValue either', async () => {
    const repo = new PageContextRepository();
    makeFilteredList(repo);
    const session = makeSession();
    session.invoke
      .mockResolvedValueOnce(ok([insertedLine('')]))
      .mockResolvedValueOnce(ok([]));
    const result = await new FilterService(session as any, repo, createNullLogger()).applyFilters('pc:list', [{ column: 'No.', value: '103293' }]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toContain('unfiltered');
  });

  // An empty line for the column already on the page (left by a call that failed after its
  // AddLine): BC 23.3 answers the next AddLine with no change at all and filters nothing.
  it('fails, pointing at clearFilters, when AddLine inserts no filter line', async () => {
    const repo = new PageContextRepository();
    makeFilteredList(repo);
    const session = makeSession(ok([]));
    const result = await new FilterService(session as any, repo, createNullLogger()).applyFilters('pc:list', [{ column: 'No.', value: '103293' }]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toContain('clearFilters: true');
    expect(session.invoke).toHaveBeenCalledOnce();
  });

  // Option and Boolean columns get a selection control (fsec) instead of an fvc. Live BC 23.3,
  // page 9174 "Object Type": SaveValue 'Table' echoes StringValue 'Table' (ObjectValue 1,
  // SelectedIndexes [1]); 'Table|Page' echoes the ordinals '1|8'. Item list "Cost is
  // Adjusted" (Boolean) has the same fsec with items '', No, Yes.
  const insertedSelectionLine: BCEvent = {
    type: 'ControlInserted', formId: 'L1', refFormId: 'L1', controlPath: 'server:c[2]', index: 1,
    control: { t: 'flc', Caption: 'Show results:', StringValue: '', Children: [
      { t: 'sec', StringValue: 'No.', ObjectValue: '1' },
      { t: 'fsec', Caption: 'No.', StringValue: '', ObjectValue: '', MappingHint: 'ADVANCEDFILTER',
        Items: [{ Text: 'TableData', Value: '0' }, { Text: 'Table', Value: '1' }, { Text: 'Page', Value: '8' }],
        CurrentIndex: -1, SelectedIndexes: [] },
    ] },
  };
  const selectionEcho = (value: string, selected: number[]): BCEvent => ({
    type: 'PropertyChanged', formId: 'L1', refFormId: 'L1', controlPath: 'server:c[2]/c[1]/c[1]',
    changes: { SelectedIndexes: selected, StringValue: value, ObjectValue: value },
  });

  it('writes the value into an Option/Boolean filter line (fsec) when AddLine leaves it empty', async () => {
    for (const [value, echo, selected] of [['Table', 'Table', [1]], ['Table|Page', '1|8', [1, 6]]] as const) {
      const repo = new PageContextRepository();
      makeFilteredList(repo);
      const session = makeSession();
      session.invoke
        .mockResolvedValueOnce(ok([insertedSelectionLine]))
        .mockResolvedValueOnce(ok([selectionEcho(echo, [...selected])]));
      const result = await new FilterService(session as any, repo, createNullLogger()).applyFilters('pc:list', [{ column: 'No.', value }]);
      expect(result.ok).toBe(true);
      expect(session.invoke.mock.calls.map(c => c[0])).toMatchObject([
        { type: 'Filter', filterOperation: FilterOperation.AddLine, filterValue: value },
        { type: 'SaveValue', formId: 'L1', controlPath: 'server:c[2]/c[1]/c[1]', newValue: value },
      ]);
    }
  });

  it('fails when the inserted filter line has no value control it recognises', async () => {
    const repo = new PageContextRepository();
    makeFilteredList(repo);
    const session = makeSession(ok([{
      type: 'ControlInserted', formId: 'L1', refFormId: 'L1', controlPath: 'server:c[2]', index: 1,
      control: { t: 'flc', Children: [{ t: 'sec', StringValue: 'No.' }, { t: 'xyz', StringValue: '' }] },
    } as BCEvent]));
    const result = await new FilterService(session as any, repo, createNullLogger()).applyFilters('pc:list', [{ column: 'No.', value: '103293' }]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toContain('no value control');
    expect(session.invoke).toHaveBeenCalledOnce();
  });

  // #65, live cronus29 (BC 29, Payment Terms 4): AddLine on a column that already has a
  // filter line inserts a line with no column and no value control, removes it again
  // (ChildRemoved), and sets the value on the column's existing line instead
  // (FilterLinesController.UpdateTargetFilterExpression replaces the column's expression).
  const unselectedLine: BCEvent = {
    type: 'ControlInserted', formId: 'L1', refFormId: 'L1', controlPath: 'server:c[2]', index: 2,
    control: { t: 'flc', Caption: 'Show results:', StringValue: '', Children: [
      { t: 'sec', StringValue: '', Items: [{ Text: 'No.', Value: '1' }], CurrentIndex: -1 },
    ] },
  };
  const existingLineEcho = (value: string): BCEvent => ({
    type: 'PropertyChanged', formId: 'L1', refFormId: 'L1', controlPath: 'server:c[2]/c[1]/c[1]',
    changes: { ResolvedFilterValue: value, UserTypedFilterValue: value, Editable: true, StringValue: value, ObjectValue: value },
  });

  // Live BC Online 29.x (German), Boolean "Direct Posting": "Ja", then "true". The old line goes
  // first, so the new one is removed at the old one's index; nothing filters the column then.
  it('fails, and forgets the old filter, when BC drops the value that replaces it', async () => {
    const repo = new PageContextRepository();
    makeFilteredList(repo);
    const session = makeSession();
    const boolLine = (index: number, value: string): BCEvent => ({
      type: 'ControlInserted', formId: 'L1', refFormId: 'L1', controlPath: 'server:c[2]', index,
      control: { t: 'flc', Children: [{ t: 'sec', CurrentIndex: 15 }, { t: 'fsec', StringValue: value, Items: [{ Text: '', Value: '' }, { Text: 'Nein', Value: '0' }, { Text: 'Ja', Value: '1' }] }] },
    });
    const removed: BCEvent = { type: 'ControlRemoved', formId: 'L1', refFormId: 'L1', controlPath: 'server:c[2]', index: 1 };
    session.invoke
      .mockResolvedValueOnce(ok([boolLine(1, 'Ja')]))
      .mockResolvedValueOnce(ok([boolLine(2, 'true'), removed, removed]));
    const filters = new FilterService(session as any, repo, createNullLogger());
    expect((await filters.applyFilters('pc:list', [{ column: 'No.', value: 'Ja' }])).ok).toBe(true);
    const second = await filters.applyFilters('pc:list', [{ column: 'No.', value: 'true' }]);
    expect(second).toMatchObject({ ok: false, error: { code: 'INPUT_VALIDATION_ERROR', message: expect.stringContaining("'Nein', 'Ja'") } });
    expect(filters.activeFilters('pc:list')).toEqual([]);
  });

  it('only the old line removed: the new one took its place and the filter stands', async () => {
    const repo = new PageContextRepository();
    makeFilteredList(repo);
    const removed: BCEvent = { type: 'ControlRemoved', formId: 'L1', refFormId: 'L1', controlPath: 'server:c[2]', index: 1 };
    const session = makeSession(ok([insertedLine('A'), removed]));
    expect((await new FilterService(session as any, repo, createNullLogger()).applyFilters('pc:list', [{ column: 'No.', value: 'A' }])).ok).toBe(true);
  });

  it('a second filter on a filtered column replaces it on the existing line (#65)', async () => {
    const repo = new PageContextRepository();
    makeFilteredList(repo);
    const session = makeSession();
    session.invoke
      .mockResolvedValueOnce(ok([{ ...insertedLine('COD'), index: 1 } as BCEvent]))
      .mockResolvedValueOnce(ok([unselectedLine, existingLineEcho('CM')]));
    const filters = new FilterService(session as any, repo, createNullLogger());
    expect((await filters.applyFilters('pc:list', [{ column: 'No.', value: 'COD' }])).ok).toBe(true);
    const second = await filters.applyFilters('pc:list', [{ column: 'no.', value: 'CM' }]);
    expect(second.ok).toBe(true);
    expect(session.invoke).toHaveBeenCalledTimes(2);
    expect(filters.activeFilters('pc:list')).toEqual([{ column: 'no.', value: 'CM' }]);
  });

  it('the same filter again on a filtered column is a success with nothing echoed (#65)', async () => {
    const repo = new PageContextRepository();
    makeFilteredList(repo);
    const session = makeSession();
    session.invoke
      .mockResolvedValueOnce(ok([{ ...insertedLine('COD'), index: 1 } as BCEvent]))
      .mockResolvedValueOnce(ok([unselectedLine]));
    const filters = new FilterService(session as any, repo, createNullLogger());
    expect((await filters.applyFilters('pc:list', [{ column: 'No.', value: 'COD' }])).ok).toBe(true);
    expect((await filters.applyFilters('pc:list', [{ column: 'No.', value: 'COD' }])).ok).toBe(true);
    expect(filters.activeFilters('pc:list')).toEqual([{ column: 'No.', value: 'COD' }]);
  });

  it('bc_close_page clears the filters this session added before closing', async () => {
    const repo = new PageContextRepository();
    makeFilteredList(repo);
    const session = makeSession();
    const filters = new FilterService(session as any, repo, createNullLogger());
    const closePage = vi.fn(async () => ok({ events: [] as BCEvent[] }));
    const close = new ClosePageOperation({ closePage } as never, repo, filters);

    await close.execute({ pageContextId: 'pc:list' });
    expect(session.invoke).not.toHaveBeenCalled(); // never filtered: nothing to clear

    session.invoke.mockResolvedValueOnce(ok([insertedLine('103293')]));
    expect((await filters.applyFilters('pc:list', [{ column: 'No.', value: '103293' }])).ok).toBe(true);
    session.invoke.mockClear();
    await close.execute({ pageContextId: 'pc:list' });
    expect(session.invoke.mock.calls.map(c => (c[0] as any).filterOperation)).toEqual([
      FilterOperation.Reset, FilterOperation.Execute, FilterOperation.Execute,
    ]);
    expect(closePage).toHaveBeenCalledTimes(2);
    expect(filters.hasFilters('pc:list')).toBe(false);
  });
});

// Live BC Online 29.2 (lists opened by a lookup or AssistEdit, 3 of 3): a list that is a dialog takes
// the filter line without running it, so every row stays. Execute with UserFilter on the form filters.
describe('FilterService.applyFilters on a list that opened as a dialog', () => {
  const COLUMNS = [
    { Id: "112_Sales Invoice Header.3", Caption: 'No.', source: { field: 'No.' } },
    { Id: "112_Sales Invoice Header.79", Caption: 'Navn', source: { field: "Sell-to Cust's Name" } },
  ];
  function setup(opts: { isModal?: boolean; columns?: Array<{ Id: string; Caption: string; source?: { field: string } }>; hasFilters?: boolean; query?: string } = {}) {
    const repo = new PageContextRepository();
    repo.create('pc:list', 'L1', { isModal: opts.isModal ?? true });
    repo.applyToPage('pc:list', [{
      type: 'FormCreated', formId: 'L1', isReload: false,
      controlTree: {
        t: 'lf', ServerId: 'L1', PageType: 1, Caption: 'Invoices', ...(opts.hasFilters ? { HasFiltersApplied: true } : {}), Query: opts.query,
        Children: [
          { t: 'filc', FilterColumns: opts.columns ?? COLUMNS, Children: [] },
          { t: 'rc', Columns: (opts.columns ?? COLUMNS).map((c, i) => ({ t: 'rcc', Caption: c.Caption, ColumnBinder: { Name: `c${i}` }, ColumnBinderPath: c.Id })) },
        ],
      },
    } as BCEvent]);
    const session = makeSession();
    return { session, service: new FilterService(session as any, repo, createNullLogger()) };
  }
  const line = (value: string): BCEvent => ({
    type: 'ControlInserted', formId: 'L1', refFormId: 'L1', controlPath: 'server:c[0]', index: 0,
    control: { t: 'flc', Children: [{ t: 'sec' }, { t: 'fvc', StringValue: value }] },
  });
  const filtered = (column: number): BCEvent[] => [
    { type: 'DataLoaded', formId: 'L1', refFormId: 'L1', controlPath: 'server:c[1]', currentRowOnly: false, rows: [] } as unknown as BCEvent,
    { type: 'PropertyChanged', formId: 'L1', refFormId: 'L1', controlPath: `server:c[1]/co[${column}]`, changes: { IsFiltered: true } },
  ];
  const executes = (session: ReturnType<typeof makeSession>) =>
    session.invoke.mock.calls.map(c => c[0] as any).filter(i => i.filterOperation === FilterOperation.Execute);

  it('runs the filter on the form, by AL names, keeping the filters of earlier calls', async () => {
    const { session, service } = setup();
    session.invoke.mockResolvedValueOnce(ok([line('103')])).mockResolvedValueOnce(ok(filtered(0)))
      .mockResolvedValueOnce(ok([line("O'Neil")])).mockResolvedValueOnce(ok(filtered(1)));
    expect((await service.applyFilters('pc:list', [{ column: 'No.', value: '103' }])).ok).toBe(true);
    expect((await service.applyFilters('pc:list', [{ column: 'Navn', value: "O'Neil" }])).ok).toBe(true);
    expect(executes(session)).toMatchObject([
      { formId: 'L1', controlPath: 'server:', userFilter: "'Sales Invoice Header'.'No.' IS '103'" },
      { formId: 'L1', controlPath: 'server:', userFilter: "'Sales Invoice Header'.'No.' IS '103' AND 'Sales Invoice Header'.'Sell-to Cust''s Name' IS 'O''Neil'" },
    ]);
  });

  it('replaces the filter of the same column', async () => {
    const { session, service } = setup();
    session.invoke.mockResolvedValueOnce(ok([line('103')])).mockResolvedValueOnce(ok(filtered(0)))
      .mockResolvedValueOnce(ok([line('104')])).mockResolvedValueOnce(ok(filtered(0)));
    await service.applyFilters('pc:list', [{ column: 'No.', value: '103' }]);
    expect((await service.applyFilters('pc:list', [{ column: 'No.', value: '104' }])).ok).toBe(true);
    expect(executes(session)[1].userFilter).toBe("'Sales Invoice Header'.'No.' IS '104'");
  });

  // Live: ids "1381_Customer Templ.1", "308_No Series.1"; BC takes only the name with its dots.
  describe('on a table whose name holds a dot', () => {
    const columns = [{ Id: '1381_Customer Xyz Templ.1', Caption: 'No.', source: { field: 'Code' } }, { Id: '1381_Customer Xyz Templ.2', Caption: 'Navn', source: { field: 'Name' } }];
    const refuses = (text: string) => err(new ProtocolError(`JSON-RPC error: {"code":-32000,"message":"${text}"}`));
    const dialog = (accepts: string, value = refuses('An error has occurred')) => {
      const s = setup({ columns });
      s.session.invoke.mockImplementation(async (i: any) => {
        if (i.filterOperation !== FilterOperation.Execute) return ok([line('x')]);
        const table = /^'(.+?)'/.exec(i.userFilter)![1]!;
        if (table !== accepts) return refuses(`Table ${table.replace(/\./g, '')} is not the current table for the page.`);
        return i.userFilter.includes('bad') ? value : ok([...filtered(0), ...filtered(1)]);
      });
      return s;
    };

    it('finds the name once and keeps it', async () => {
      const { session, service } = dialog('Customer Xyz. Templ.');
      expect((await service.applyFilters('pc:list', [{ column: 'No.', value: 'A' }])).ok).toBe(true);
      const tried = executes(session).length;
      expect((await service.applyFilters('pc:list', [{ column: 'Navn', value: 'B' }])).ok).toBe(true);
      expect(executes(session)).toHaveLength(tried + 1);
      expect(executes(session).at(-1).userFilter).toBe("'Customer Xyz. Templ.'.'Code' IS 'A' AND 'Customer Xyz. Templ.'.'Name' IS 'B'");
    });

    it('calls a value BC refuses the caller\'s input, and tries no other name for it', async () => {
      const { session, service } = dialog('Customer Xyz Templ.');
      const result = await service.applyFilters('pc:list', [{ column: 'No.', value: 'bad' }]);
      expect(result).toMatchObject({ ok: false, error: { code: 'INPUT_VALIDATION_ERROR' } });
      expect(executes(session)).toHaveLength(1);
    });

    it('fails when BC takes no name, and passes on a lost session', async () => {
      const none = dialog('Something else');
      expect(await none.service.applyFilters('pc:list', [{ column: 'No.', value: 'A' }])).toMatchObject({ ok: false, error: { code: 'PROTOCOL_ERROR' } });
      const lost = setup({ columns });
      lost.session.invoke.mockResolvedValueOnce(ok([line('A')])).mockResolvedValueOnce(err(new ProtocolError('Session is dead')));
      expect(await lost.service.applyFilters('pc:list', [{ column: 'No.', value: 'A' }])).toMatchObject({ ok: false, error: { message: 'Session is dead' } });
    });

    it('tries the usual abbreviations first', () => {
      expect(tableNameCandidates('Customer Templ')[0]).toBe('Customer Templ.');
      expect(tableNameCandidates('Cust Ledger Entry')[0]).toBe('Cust. Ledger Entry');
      expect(tableNameCandidates('Sales CrMemo Header')[0]).toBe('Sales Cr.Memo Header');
      expect(tableNameCandidates('Sales Invoice Header')[0]).toBe('Sales Invoice Header');
      expect(tableNameCandidates('Item')).toEqual(['Item', 'Item.']);
    });
  });

  // Live: "Apply Customer Entries" on a credit memo opens with the customer's number. Without it the
  // list offered the entries of other customers.
  describe('that opened with a filter of its own', () => {
    const columns = [{ Id: '21_Cust Ledger Entry.3', Caption: 'Customer No.', source: { field: 'Customer No.' } }, { Id: '21_Cust Ledger Entry.5', Caption: 'Document Type', source: { field: 'Document Type' } }];
    const own = "'Cust. Ledger Entry'.'Customer No.' IS 'C00010' AND 'Cust. Ledger Entry'.Open IS 'Yes'";
    const open = () => setup({ columns, hasFilters: true, query: `page=232&filter=${encodeURIComponent(own)}` });

    it('keeps it beside the caller\'s, and takes the table name from it', async () => {
      const { session, service } = open();
      session.invoke.mockResolvedValueOnce(ok([line('Invoice')])).mockResolvedValueOnce(ok(filtered(1)));
      expect((await service.applyFilters('pc:list', [{ column: 'Document Type', value: 'Invoice' }])).ok).toBe(true);
      expect(executes(session).map(e => e.userFilter)).toEqual([`${own} AND 'Cust. Ledger Entry'.'Document Type' IS 'Invoice'`]);
    });

    it('sets it again on clearFilters', async () => {
      const { session, service } = open();
      expect((await service.clearFilters('pc:list')).ok).toBe(true);
      expect(executes(session).find(e => e.controlPath === 'server:').userFilter).toBe(own);
    });

    it('refuses a filter on its own column', async () => {
      const { session, service } = open();
      session.invoke.mockResolvedValueOnce(ok([line('10000')]));
      expect(await service.applyFilters('pc:list', [{ column: 'Customer No.', value: '10000' }])).toMatchObject({ ok: false, error: { code: 'INPUT_VALIDATION_ERROR', message: expect.stringContaining('C00010') } });
      expect(executes(session)).toEqual([]);
    });

    it('tries again after a call BC refused, though the value is in the line already', async () => {
      const { session, service } = open();
      session.invoke.mockResolvedValueOnce(ok([line('Foo')])).mockResolvedValueOnce(err(new ProtocolError('JSON-RPC error: {"message":"An error has occurred"}')));
      await service.applyFilters('pc:list', [{ column: 'Document Type', value: 'Foo' }]);
      session.invoke.mockResolvedValueOnce(ok([line('Foo')])).mockResolvedValueOnce(ok(filtered(1)));
      await service.applyFilters('pc:list', [{ column: 'Document Type', value: 'Foo' }]);
      expect(executes(session)).toHaveLength(2);
    });
  });

  it('fails, and lists no filter, when BC refuses it or still does not filter', async () => {
    for (const answer of [ok([] as BCEvent[]), err(new ProtocolError('FormActivatorException'))]) {
      const { session, service } = setup();
      session.invoke.mockResolvedValueOnce(ok([line('103')])).mockResolvedValueOnce(answer);
      const result = await service.applyFilters('pc:list', [{ column: 'No.', value: '103' }]);
      expect(result.ok).toBe(false);
      expect(service.activeFilters('pc:list')).toEqual([]);
    }
  });

  it('refuses rather than drop a filter the dialog opened with, or guess a field name', async () => {
    for (const opts of [{ hasFilters: true }, { columns: [{ Id: COLUMNS[0]!.Id, Caption: 'No.' }] }]) {
      const { session, service } = setup(opts);
      session.invoke.mockResolvedValueOnce(ok([line('103')]));
      expect((await service.applyFilters('pc:list', [{ column: 'No.', value: '103' }])).ok).toBe(false);
      expect(executes(session)).toEqual([]);
    }
  });

  it('sends nothing more when the filter line did filter, or the list is an ordinary page', async () => {
    const dialog = setup();
    dialog.session.invoke.mockResolvedValueOnce(ok([line('103'), ...filtered(0)]));
    expect((await dialog.service.applyFilters('pc:list', [{ column: 'No.', value: '103' }])).ok).toBe(true);
    expect(dialog.session.invoke).toHaveBeenCalledTimes(1);
    const page = setup({ isModal: false });
    page.session.invoke.mockResolvedValueOnce(ok([line('103')]));
    expect((await page.service.applyFilters('pc:list', [{ column: 'No.', value: '103' }])).ok).toBe(true);
    expect(page.session.invoke).toHaveBeenCalledTimes(1);
  });
});
