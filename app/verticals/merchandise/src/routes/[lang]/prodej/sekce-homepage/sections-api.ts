// What the homepage sections page reads and sends, and how a refused command reads on the page.
import type { DraftSaveEnd } from '@app/admin-ui';
import { ActionProposalAcceptedSchema } from '@app/core-runtime/http/action-proposal';
import type { HomepageSection } from '@app/merchandise-storefront-contracts/homepage-sections/configuration';
import type {
  ManageHomepageSectionsCommand,
  ManageHomepageSectionsResult,
} from '@app/merchandise-storefront-contracts/homepage-sections/management';
import type { HomepageSectionsPreviewRequest } from '@app/merchandise-storefront-contracts/homepage-sections/resolution';
import { CatalogCategoryIdSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
import { releaseGone } from '@app/shared-contracts';
import { Effect, Equal, Match, Option, Result, Schema } from 'effect';
import { useCallback, useEffect, useState } from 'react';
import { executeHomepageSectionVariants } from '../../../../api/homepage-section-variants-client.ts';
import { executeHomepageSections } from '../../../../api/homepage-sections-client.ts';
import { executeHomepageSectionsPreview } from '../../../../api/homepage-sections-preview-client.ts';
import { executeManageHomepageSections } from '../../../../api/manage-homepage-sections-action-client.ts';
import { executeRecords } from '../../../../api/records-consumer.ts';
import { browserRuntime } from '../../../../runtime/browser-effect-runtime.ts';
import { newUuid } from '../../provoz/produkty/browser-crypto.ts';
import { settingsOf } from './section-draft.ts';
import type { SectionDraft } from './section-draft.ts';

export const readSections = newUuid.pipe(Effect.flatMap((id) => executeHomepageSections({}, id)));

export const searchVariants = (query: string) =>
  newUuid.pipe(
    Effect.flatMap((id) => executeHomepageSectionVariants({ limit: 20, query }, id)),
    Effect.map(({ variants }) => variants),
  );

export const readPreview = (request: HomepageSectionsPreviewRequest) =>
  newUuid.pipe(Effect.flatMap((id) => executeHomepageSectionsPreview(request, id)));

/** The company's configured markets; a preview needs one for its offer and currency. */
export const readMarkets = newUuid.pipe(
  Effect.flatMap((id) => executeRecords({ view: { limit: 0, markets: true, ordersLimit: 0, summary: true } }, id)),
  Effect.map(({ markets }) => markets ?? []),
);

/** The path labels of the filtered categories; the records read names one category at a time. */
export const readCategoryTrails = (ids: readonly string[]) =>
  Effect.forEach(
    ids,
    (categoryId) =>
      newUuid.pipe(
        Effect.flatMap((id) =>
          executeRecords(
            {
              view: {
                categoryId: CatalogCategoryIdSchema.make(categoryId),
                categoryTrails: true,
                limit: 0,
                ordersLimit: 0,
              },
            },
            id,
          ),
        ),
        Effect.map(({ categoryTrails }) => categoryTrails ?? []),
      ),
    { concurrency: 4 },
  ).pipe(Effect.map((trails) => trails.flat()));

type Answer<A, E> = { readonly cause: E; readonly status: 'error' } | { readonly status: 'ready'; readonly value: A };

/**
 * One read of the page. `reload` reads again and keeps the last answer on screen meanwhile; another `request` reads as
 * loading. `held` is the last value read, also after a failed reload. A request has to be stable between renders.
 */
export const useRead = <A, E>(request: Effect.Effect<A, E>) => {
  const [attempt, setAttempt] = useState(0);
  const [last, setLast] = useState<{
    readonly answer: Answer<A, E>;
    readonly attempt: number;
    readonly held: A | undefined;
    readonly request: typeof request;
  }>();
  useEffect(() => {
    const fiber = browserRuntime.runFork(
      request.pipe(
        Effect.match({
          onFailure: (cause): Answer<A, E> => ({ cause, status: 'error' }),
          onSuccess: (value): Answer<A, E> => ({ status: 'ready', value }),
        }),
        Effect.map((answer) =>
          setLast((before) => {
            const held = before?.request === request ? before.held : undefined;
            return { answer, attempt, held: answer.status === 'ready' ? answer.value : held, request };
          }),
        ),
      ),
    );
    return () => {
      fiber.interruptUnsafe();
    };
  }, [attempt, request]);
  const reload = useCallback(() => setAttempt((current) => current + 1), []);
  const current = last?.request === request ? last : undefined;
  return { answer: current?.answer, held: current?.held, reading: current?.attempt !== attempt, reload };
};

const reloadRequired = 'reload-required';
/** `conflict`: the section changed since it was read; `missing`: it was deleted. */
const CommandFailureSchema = Schema.Literals([
  'conflict',
  'denied',
  'failed',
  'missing',
  'proposed',
  'rejected',
  reloadRequired,
]);
export type CommandFailure = typeof CommandFailureSchema.Type;

const failureOf = (error: Effect.Error<ReturnType<typeof executeManageHomepageSections>>): CommandFailure => {
  if (releaseGone(error)) {
    return reloadRequired;
  }
  return Match.value(error).pipe(
    Match.tag('ManageHomepageSectionsActionConflictProblem', ({ code }): CommandFailure =>
      code === 'merchandise_revision_conflict' ? 'conflict' : 'failed',
    ),
    Match.tag('ManageHomepageSectionsActionNotFoundProblem', (): CommandFailure => 'missing'),
    Match.tag('ManageHomepageSectionsActionForbiddenProblem', (): CommandFailure => 'denied'),
    Match.tag('ManageHomepageSectionsActionIneligibleProblem', (): CommandFailure => 'rejected'),
    Match.orElse((): CommandFailure => 'failed'),
  );
};

/** One command, sent once. A change parked for approval is a failure here: nothing was changed yet. */
export const sendCommand = (
  command: ManageHomepageSectionsCommand,
): Effect.Effect<ManageHomepageSectionsResult, CommandFailure> =>
  newUuid.pipe(
    Effect.flatMap((id) => executeManageHomepageSections({ command }, id, { idempotencyKey: id })),
    Effect.mapError(failureOf),
    Effect.flatMap((result) =>
      Schema.is(ActionProposalAcceptedSchema)(result) ? Effect.fail('proposed' as const) : Effect.succeed(result),
    ),
  );

const outcomeOf = (failure: CommandFailure) =>
  Match.value(failure).pipe(
    Match.whenOr('conflict', 'proposed', reloadRequired, (outcome) => outcome),
    Match.orElse(() => 'failed' as const),
  );

/**
 * Saves the editor's draft: a new section is created; a stored one gets its changed settings and then its changed
 * activity, which has commands of its own. `onFailure` learns why a command was refused.
 */
export const saveSection = Effect.fn('HomepageSections.save')(function* saveSection({
  confirmed,
  draft,
  expectedRevision,
  onFailure,
  sectionId,
}: {
  readonly confirmed: SectionDraft;
  readonly draft: SectionDraft;
  readonly expectedRevision: number;
  readonly onFailure: (failure: CommandFailure) => void;
  readonly sectionId: HomepageSection['id'] | undefined;
}) {
  const send = (command: ManageHomepageSectionsCommand) =>
    sendCommand(command).pipe(Effect.tapError((failure) => Effect.sync(() => onFailure(failure))));
  const settings = settingsOf(draft);
  if (Option.isNone(settings)) {
    return 'failed' as const;
  }
  if (sectionId === undefined) {
    return yield* send({ _tag: 'CreateHomepageSection', active: draft.active, settings: settings.value }).pipe(
      Effect.match({ onFailure: outcomeOf, onSuccess: () => 'saved' as const }),
    );
  }
  const change = (command: ManageHomepageSectionsCommand, revision: number) =>
    send(command).pipe(
      Effect.map(({ sections }) => sections.find(({ id }) => id === sectionId)?.revision ?? revision),
      Effect.result,
    );
  let revision = expectedRevision;
  if (!Equal.equals({ ...draft, active: confirmed.active }, confirmed)) {
    const edited = yield* change(
      { _tag: 'EditHomepageSection', expectedRevision: revision, sectionId, settings: settings.value },
      revision,
    );
    if (Result.isFailure(edited)) {
      return outcomeOf(edited.failure);
    }
    revision = edited.success;
  }
  if (draft.active !== confirmed.active) {
    const switched = yield* change(
      {
        _tag: draft.active ? 'ActivateHomepageSection' : 'DeactivateHomepageSection',
        expectedRevision: revision,
        sectionId,
      },
      revision,
    );
    if (Result.isFailure(switched)) {
      return {
        confirmed: { ...draft, active: confirmed.active },
        outcome: outcomeOf(switched.failure),
        revision,
      } satisfies DraftSaveEnd<SectionDraft>;
    }
    revision = switched.success;
  }
  return revision;
});
