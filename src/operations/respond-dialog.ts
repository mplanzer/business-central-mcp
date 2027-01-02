import { ok, err, isOk, type Result } from '../core/result.js';
import { InputValidationError, PageContextNotFoundError, DialogNotOnTopError, DialogNotOpenError, type BCError } from '../core/errors.js';
import type { BCSession } from '../session/bc-session.js';
import type { PageContextRepository } from '../protocol/page-context-repo.js';
import type { PageContext } from '../protocol/page-context.js';
import { SystemAction } from '../protocol/types.js';
import { detectChangedSections, registerDialogs, registerOpenedPages, acceptedResponses, usableActions, collectMessages, pageRoots, closedPagesIn, type ShownMessage, type OpenedDialog, type OpenedPage } from '../protocol/mutation-result.js';
import { classifyBusinessError } from '../protocol/error-classifier.js';
import { formClosed } from '../protocol/replay-safety.js';
import { isLookupContext, lookupDismissed } from '../protocol/lookup-context.js';
import { actions as treeActions } from '../protocol/form-views.js';
import type { Download, DownloadService } from '../services/download-service.js';
import type { ChildFormHydrationStrategy } from '../services/strategies/child-form-hydration.js';
import type { BCEvent } from '../protocol/types.js';

export interface RespondDialogInput {
  pageContextId: string;
  dialogFormId: string;
  response: 'ok' | 'cancel' | 'yes' | 'no' | 'abort' | 'close' | 'print' | 'preview';
}

export interface RespondDialogOutput {
  /** True when BC closed the dialog form. False: the answer did not close it (e.g. a validation error kept it open). */
  closed: boolean;
  /** Pages the answer closed (e.g. the card a discard confirm belonged to): their pageContextIds no longer work. */
  closedPages: string[];
  changedSections: string[];
  /** Dialogs the answer opened (e.g. a follow-up confirm), each with its own pageContextId. */
  dialogsOpened: OpenedDialog[];
  requiresDialogResponse: boolean;
  openedPages: OpenedPage[];
  /** AL Message() texts raised after the answer (Error/Fatal ones become an error instead); empty when none. */
  messages: ShownMessage[];
  /** Captured file downloads produced by this response (e.g. Open in Excel); empty when none. */
  downloads: Download[];
  /** Links BC would open externally (not fetched by the server); empty when none. */
  externalUris: Array<{ uri: string; style: string }>;
  /** True when BC closed the dialog form: a re-run against that dialogFormId is refused (DIALOG_NOT_OPEN), or does nothing for `close`. */
  replaySafe: boolean;
}

/**
 * The SystemActions a response's button can carry, the first one being sent when the
 * dialog has no such button. A StandardDialog page's OK/Cancel are LookupOk/LookupCancel
 * (live cronus291: page 364 "Send Document to" has "OK" 330 and "Cancel" 340).
 */
const RESPONSE_MAP: Record<string, readonly number[]> = {
  ok: [SystemAction.Ok, SystemAction.LookupOk],
  cancel: [SystemAction.Cancel, SystemAction.LookupCancel],
  yes: [SystemAction.Yes],
  no: [SystemAction.No],
  abort: [SystemAction.Abort],
  // A report request page opened by an action (Print... on page 143) has no OK: its buttons
  // are Send to... (410), Print (420), Preview (400) and Cancel (live cronus291).
  print: [SystemAction.Print],
  preview: [SystemAction.ReportPreview],
};

/** BC's own reply says only that the interaction completed, without a Result: no action ran. Pushes are background work. */
function ignored(events: readonly BCEvent[]): boolean {
  const reply = events.filter(e => !e.pushed && e.type !== 'SessionInfo');
  return reply.length > 0 && reply.every(e => e.type === 'InvokeCompleted' && e.completedInteractions.every(c => c.result == null));
}

export class RespondDialogOperation {
  constructor(
    private readonly session: BCSession,
    private readonly repo: PageContextRepository,
    private readonly downloadService: DownloadService,
    /** Loads the parts of a page the answer opens. */
    private readonly childForms?: ChildFormHydrationStrategy,
  ) {}

