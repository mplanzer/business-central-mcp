// tests/unit/fields-beside-list.test.ts
//
// BC sends the fields beside a list (live BC Online 29.2: page 39 "Batch Name", the totals under the
// Sales Order 42 lines, page 344 "Document No."), but a section with a list returned only its rows.
// Columns the page hides came along in the rows (page 9816 `..._cControl...`).
import { describe, it, expect, vi } from 'vitest';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { DataService } from '../../src/services/data-service.js';
import { ReadDataOperation } from '../../src/operations/read-data.js';
import { buildSection } from '../../src/protocol/section-dto.js';
import { ok } from '../../src/core/result.js';
import { ReadDataOutputSchema } from '../../src/mcp/schemas.js';
import type { BCEvent, BCInteraction } from '../../src/protocol/types.js';

const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const done = { type: 'InvokeCompleted', sequenceNumber: 1, completedInteractions: [] } as BCEvent;
const column = (Caption: string | undefined, name: string, more = {}) => ({ t: 'rcc', ...(Caption ? { Caption } : {}), ColumnBinder: { Name: name }, ...more });

function setup(besideList = true) {
  const repo = new PageContextRepository();
  repo.create('pc:1', 'F1');
  repo.applyToPage('pc:1', [
    { type: 'FormCreated', formId: 'F1', isReload: false, controlTree: { t: 'lf', ServerId: 'F1', PageType: 1, Caption: 'Journal', Children: [
      { t: 'rc', Columns: [column('No.', 'No'), column('Amount', 'Am'), column(undefined, 'x_cControl', { Visible: false }), column('Shortcut', 'Sc', { Visible: false })],
        Children: [{ t: 'sc', Caption: 'Document No.', ColumnBinder: { Name: 'Doc' } }] },
      { t: 'filc', Children: [{ t: 'flc', Children: [{ t: 'sec', Caption: 'Filter column', StringValue: 'No.' }] }] },
      ...(besideList ? [{ t: 'gc', Caption: 'Options', Children: [
        { t: 'sc', Caption: 'Batch Name', DesignName: 'CurrentJnlBatchName', StringValue: 'DAILY' },
        { t: 'sc', Caption: 'Document No.', DesignName: 'DocNoFilter' },
        { t: 'dc', Caption: 'Balance', Editable: false, StringValue: '0.00' },
        { t: 'dc', Caption: 'Total Debit', Editable: false, Visible: false, StringValue: '5.00' },
        { t: 'sc', Caption: 'Amount', Editable: false, Visible: false },
        { t: 'ssc', Caption: ' ', DesignName: 'Control13', Editable: false },
      ] }] : []),
    ] } } as BCEvent,
    { type: 'DataLoaded', formId: 'F1', controlPath: 'server:c[0]', currentRowOnly: false, rows: [
      { DataRowInserted: [0, { bookmark: 'B1', cells: { No: { stringValue: '1' }, Am: { stringValue: '7' }, x_cControl: { stringValue: 'z' }, Sc: { stringValue: 'S' } } }] },
      { DataRowInserted: [1, { bookmark: 'DraftRecord1', cells: { x_cControl: { stringValue: 'z' } } }] },
    ] } as BCEvent,
  ]);
  const sent: BCInteraction[] = [];
  const invoke = vi.fn(async (i: BCInteraction) => { sent.push(i); return ok([done]); });
  const data = new DataService({ invoke, invokeSequence: invoke, validationErrorsOn: () => [] } as never, repo, logger);
  const op = new ReadDataOperation(data, { activeFilters: () => [] } as never, { currentSort: () => null } as never, repo);
  const read = async (columns?: string[], tab?: string) => {
    const r = await op.execute({ pageContextId: 'pc:1', columns, tab });
    if (!r.ok) throw r.error;
    ReadDataOutputSchema.parse(r.value);
    return r.value;
  };
  return { repo, data, read, sent };
}

describe('fields beside a list', () => {
  it('come next to the rows, without columns, filter pane, hidden fields and spacers', async () => {
    const { section } = await setup().read();
    expect(section.fields?.map(f => f.name)).toEqual(['Batch Name', 'Document No.', 'Balance']);
    expect(section.tabs).toBeUndefined();
    expect(section.rows).toHaveLength(2);
  });

  it('a list without any has no fields', async () => {
    expect((await setup(false).read()).section).not.toHaveProperty('fields');
  });

  it('columns selects cells and fields, hidden fields included, and reports only what neither has', async () => {
    const r = await setup().read(['No.', 'Balance', 'Total Debit', 'Nope']);
    expect(r.section.rows![0]!.cells).toEqual({ 'No.': '1' });
    expect(r.section.fields).toMatchObject([{ name: 'Balance' }, { name: 'Total Debit', hidden: true, value: '5.00' }]);
    expect(r.columnsNotFound).toEqual(['Nope']);
    expect((await setup().read(['No.'])).section).not.toHaveProperty('fields');
  });

  it('a hidden field does not come along with the column of the same name', async () => {
    const { section } = await setup().read(['Amount']);
    expect(section.rows![0]!.cells).toEqual({ Amount: '7' });
    expect(section).not.toHaveProperty('fields');
  });

  it('tab stays without effect on a list', async () => {
    expect((await setup().read(undefined, 'General')).section.fields).toHaveLength(3);
  });

  it('is written without a row, also when a column template has the same name', async () => {
    const { data, sent } = setup();
    const r = await data.writeField('pc:1', 'Document No.', '103001');
    expect(r.ok).toBe(true);
    expect(sent.find(i => i.type === 'SaveValue')).toMatchObject({ controlPath: 'server:c[2]/c[1]', newValue: '103001' });
  });
});

describe('columns the page hides', () => {
  it('are left out of the rows unless named', async () => {
    expect((await setup().read()).section.rows![0]!.cells).toEqual({ 'No.': '1', Amount: '7' });
    const named = await setup().read(['Shortcut']);
    expect(named.section.rows![0]!.cells).toEqual({ Shortcut: 'S' });
    expect(named.columnsNotFound).toBeUndefined();
  });

  it('still decide which rows are empty, so rowIndex counts the same rows', () => {
    const { repo } = setup();
    expect(buildSection(repo.get('pc:1')!, 'header')!.rows!.map(r => r.bookmark)).toEqual(['B1', 'DraftRecord1']);
  });
});
