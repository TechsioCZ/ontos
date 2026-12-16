import { Effect } from 'effect';

import {
  ChangeSelectionResultSchema,
  CreateContentResultSchema,
  CreateVariantResultSchema,
  PublishRevisionResultSchema,
  SaveRevisionResultSchema,
  WithdrawPublicationResultSchema,
} from '../../../../../../verticals/content/shared/action-contracts.ts';
import { commandScopeOf, contentTarget } from '../addresses.ts';
import { plainDocument } from '../content-documents.ts';
import { staffWriter } from '../world.ts';
import type { RunContext } from './context.ts';
import { deploymentOfRun } from './e1-deployment.ts';
import { publishedPage } from './published.ts';

/*
 * A published Czech text of a row's own, written through Content's own Actions and given an address by the operator's
 * command while the run is on, so that what the row does to it changes nothing another row reads.
 */

const MULTI = 'dep-multi';
const CHANGE_SELECTION = 'change-selection';
const tenantScope = { kind: 'TENANT' } as const;
const refusedBy = Effect.mapError(({ reason }: { readonly reason: string }) => reason);

/** Fails the row when the operator's command did not apply. */
const applied = (what: string, { code, output }: { readonly code: number; readonly output: string }) =>
  code === 0 ? Effect.void : Effect.fail(`${what} exited with ${code}: ${output.slice(-200)}`);

/** Writes, publishes, selects and addresses one text; `key` names its use and its path. */
export const publishOwnText = Effect.fn('Acceptance.publishOwnText')(function* publishOwnText(
  context: RunContext,
  key: string,
  title: string,
) {
  const { staffSecret, world } = context.acceptance;
  const { act } = staffWriter(world, staffSecret);
  const deployment = yield* deploymentOfRun(context, MULTI);
  const { host } = publishedPage(context, MULTI, { language: 'cs' });
  const useKey = `${key}-page`;
  const path = `/cs/cs-content/${key}`;
  const { contentId } = yield* act(
    'create-content',
    { internalName: `D25 ${key}`, kind: 'PAGE' },
    CreateContentResultSchema,
  ).pipe(refusedBy);
  const { variantId } = yield* act(
    'create-variant',
    { contentId, language: 'cs', scope: tenantScope },
    CreateVariantResultSchema,
  ).pipe(refusedBy);
  const identity = { contentId, variantId };
  let publicationVersion = 0;
  let head: string | undefined;

  /** Saves a revision of this title over the head and publishes it. */
  const publish = Effect.fn('Acceptance.publishRevision')(function* publish(revised: string) {
    const draft = { ...identity, document: plainDocument(revised, 'cs') };
    const { revisionId } = yield* act(
      'save-revision',
      head === undefined ? draft : { ...draft, expectedHeadRevisionId: head },
      SaveRevisionResultSchema,
    ).pipe(refusedBy);
    head = revisionId;
    yield* act(
      'publish-revision',
      { ...identity, expectedPublicationVersion: publicationVersion, revisionId },
      PublishRevisionResultSchema,
    ).pipe(refusedBy);
    publicationVersion += 1;
  });

  const withdraw = Effect.gen(function* withdrawText() {
    yield* act(
      'withdraw-publication',
      { ...identity, expectedPublicationVersion: publicationVersion },
      WithdrawPublicationResultSchema,
    ).pipe(refusedBy);
    publicationVersion += 1;
  });

  const command = {
    ...commandScopeOf(deployment),
    host,
    language: 'cs',
    target: contentTarget(deployment.client.tenantId, contentId, useKey),
  };

  /** The operator's MOVE of this text's address, the first time it moves. */
  const moveTo = Effect.fn('Acceptance.moveText')(function* moveTo(to: string) {
    const moved = yield* context.operate(deployment.fixture.id, [
      { ...command, expectedRevision: 1, idempotencyKey: `own:move:${key}`, kind: 'MOVE', path: to },
    ]);
    yield* applied(`The move of ${key}`, moved);
  });

  yield* publish(title);
  yield* act(
    CHANGE_SELECTION,
    { choice: 'VARIANT', expectedVersion: 0, language: 'cs', target: tenantScope, use: { useKey }, variantId },
    ChangeSelectionResultSchema,
  ).pipe(refusedBy);
  const assigned = yield* context.operate(deployment.fixture.id, [
    { ...command, idempotencyKey: `own:assign:${key}`, kind: 'ASSIGN', path },
  ]);
  yield* applied(`The address of ${key}`, assigned);

  /** Selects this text for one further use, as a footer or an embed of it would. */
  const selectFor = (other: string) =>
    act(
      CHANGE_SELECTION,
      {
        choice: 'VARIANT',
        expectedVersion: 0,
        language: 'cs',
        target: tenantScope,
        use: { useKey: other },
        variantId,
      },
      ChangeSelectionResultSchema,
    ).pipe(refusedBy, Effect.asVoid);

  /** The Tenant's own choice to show nothing in the page use. */
  const deselect = act(
    CHANGE_SELECTION,
    { choice: 'NONE', expectedVersion: 1, language: 'cs', target: tenantScope, use: { useKey } },
    ChangeSelectionResultSchema,
  ).pipe(refusedBy, Effect.asVoid);

  /** A second published Czech variant of this text, scoped to the Channel and selected by nothing: its id. */
  const publishChannelVariant = Effect.fn('Acceptance.publishChannelVariant')(function* publishOther(revised: string) {
    const other = yield* act(
      'create-variant',
      { contentId, language: 'cs', scope: { channel: 'B2C', kind: 'CHANNEL' } },
      CreateVariantResultSchema,
    ).pipe(refusedBy);
    const draft = { contentId, document: plainDocument(revised, 'cs'), variantId: other.variantId };
    const { revisionId } = yield* act('save-revision', draft, SaveRevisionResultSchema).pipe(refusedBy);
    yield* act(
      'publish-revision',
      { contentId, expectedPublicationVersion: 0, revisionId, variantId: other.variantId },
      PublishRevisionResultSchema,
    ).pipe(refusedBy);
    return other.variantId;
  });

  return {
    contentId,
    deployment,
    deselect,
    moveTo,
    page: { host, path },
    publish,
    publishChannelVariant,
    selectFor,
    useKey,
    withdraw,
  };
});
