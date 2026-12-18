#!/usr/bin/env node
// From app/: node scripts/search-dev-proof/content.mts --apply --sha <DEV storefront edge SHA>
// A fresh run owns exactly one subjectless article and a new page use. Never adopt an existing record or retry a refusal.
import { Console, Effect, Exit, Option } from 'effect';
import { Command } from 'effect/cli';

import {
  StorefrontSearchResponseSchema,
  StorefrontSearchSuggestionsResponseSchema,
} from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import type { StorefrontSearchContent } from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import {
  ChangeSelectionPayloadSchema,
  CreateContentPayloadSchema,
  CreateVariantPayloadSchema,
  PublishRevisionPayloadSchema,
  SaveRevisionPayloadSchema,
  WithdrawPublicationPayloadSchema,
} from '../../verticals/content/shared/action-contracts.ts';
import { executeChangeSelectionWithAuthorization } from '../../verticals/content/src/api/change-selection-action-client.ts';
import { executeCreateContentWithAuthorization } from '../../verticals/content/src/api/create-content-action-client.ts';
import { executeCreateVariantWithAuthorization } from '../../verticals/content/src/api/create-variant-action-client.ts';
import { executePublishRevisionWithAuthorization } from '../../verticals/content/src/api/publish-revision-action-client.ts';
import { executeSaveRevisionWithAuthorization } from '../../verticals/content/src/api/save-revision-action-client.ts';
import { executeWithdrawPublicationWithAuthorization } from '../../verticals/content/src/api/withdraw-publication-action-client.ts';
import { governedAction } from '../search-local/owner-call.mts';
import { runToken } from '../search-local/seed-data.mts';
import { cliOptions, proofFlags, proofServices, refuse, reportFailure, withGuestProof } from './guest-proof.mts';
import type { GuestProof } from './guest-proof.mts';
import { decodeAnswer } from './http.mts';
import { STOREFRONT_LOCALE as language } from './seed.mts';
import { typedPrefix } from './staff.mts';

const scope = { kind: 'TENANT' } as const;
/** The run's article as published; its `link` is whatever address the storefront confirms, so it is not compared. */
type Article = Omit<StorefrontSearchContent, 'link'>;
const sameArticle = (hit: StorefrontSearchContent, expected: Article) =>
  hit.contentId === expected.contentId &&
  hit.language === expected.language &&
  hit.name === expected.name &&
  hit.useKey === expected.useKey;

// Only a valid, ready answer with unexpected hits permits guarded cleanup. A failed read stops all writes.
const verifyGuest = Effect.fn('ContentProof.verifyGuest')(function* verifyGuest(
  { progress, read }: Pick<GuestProof, 'progress' | 'read'>,
  word: string,
  ...[stage, expected]: [stage: 'baseline' | 'draft' | 'withdrawn'] | [stage: 'published', expected: Article]
) {
  const matches = (items: readonly StorefrontSearchContent[]) =>
    expected === undefined
      ? items.length === 0
      : items.length === 1 && items.every((hit) => sameArticle(hit, expected));
  const page = Option.getOrUndefined(decodeAnswer(StorefrontSearchResponseSchema, yield* read('full', word)));
  if (page?.state !== 'results' || page.content.state !== 'ready') {
    return yield* refuse(`${stage}: full search did not return a ready Content group.`);
  }
  if (!matches(page.content.items)) {
    return false;
  }
  const reply = Option.getOrUndefined(
    decodeAnswer(StorefrontSearchSuggestionsResponseSchema, yield* read('suggestions', typedPrefix(word))),
  );
  const content = reply?.state === 'suggestions' ? reply.groups.find((group) => group.group === 'CONTENT') : undefined;
  if (content === undefined) {
    return yield* refuse(`${stage}: prefix suggestions did not return a Content group.`);
  }
  if (!matches(content.items)) {
    return false;
  }
  yield* progress(
    `Content ${stage}: anonymous Czech full search and prefix suggestions`,
    expected === undefined ? 'absent' : 'exact article',
  );
  return true;
});

const saveArticle = Effect.fn('ContentProof.save')(function* saveArticle(
  { action, progress }: Pick<GuestProof, 'action' | 'progress'>,
  title: string,
) {
  const created = yield* governedAction({
    ...action('create-article'),
    candidate: { internalName: title, kind: 'ARTICLE' },
    execute: executeCreateContentWithAuthorization,
    schema: CreateContentPayloadSchema,
  });
  if (created.version !== 1) {
    return yield* refuse('Not a new article.');
  }
  const { contentId } = created;
  yield* progress('Content proof created its DEV article', contentId);
  const variant = yield* governedAction({
    ...action('create-variant'),
    candidate: { contentId, language, scope },
    execute: executeCreateVariantWithAuthorization,
    schema: CreateVariantPayloadSchema,
  });
  if (variant.contentId !== contentId || variant.publicationVersion !== 0) {
    return yield* refuse('Not a new variant of this article.');
  }
  const { variantId } = variant;
  const saved = yield* governedAction({
    ...action('save-revision'),
    candidate: {
      contentId,
      document: {
        blocks: [
          {
            blockId: 'uvod',
            spans: [{ text: 'Vyberte odpovídající velikost a profil hrotu.', type: 'text' }],
            type: 'paragraph',
          },
        ],
        title,
      },
      variantId,
    },
    execute: executeSaveRevisionWithAuthorization,
    schema: SaveRevisionPayloadSchema,
  });
  if (saved.contentId !== contentId || saved.variantId !== variantId || saved.sequence !== 1) {
    return yield* refuse('Not the first revision of this variant.');
  }
  return { contentId, publicationVersion: variant.publicationVersion, revisionId: saved.revisionId, variantId };
});

