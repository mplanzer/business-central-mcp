import { describe, it, expect, vi } from 'vitest';
import { ExecuteActionOperation } from '../../src/operations/execute-action.js';
import { ok } from '../../src/core/result.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { promptMessage } from '../../src/protocol/mutation-result.js';
import { buildSection } from '../../src/protocol/section-dto.js';
import type { BCEvent } from '../../src/protocol/types.js';

// A PromptDialog (Copilot dialog, PageType 20) keeps an error its own action raised on the dialog
// instead of raising an error dialog: decompiled NavPromptDialog.OnException ->
// PromptDialogMessageHelper.SetMessageText writes the text into the "Message" static string
// control (MappingHint PromptMessage) as its Caption, the title as Synopsis, StyleView Attention
// (5). A Message() logged during the action lands there styled Standard (1). Every action clears
// it first (FormActionContext.BeforeActionInvoked -> ClearMessages: Caption null, StyleView None).

const MESSAGE_PATH = 'server:c[1]';

function promptDialogRepo(): PageContextRepository {
  const repo = new PageContextRepository();
  repo.create('pc:prompt', 'PD');
  repo.applyToPage('pc:prompt', [{
    type: 'FormCreated', formId: 'PD', isReload: false,
    controlTree: {
      t: 'lf', ServerId: 'PD', PageType: 20, Caption: 'Draft with Copilot',
      Children: [
        { t: 'sc', Caption: 'Describe', Visible: true, Editable: true, StringValue: '' },
        { t: 'ssc', MappingHint: 'PromptMessage' },
        { t: 'ac', Caption: 'Generate', SystemAction: 0, PromptAction: 3, Visible: true },
      ],
    },
  } as BCEvent]);
  return repo;
}

function run(repo: PageContextRepository, changes: Record<string, unknown>) {
  const events = [{ type: 'PropertyChanged', formId: 'PD', controlPath: MESSAGE_PATH, changes }] as BCEvent[];
  const actionService = {
    executeAction: vi.fn(async () => { repo.applyToPage('pc:prompt', events); return ok({ success: true, events, formId: 'PD', systemAction: 0 }); }),
  } as never;
  const downloads = { capture: vi.fn(async () => ({ downloads: [], externalUris: [] })) } as never;
  return new ExecuteActionOperation(actionService, repo, {} as never, downloads, 100)
    .execute({ pageContextId: 'pc:prompt', action: 'Generate' });
}

describe('a PromptDialog action', () => {
  it('that failed answers BUSINESS_ERROR with the dialog\'s message', async () => {
    const r = await run(promptDialogRepo(), { Caption: 'The request exceeded the limit.', Synopsis: 'Something went wrong', StyleView: 5 });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.code).toBe('BUSINESS_ERROR');
    expect(r.error.message).toBe('Something went wrong: The request exceeded the limit.');
    expect(r.error.toJSON()).toMatchObject({ source: 'promptDialog' });
  });

  it('that logged a message succeeds and returns it in messages', async () => {
    const r = await run(promptDialogRepo(), { Caption: '3 lines were suggested.', Synopsis: 'Message', StyleView: 1 });
    expect(r.ok && r.value.messages).toEqual([{ text: '3 lines were suggested.', type: 'Info' }]);
  });

  it('after an earlier error that BC cleared succeeds', async () => {
    const repo = promptDialogRepo();
    await run(repo, { Caption: 'Failed', StyleView: 5 });
    const r = await run(repo, { Caption: null, Synopsis: null, StyleView: 0 });
    expect(r.ok).toBe(true);
    expect(promptMessage(repo.get('pc:prompt')!.forms.get('PD'))).toBeUndefined();
  });

  it('reads a StyleView sent by name too', async () => {
    const r = await run(promptDialogRepo(), { Caption: 'Failed', StyleView: 'Attention' });
    expect(r.ok).toBe(false);
  });
});

describe('the PromptDialog message area', () => {
  it('is not listed as a field', async () => {
    const repo = promptDialogRepo();
    await run(repo, { Caption: '3 lines were suggested.', StyleView: 1 });
    const fields = buildSection(repo.get('pc:prompt')!, 'header')!.fields!;
    expect(fields.map(f => f.name)).toEqual(['Describe']);
  });
});
