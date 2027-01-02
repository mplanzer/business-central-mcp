import { isOk, isErr, ok, err, type Result } from '../core/result.js';
import { StaleContextError, type BCError } from '../core/errors.js';
import type { DataService, FieldWriteResult } from '../services/data-service.js';
import type { PageContextRepository } from '../protocol/page-context-repo.js';
import { detectChangedSections, registerDialogs, extractValidationErrors, withoutClearedErrors, collectAnswers, collectMessages, type ShownMessage, type OpenedDialog } from '../protocol/mutation-result.js';
import { classifyBusinessError, fieldMessages, raisedError } from '../protocol/error-classifier.js';
import { writeDataReplaySafe } from '../protocol/replay-safety.js';
import type { BCEvent } from '../protocol/types.js';
import { resolveSectionId } from '../protocol/section-resolver.js';
import type { KeyBy } from '../protocol/form-views.js';

export interface WriteDataInput {
  pageContextId: string;
  fields: Record<string, string>;
  section?: string;
  rowIndex?: number;
  bookmark?: string;
  /**
   * Opt-in staleness guard. When provided, the operation checks the page
   * context's current generation before sending anything to BC. If the
   * generation differs (the page was mutated by async events or a sibling
   * operation since the last read), the call is rejected immediately with a
   * STALE_CONTEXT error. Obtain the value from `stateVersion` in the
   * bc_open_page / bc_read_data response.
   */
  expectedStateVersion?: number;
  /** Name space of the field names in `fields`, results and errors: the caption (default) or the AL control name. */
  keyBy?: KeyBy;
}

/** One written field as the caller sees it (no raw BC events or control paths). */
export type WriteResult = Omit<FieldWriteResult, 'events' | 'controlPath'>;

export interface WriteDataOutput {
  results: WriteResult[];
  /** Every field succeeded: status confirmed or unchanged. */
  allSucceeded: boolean;
  changedSections: string[];
  /** Dialogs the write opened (e.g. an OnValidate confirm), each with its own pageContextId. */
  dialogsOpened: OpenedDialog[];
  requiresDialogResponse: boolean;
  /**
   * De-duplicated field-level validation warnings from PropertyChanged events.
   * Non-empty when BC emits Severity "Warning" or "Info" ValidationResults —
   * the value WAS accepted but BC flagged it informational. Severity "Error"
   * items cause the operation to return an Err(BusinessValidationError) instead
   * of appearing here.
   */
  validationWarnings: ReturnType<typeof fieldMessages>;
  /** AL Message() texts raised by OnValidate (Error/Fatal ones become an error instead); empty when none. */
  messages: ShownMessage[];
  /** True when every field is confirmed (BC echoed the value written) and no dialog is pending: re-running cannot double-apply. */
  replaySafe: boolean;
}

export class WriteDataOperation {
  constructor(
    private readonly dataService: DataService,
    private readonly repo: PageContextRepository,
  ) {}

  async execute(input: WriteDataInput): Promise<Result<WriteDataOutput, BCError>> {
    if (input.expectedStateVersion !== undefined) {
      const ctx = this.repo.get(input.pageContextId);
      if (ctx && ctx.generation !== input.expectedStateVersion) {
        return err(new StaleContextError(input.expectedStateVersion, ctx.generation, { pageContextId: input.pageContextId }));
      }
    }

    const section = resolveSectionId(this.repo.get(input.pageContextId), input.section, input.keyBy);
    if (isErr(section)) return section;

    const result = await this.dataService.writeFields(input.pageContextId, input.fields, {
      sectionId: section.value,
      rowIndex: input.rowIndex,
      bookmark: input.bookmark,
      keyBy: input.keyBy,
    });
    if (!isOk(result)) return result;

    const { results } = result.value;
    // A later field of the call can correct what an earlier one broke; only what still stands counts.
    const events = withoutClearedErrors(result.value.events);

    // Classify business errors before building the ok output.
    const bizErr = classifyBusinessError(events, this.repo, input.keyBy);
    if (bizErr !== null) return err(await this.withOutcome(bizErr, input, results, events));

    const ctx = this.repo.get(input.pageContextId);
    const changedSections = ctx ? detectChangedSections(ctx, events, input.keyBy) : [];
    const dialogsOpened = await registerDialogs(this.repo, input.pageContextId, events);
    const validationWarnings = fieldMessages(extractValidationErrors(events).filter(v => v.Severity !== 'Error'), this.repo, input.keyBy);

    return ok({
      // Each result carried BC's whole event array: internal (replay-safety, echo checks), not output.
      results: results.map(({ events: _events, controlPath: _path, ...r }) => r),
      allSucceeded: results.every(r => r.success),
      changedSections,
      dialogsOpened,
      requiresDialogResponse: dialogsOpened.length > 0,
      validationWarnings,
      messages: collectMessages(events),
      replaySafe: writeDataReplaySafe(results, dialogsOpened.length),
    });
  }

  /**
   * A failed call can still have written fields and left a dialog open: the error says so, or the
   * caller's next call would run into a dialog it has never heard of (live BC Online 29.2: a rejected
   * credit limit beside a City that opened "ZIP Codes"; the next bc_open_page lost the session).
   */
  private async withOutcome<E extends BCError>(error: E, input: WriteDataInput, results: readonly FieldWriteResult[], events: BCEvent[]): Promise<E> {
    const rejected = new Map(extractValidationErrors(events).filter(v => v.Severity === 'Error' && v.OriginatingControl?.controlPath)
      // BC names a row's cell {repeater}/dv[N]/c[M]; we write it as {repeater}/cr/c[M].
      .map(v => [v.OriginatingControl!.controlPath!.replace(/\/dv\[\d+\](?=\/)/, '/cr'), v.Description]));
    const { dialogsOpened, messages } = await collectAnswers(this.repo, input.pageContextId, events);
    const shown = messages.filter(m => m.type !== 'Error' && m.type !== 'Fatal');
    error.details = {
      results: results.map(({ events: own, controlPath, ...r }) => {
        const why = rejected.get(controlPath) ?? raisedError(own ?? [])?.message;
        if (why === undefined) return r;
        const { newValue: _typed, warning: _warning, ...rest } = r;
        return { ...rest, status: 'rejected', success: false, error: why };
      }),
      ...(dialogsOpened.length > 0 ? { dialogsOpened, requiresDialogResponse: true } : {}),
      ...(shown.length > 0 ? { messages: shown } : {}),
    };
    return error;
  }
}