const publish = Effect.fn('ContentProof.publish')(function* publish(
  action: GuestProof['action'],
  { contentId, publicationVersion, revisionId, variantId }: Effect.Success<ReturnType<typeof saveArticle>>,
) {
  const published = yield* governedAction({
    ...action('publish-revision'),
    candidate: { contentId, expectedPublicationVersion: publicationVersion, revisionId, variantId },
    execute: executePublishRevisionWithAuthorization,
    schema: PublishRevisionPayloadSchema,
  });
  if (
    published.contentId !== contentId ||
    published.variantId !== variantId ||
    published.revisionId !== revisionId ||
    published.publicationVersion !== 1 ||
    published.changePosition === undefined ||
    published.changePosition === 0
  ) {
    return yield* refuse('The owner did not publish the exact saved revision.');
  }
  return { changePosition: published.changePosition, publicationVersion: published.publicationVersion };
});

export const prove = Effect.fn('ContentProof.run')(function* prove(proof: GuestProof) {
  const { action, pinned, runId } = proof;
  const word = runToken(runId);
  const title = `Jak vybrat šroubovák ${word}`;
  const useKey = `d26-${runId}`;
  const selection = { language, target: scope, use: { useKey } };
  if (!(yield* verifyGuest(proof, word, 'baseline'))) {
    return yield* refuse('The new article marker already has a guest hit.');
  }
  const saved = yield* saveArticle(proof, title);
  if (!(yield* verifyGuest(proof, word, 'draft'))) {
    return yield* refuse('Unexpected guest hit before publication.');
  }
  const published = yield* publish(action, saved);
  const { contentId, revisionId, variantId } = saved;
  const selected = yield* governedAction({
    ...action('select-article'),
    candidate: { ...selection, choice: 'VARIANT', expectedVersion: 0, variantId },
    execute: executeChangeSelectionWithAuthorization,
    schema: ChangeSelectionPayloadSchema,
  });
  if (
    selected.version !== 1 ||
    selected.changePosition === undefined ||
    selected.changePosition <= published.changePosition
  ) {
    return yield* refuse('The owner did not create a new page selection.');
  }
  // Both owner receipts are confirmed. Keep any visibility failure while withdrawing only our exact versions.
  const visible = yield* verifyGuest(proof, word, 'published', { contentId, language, name: title, useKey });
  const withdrawn = yield* governedAction({
    ...action('withdraw-article'),
    candidate: { contentId, expectedPublicationVersion: published.publicationVersion, variantId },
    execute: executeWithdrawPublicationWithAuthorization,
    schema: WithdrawPublicationPayloadSchema,
  });
  if (
    withdrawn.contentId !== contentId ||
    withdrawn.variantId !== variantId ||
    withdrawn.revisionId !== revisionId ||
    withdrawn.publicationVersion !== published.publicationVersion + 1 ||
    withdrawn.changePosition <= selected.changePosition
  ) {
    return yield* refuse('The owner did not withdraw the exact published revision.');
  }
  // Prove withdrawal itself hides the article, before removing only our own version of the selection.
  const gone = yield* verifyGuest(proof, word, 'withdrawn');
  const unset = yield* governedAction({
    ...action('unset-article'),
    candidate: { ...selection, choice: 'UNSET', expectedVersion: selected.version },
    execute: executeChangeSelectionWithAuthorization,
    schema: ChangeSelectionPayloadSchema,
  });
  if (
    unset.version !== selected.version + 1 ||
    unset.changePosition === undefined ||
    unset.changePosition <= withdrawn.changePosition
  ) {
    return yield* refuse('Could not confirm removal of the new selection.');
  }
  yield* pinned;
  if (!visible || !gone) {
    return yield* refuse(
      `Unexpected ${visible ? 'withdrawn' : 'published'} guest result; revision withdrawn and selection unset.`,
    );
  }
  return { revisionId };
});

export const contentCommand = Command.make('content', proofFlags, (flags) =>
  withGuestProof('content', flags, (proof) =>
    prove(proof).pipe(
      Effect.flatMap(({ revisionId }) =>
        Console.log(`PASS DEV Content ${flags.sha}: revision ${revisionId} withdrawn; new page selection unset.`),
      ),
    ),
  ),
);

if (import.meta.main) {
  const exit = await Effect.runPromiseExit(
    Command.run(contentCommand, cliOptions).pipe(Effect.tapError(reportFailure), Effect.provide(proofServices)),
  );
  process.exitCode = Exit.isSuccess(exit) ? 0 : 1;
}
