// What a failed bc_write_data still has to say (live BC Online 29.2, SignInTest sandbox, 2027-01-02):
// a rejected "Credit Limit ($)" beside a City that opened the "ZIP Codes" dialog answered with the
// validation error alone, and the next bc_open_page lost the session over the unseen dialog; and a
// vendor "Name" that BC saved was answered with the pending error of "Payment Terms Code".
import { describe, it, expect, vi } from 'vitest';
import { DataService } from '../../src/services/data-service.js';
import { WriteDataOperation } from '../../src/operations/write-data.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { toBcErrorBody } from '../../src/mcp/error-envelope.js';
import { bcErrorToHttp } from '../../src/api/middleware.js';
import { RespondDialogOperation } from '../../src/operations/respond-dialog.js';
import { ok } from '../../src/core/result.js';
import type { BCEvent } from '../../src/protocol/types.js';

const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const NAMES = ['Address', 'Credit Limit ($)', 'City', 'Name'];
const path = (name: string) => `server:c[${NAMES.indexOf(name)}]`;
const change = (controlPath: string, changes: Record<string, unknown>) => ({ type: 'PropertyChanged', formId: 'F1', refFormId: 'F1', controlPath, changes }) as BCEvent;
const echo = (name: string, value: string) => change(path(name), { StringValue: value });
/** One rejected value as BC reports it: the same item on the form and on the field. */
const rejects = (name: string, id = 1) => ['server:', path(name)].map(p => change(p, {
  ValidationResults: [{ Id: id, Severity: 'Error', Description: `${name} is wrong`, OriginatingControl: { formId: 'F1', controlPath: path(name) } }],
}));
const zipCodes = { type: 'DialogOpened', formId: 'D1', controlTree: { t: 'lf', ServerId: 'D1', PageType: 1, Caption: 'ZIP Codes', Children: [{ t: 'ac', Caption: 'OK', SystemAction: 330 }] } } as BCEvent;
const errorDialog = { type: 'DialogOpened', formId: 'E1', controlTree: { t: 'lmd', ServerId: 'E1', MappingHint: 'ErrorDialog', Message: 'No way' } } as BCEvent;

function setup(answers: Record<string, BCEvent[]>, held: string[] = []) {
  const repo = new PageContextRepository();
  repo.create('pc', 'F1');
  repo.applyToPage('pc', [{ type: 'FormCreated', formId: 'F1', isReload: false, controlTree: {
    t: 'lf', ServerId: 'F1', PageType: 0, Children: NAMES.map(n => ({ t: 'sc', Caption: n, Editable: true, StringValue: '' })) } } as BCEvent]);
  let pending = held.map(n => ({ formId: 'F1', controlPath: path(n) }));
  const invoke = vi.fn(async (i: { type: string; controlPath: string }) => {
    const name = NAMES.find(n => path(n) === i.controlPath);
    const events = (name && answers[name]) || [];
    if (events.some(e => e.type === 'PropertyChanged' && e.changes['ValidationResults'])) pending = [{ formId: 'F1', controlPath: 'server:c[1]' }];
    return ok(events);
  });
  const session = { invoke, validationErrorsOn: () => pending };
  const op = new WriteDataOperation(new DataService(session as never, repo, logger as never), repo);
  return { repo, invoke, write: (fields: Record<string, string>) => op.execute({ pageContextId: 'pc', fields }) };
}

describe('bc_write_data: a rejected field beside others', () => {
  const answers = { Address: [echo('Address', 'Street 1')], 'Credit Limit ($)': [echo('Credit Limit ($)', 'abc'), ...rejects('Credit Limit ($)')], City: [zipCodes] };
  const fields = { Address: 'Street 1', 'Credit Limit ($)': 'abc', City: 'Atlanta', Name: 'X' };

  it('names the open dialog and what became of every field', async () => {
    const { repo, write, invoke } = setup(answers);
    const r = await write(fields);
    if (r.ok) throw new Error('expected the validation error');
    const body = toBcErrorBody('bc_write_data', r.error);
    expect(body.error).toMatchObject({ code: 'VALIDATION_ERROR', message: 'Credit Limit ($) is wrong', details: {
      fieldErrors: [{ field: 'Credit Limit ($)' }],
      requiresDialogResponse: true,
      dialogsOpened: [{ formId: 'D1', title: 'ZIP Codes' }],
      results: [
        { fieldName: 'Address', status: 'notSaved' },
        { fieldName: 'Credit Limit ($)', status: 'rejected', success: false, error: 'Credit Limit ($) is wrong' },
        { fieldName: 'City', status: 'awaitingDialog' },
        { fieldName: 'Name', status: 'notSent' },
      ],
    } });
    expect(body.nextSteps[0]).toContain('bc_respond_dialog');
    // Nothing went out under the dialog, and the dialog can be addressed.
    expect(invoke).toHaveBeenCalledTimes(3);
    const dialogs = r.error.details!.dialogsOpened as Array<{ pageContextId: string }>;
    expect(repo.get(dialogs[0]!.pageContextId)?.rootFormId).toBe('D1');
    expect(bcErrorToHttp(r.error).body).toMatchObject({ details: { dialogsOpened: [{ formId: 'D1' }] } });
    // No internals: raw events and control paths stay out.
    expect(JSON.stringify(r.error.details!.results)).not.toMatch(/events|controlPath/);
  });

  it('adds no dialog and no dialog step when none is open', async () => {
    const r = await setup({ ...answers, City: [echo('City', 'Atlanta')] }).write({ 'Credit Limit ($)': 'abc' });
    if (r.ok) throw new Error('expected the validation error');
    expect(r.error.details).toEqual({ results: [expect.objectContaining({ status: 'rejected' })] });
    expect(toBcErrorBody('bc_write_data', r.error).nextSteps).toHaveLength(1);
  });

  it('says which fields were not sent, and not saved, when an error dialog stops the call', async () => {
    const r = await setup({ Address: [echo('Address', 'A')], City: [errorDialog] }).write({ Address: 'A', City: 'B', Name: 'C' });
    if (r.ok) throw new Error('expected the error');
    expect(r.error).toMatchObject({ code: 'BUSINESS_ERROR', details: { results: [
      { fieldName: 'Address', status: 'notSaved', warning: expect.stringContaining('stopped the call') },
      { fieldName: 'City', status: 'rejected', error: 'No way' },
      { fieldName: 'Name', status: 'notSent' },
    ] } });
    expect(r.error.details).not.toHaveProperty('dialogsOpened');
  });
});