  async execute(input: RespondDialogInput): Promise<Result<RespondDialogOutput, BCError>> {
    const ctx = this.repo.get(input.pageContextId);
    if (!ctx) {
      // A dialog is gone with its own page context (a parallel call closed it as No): opening the
      // page again, as PAGE_CONTEXT_NOT_FOUND advises, would not bring it back.
      const open = this.session.openFormIds.has(input.dialogFormId);
      return err(open ? new PageContextNotFoundError(input.pageContextId) : new DialogNotOpenError(input.dialogFormId));
    }
    // Our rule, stricter than BC's (see DialogNotOnTopError): a dialog with another one on top is
    // refused. BC exempts only the top dialog's owner; answering any other form under a modal
    // violates modality, and the recovery can reset the session (live: an AssistEdit page under
    // a confirm).
    const stack = this.session.modalStackSnapshot();
    const top = stack[stack.length - 1];
    if (top !== undefined && top !== input.dialogFormId && stack.includes(input.dialogFormId)) {
      return err(new DialogNotOnTopError(input.dialogFormId, top));
    }
    // A lookup a choice left open under its dialog (bc_lookup_select's lookupOpen). Only its own
    // cancel: CloseForm or an OK would take the row. Its dialog goes first, as above; the lookup
    // is not on the modal stack.
    const lookupCtx = this.repo.getByFormId(input.dialogFormId);
    const isLookup = lookupCtx !== undefined && isLookupContext(lookupCtx.pageContextId);
    if (isLookup && top !== undefined && top !== input.dialogFormId) return err(new DialogNotOnTopError(input.dialogFormId, top));
    if (isLookup && input.response !== 'cancel') {
      return err(new InputValidationError([{ path: 'response', message: `Form ${input.dialogFormId} is the lookup bc_lookup_select left open. It can only be cancelled (response "cancel"); nothing was sent.` }]));
    }
    // Never sent: BC answers FormNotFoundException, and from then on opens the session's lookups
    // already closed, without rows (live BC 29.0; only a new OpenSession ends it). CloseForm is
    // sent: BC ignores it on a form it does not have (CloseFormInteractionExecutionStrategy; live,
    // lookups keep working), and it is the way out should our tracking be wrong.
    const tracked = this.session.openFormIds.has(input.dialogFormId);
    if (!tracked && input.response !== 'close') {
      return err(new DialogNotOpenError(input.dialogFormId));
    }
    // closedPages: the pages this answer closed. The page behind the dialog (discard confirm
    // "yes" on a card, a posting closing its document) or any other one (a card a Delete had
    // opened). A dialog registered as its own page context is reported by `closed`, not here.
    const dialogCtx = this.repo.getByFormId(input.dialogFormId);
    const before = pageRoots(this.repo);
    if (dialogCtx?.rootFormId === input.dialogFormId) before.delete(dialogCtx.pageContextId);
    // The page behind the dialog is reported whenever it is gone (the call acted on it).
    const hostPcId = this.reportPcId(ctx, input);
    const closedPages = (events: BCEvent[]): string[] => closedPagesIn(this.repo, before, events, [hostPcId]);

    // "close" uses CloseForm instead of InvokeAction
    if (input.response === 'close') {
      const closeResult = await this.session.invoke(
        { type: 'CloseForm' as const, formId: input.dialogFormId },
        (event) => event.type === 'InvokeCompleted',
      );
      if (!isOk(closeResult)) return closeResult;

      this.applyResponseEvents(ctx.rootFormId, input, closeResult.value);

      const closeBizErr = classifyBusinessError(closeResult.value, this.repo);
      if (closeBizErr !== null) return err(closeBizErr);

      const closeReportPcId = this.reportPcId(ctx, input);
      const updatedCtx = this.repo.get(closeReportPcId);
      const changedSections = updatedCtx ? detectChangedSections(updatedCtx, closeResult.value) : [];
      const openedPages = await registerOpenedPages(this.repo, 'action', closeResult.value, this.childForms);
      const newDialogs = await registerDialogs(this.repo, closeReportPcId, closeResult.value, this.childForms);
      const closeCaptured = await this.downloadService.capture(closeResult.value);
      // On a form BC does not have, CloseForm answers nothing: the dialog was closed before.
      const closed = formClosed(closeResult.value, input.dialogFormId)
        || (!tracked && !closeResult.value.some(e => e.type === 'DialogOpened' || e.type === 'MessageToShow'));
      return ok({
        closed,
        closedPages: closedPages(closeResult.value),
        changedSections,
        dialogsOpened: newDialogs,
        requiresDialogResponse: newDialogs.length > 0,
        openedPages,
        messages: collectMessages(closeResult.value),
        downloads: closeCaptured.downloads,
        externalUris: closeCaptured.externalUris,
        replaySafe: closed,
      });
    }

    const candidates = isLookup ? [SystemAction.LookupCancel] : RESPONSE_MAP[input.response];
    if (candidates === undefined) {
      return err(new InputValidationError([{ path: 'response', message: `Invalid dialog response: ${input.response}. Use: ok, cancel, yes, no, abort, close, print, preview` }]));
    }

    // Press the dialog's own button when it has one (#55). On an ActionControl whose
    // SystemAction matches, InvokeActionInteraction runs actionControl.Invoke, a click.
    // Ok on server:c[0] instead falls through to a session/context action
    // (FindContextSystemAction), which closed page 364 "Send Document to" without its
    // OK (nothing sent), and Cancel there left it open (live cronus291).
    const dialogForm = this.repo.getByFormId(input.dialogFormId)?.forms.get(input.dialogFormId);
    const dialogActions = dialogForm ? treeActions(dialogForm.root) : [];
    // The one the user sees first: a page can hold several with one SystemAction, and BC does nothing
    // on the hidden one (live BC Online 29: Warehouse Employees opened by a question has three "Close").
    const press = (actions: typeof dialogActions) => candidates.map(sa => actions.find(a => a.systemAction === sa)).find(a => a !== undefined);
    const button = (dialogForm && press(usableActions(dialogForm.root))) ?? press(dialogActions);
    const systemAction = button?.systemAction ?? candidates[0]!;
    const result = await this.session.invoke(
      {
        type: 'InvokeAction' as const,
        formId: input.dialogFormId,
        controlPath: button?.controlPath ?? (isLookup ? 'server:' : 'server:c[0]'),
        systemAction,
      },
      (event) => event.type === 'InvokeCompleted' || event.type === 'FormCreated' || event.type === 'DialogOpened',
    );

    if (!isOk(result)) return result;

    const events = result.value;
    this.applyResponseEvents(ctx.rootFormId, input, events);

    const bizErr = classifyBusinessError(events, this.repo, undefined, input.dialogFormId);
    if (bizErr !== null) return err(bizErr);

    // BC runs a response only when the dialog has an action for it (InvokeActionInteraction: session,
    // context or form action) and otherwise answers InvokeCompleted alone, the dialog still open: OK or
    // Cancel on a Yes/No question (live BC Online 29.2), Abort on any dialog without that button (live
    // cronus29, report 6 request page; LogicalDialog.AddActions). The dialog's tree cannot decide this
    // up front: context actions such as a request page's OK are not serialized as controls. Nothing
    // ran, so this is a definite failure (#38).
    // A response the dialog does offer is left alone: an answer like that says too little to call it refused.
    const accepted = dialogForm ? acceptedResponses(dialogForm.root) : undefined;
    const offered = accepted?.includes(input.response) ?? input.response !== 'abort';
    if (!isLookup && !offered && !formClosed(events, input.dialogFormId) && ignored(events)) {
      return err(new InputValidationError([{ path: 'response', message: `BC ignored '${input.response}': dialog ${input.dialogFormId} has no such button and is still open. Answer it with ${accepted ? [...accepted, ...(accepted.includes('close') ? [] : ['close'])].join(' or ') : 'one of the responses its dialogsOpened entry lists, or close'}.` }]));
    }

    const reportPcId = this.reportPcId(ctx, input);
    const updatedCtx = this.repo.get(reportPcId);
    const changedSections = updatedCtx ? detectChangedSections(updatedCtx, events) : [];
    const closed = isLookup ? lookupDismissed(events, input.dialogFormId) : formClosed(events, input.dialogFormId);
    // Before the dialogs, as bc_execute_action does (e.g. the card a template choice opens).
    const openedPages = await registerOpenedPages(this.repo, 'action', events, this.childForms);
    const newDialogs = await registerDialogs(this.repo, reportPcId, events, this.childForms);
    const captured = await this.downloadService.capture(events);
    return ok({
      closed,
      closedPages: closedPages(events),
      changedSections,
      dialogsOpened: newDialogs,
      requiresDialogResponse: newDialogs.length > 0,
      openedPages,
      messages: collectMessages(events),
      downloads: captured.downloads,
      externalUris: captured.externalUris,
      replaySafe: formClosed(events, input.dialogFormId),
    });
  }

  /**
   * The dialog's own page context (dialogsOpened[].pageContextId) holds only the dialog,
   * so applying BC's answer to it alone would drop the changes to the page that opened the
   * dialog. Route by form id then; a host page context keeps the page-scoped apply.
   */
  private applyResponseEvents(rootFormId: string, input: RespondDialogInput, events: BCEvent[]): void {
    if (rootFormId === input.dialogFormId) this.repo.applyEvents(events);
    else this.repo.applyToPage(input.pageContextId, events);
  }

  /**
   * The page to report changedSections/openedPages on. Answered through its own context,
   * the dialog is gone afterwards: report on the page that opened it.
   */
  private reportPcId(ctx: PageContext, input: RespondDialogInput): string {
    return ctx.rootFormId === input.dialogFormId && ctx.ownerPageContextId ? ctx.ownerPageContextId : input.pageContextId;
  }
}