describe('bc_write_data: a dialog before the field that asks BC to save', () => {
  const answers = { Address: [echo('Address', 'A')], City: [zipCodes] };
  it('says the values before it are not saved, when that field was not sent', async () => {
    const r = await setup(answers).write({ Address: 'A', City: 'B', Name: 'C' });
    expect(r).toMatchObject({ ok: true, value: { allSucceeded: false, results: [
      { fieldName: 'Address', status: 'notSaved', warning: expect.stringContaining('dialog') },
      { fieldName: 'City', status: 'awaitingDialog' },
      { fieldName: 'Name', status: 'notSent' },
    ] } });
  });

  it('confirms them when the field that opened the dialog was the last', async () => {
    const r = await setup(answers).write({ Address: 'A', City: 'B' });
    expect(r).toMatchObject({ ok: true, value: { results: [{ status: 'confirmed' }, { status: 'awaitingDialog' }] } });
  });
});

describe('bc_respond_dialog: a field held a rejected value before the answer', () => {
  const answer = (events: BCEvent[], held: string[]) => {
    const repo = setup({}).repo;
    const session = {
      invoke: vi.fn(async () => ok(events)), openFormIds: new Set(['F1', 'D1']), modalStackSnapshot: () => ['D1'],
      validationErrorsOn: () => held.map(n => ({ formId: 'F1', controlPath: path(n) })),
    };
    return new RespondDialogOperation(session as never, repo, { capture: async () => ({ downloads: [], externalUris: [] }) } as never)
      .execute({ pageContextId: 'pc', dialogFormId: 'D1', response: 'no' });
  };
  const closed = { type: 'PropertyChanged', formId: 'D1', refFormId: 'D1', controlPath: 'server:', changes: { State: 0 } } as BCEvent;

  it('is no failure of an answer that closed the dialog', async () => {
    expect(await answer([closed, ...rejects('City')], ['City'])).toMatchObject({ ok: true, value: { closed: true } });
  });

  it('fails on a new error, and when the dialog stayed open', async () => {
    expect(await answer([closed, ...rejects('City')], ['Name'])).toMatchObject({ ok: false, error: { code: 'VALIDATION_ERROR' } });
    expect(await answer(rejects('City'), ['City'])).toMatchObject({ ok: false, error: { code: 'VALIDATION_ERROR' } });
  });
});

describe('bc_write_data: another field held a rejected value before the call', () => {
  it('answers with the written field, whatever Id BC gives the re-sent error', async () => {
    const r = await setup({ Name: [echo('Name', 'New'), ...rejects('Credit Limit ($)', 3706)] }, ['Credit Limit ($)']).write({ Name: 'New' });
    expect(r).toMatchObject({ ok: true, value: { allSucceeded: false, results: [{ fieldName: 'Name', status: 'notSaved', newValue: 'New' }] } });
  });

  it('still fails when that field is the one written, or when the error is new', async () => {
    const again = await setup({ 'Credit Limit ($)': rejects('Credit Limit ($)') }, ['Credit Limit ($)']).write({ 'Credit Limit ($)': 'abd' });
    expect(again).toMatchObject({ ok: false, error: { code: 'VALIDATION_ERROR' } });
    const other = await setup({ Name: rejects('City') }, ['Credit Limit ($)']).write({ Name: 'New' });
    expect(other).toMatchObject({ ok: false, error: { code: 'VALIDATION_ERROR', message: 'City is wrong' } });
  });
});
