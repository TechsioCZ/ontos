import type { SaveRevisionPayloadSchema } from '../../shared/action-contracts.ts';
import { SaveRevisionResultSchema } from '../../shared/action-contracts.ts';
import { Schema, Effect, Context } from 'effect';
import type { ContentKind } from '@app/content-contracts/content';
import type { ContentScope } from '@app/content-contracts/scope';
import type { ProductSubject } from '@app/content-contracts/subject';
import { asc, eq } from 'drizzle-orm';

import { changeSelectionAction } from '../../src/actions/change-selection.action.ts';
import { createContentAction } from '../../src/actions/create-content.action.ts';
import { createVariantAction } from '../../src/actions/create-variant.action.ts';
import { publishRevisionAction } from '../../src/actions/publish-revision.action.ts';
import { saveRevisionAction } from '../../src/actions/save-revision.action.ts';
import { withdrawPublicationAction } from '../../src/actions/withdraw-publication.action.ts';
import { publishedContentRead } from '../../src/api/published-content.read.ts';
import { selectionEvents, useSelections } from '../../src/database/schema.ts';
import type { StorefrontVerification } from '../../src/domain/resolution.ts';
import { StorefrontContextVerifier } from '../../src/integrations/storefront-context-verifier.ts';
import type { StorefrontConfirmation } from '../../src/integrations/storefront-context-verifier.ts';
import type { ContentActions } from './actions.fixture.ts';
import type { ContentTestDatabase } from './persistence.fixture.ts';

/**
 * A scripted Storefront answer. It drives a branch of Content only: it is no evidence that Content and Storefront
 * Registry work together.
 */
export const storefrontConfirms = (confirmation: StorefrontConfirmation) =>
  Context.make(StorefrontContextVerifier, {
    confirm: () => Effect.succeed(confirmation),
    verify: () => Effect.succeed(confirmation),
  });

/** The Registry's identity of the application a scripted confirmation is about. */
export const STOREFRONT_REGISTRATION = '55555555-5555-4555-8555-555555555555';

export const storefrontAnswers = (verification: StorefrontConfirmation['verification']) =>
  storefrontConfirms(
    verification === 'ELIGIBLE' ? { storefrontApplicationId: STOREFRONT_REGISTRATION, verification } : { verification },
  );

export type SelectionTarget = typeof changeSelectionAction.descriptor.payloadSchema.Encoded.target;
type Choice = { readonly choice: 'VARIANT'; readonly variantId: string } | { readonly choice: 'NONE' | 'UNSET' };

export interface DraftTarget {
  readonly contentId: string;
  readonly variantId: string;
}

/** The draft payload over the stated head; the first revision of a variant states none. */
export const savedRevision = Schema.decodeUnknownSync(SaveRevisionResultSchema);
export const draftPayload = (
  { contentId, variantId }: DraftTarget,
  document: typeof SaveRevisionPayloadSchema.Encoded.document,
  expectedHeadRevisionId?: string,
) =>
  expectedHeadRevisionId === undefined
    ? { contentId, document, variantId }
    : { contentId, document, expectedHeadRevisionId, variantId };

interface VariantOptions {
  readonly contentId?: string;
  readonly kind?: ContentKind;
  readonly language?: string;
  readonly scope?: ContentScope;
}

interface ReadInput {
  readonly expectedContentId?: string;
  readonly language?: string;
  readonly storefront?: StorefrontVerification;
  readonly subject?: ProductSubject;
  readonly target?: ContentScope;
  readonly useKey?: string;
}

/** The request context whose exact target this is. */
const contextOf = (target: SelectionTarget) => {
  if (target.kind === 'TENANT') {
    return {};
  }
  return target.kind === 'CHANNEL'
    ? { channel: target.channel }
    : { channel: target.channel, storefrontAppId: target.storefrontAppId };
};

type PublishedAnswer = Effect.Success<ReturnType<typeof publishedAnswer>>;

/** The published read of `published-content`, run through Core's read runtime as the fixture's manager. */
const publishedAnswer = (actions: ContentActions, input: ReadInput) => {
  const {
    expectedContentId,
    language = 'cs',
    storefront = 'OWNER_UNAVAILABLE',
    subject,
    target = { kind: 'TENANT' },
    useKey = 'about-us',
  } = input;
  const context = contextOf(target);
  const use = subject === undefined ? { useKey } : { subject, useKey };
  const asked = { context, language, use };
  return actions
    .read(
      publishedContentRead,
      expectedContentId === undefined
        ? asked
        : {
            ...asked,
            expectedContentRef: {
              moduleId: 'commerce.content',
              resourceId: expectedContentId,
              resourceType: 'commerce.content.content',
              tenantId: actions.tenantId,
            },
          },
    )
    .pipe(Effect.provideContext(storefrontAnswers(storefront)));
};

/** What a published answer shows, by the ids the Actions returned. */
const shownBy = (answer: PublishedAnswer) => {
  if (answer.outcome === 'PUBLISHED') {
    return {
      contentId: answer.contentRef.resourceId,
      outcome: answer.outcome,
      revisionId: answer.revisionRef.resourceId,
      variantId: answer.variantRef.resourceId,
    };
  }
  return answer.outcome === 'SELECTED_NOT_PUBLISHED' || answer.outcome === 'SELECTED_WITHDRAWN'
    ? { contentId: answer.contentRef.resourceId, outcome: answer.outcome, variantId: answer.variantRef.resourceId }
    : { outcome: answer.outcome };
};

/** Content as the Actions store it for one Tenant, read back through the published read. */
export const contentModel = (actions: ContentActions, database: ContentTestDatabase) => {
  const { tenantId } = actions;

  const variantOf = Effect.fn('ContentTest.variantOf')(function* newVariant(options: VariantOptions = {}) {
    const { kind = 'PAGE', language = 'cs', scope = { kind: 'TENANT' } } = options;
    const contentId =
      options.contentId ??
      (yield* actions.run(createContentAction, { internalName: `${kind} ${language}`, kind })).contentId;
    const { variantId } = yield* actions.run(createVariantAction, { contentId, language, scope });
    return { contentId, variantId };
  });

  const save = (target: DraftTarget, title: string, expectedHeadRevisionId?: string) =>
    actions
      .run(saveRevisionAction, draftPayload(target, { blocks: [], title }, expectedHeadRevisionId))
      .pipe(Effect.map(savedRevision));

  const publish = (
    { contentId, variantId }: DraftTarget,
    revisionId: string,
    expectedPublicationVersion = 0,
    idempotencyKey?: string,
  ) =>
    actions.run(
      publishRevisionAction,
      { contentId, expectedPublicationVersion, revisionId, variantId },
      idempotencyKey,
    );
  const withdraw = (
    { contentId, variantId }: DraftTarget,
    expectedPublicationVersion: number,
    idempotencyKey?: string,
  ) => actions.run(withdrawPublicationAction, { contentId, expectedPublicationVersion, variantId }, idempotencyKey);

  /** A variant with one saved and published revision. */
  const publishedVariant = Effect.fn('ContentTest.publishedVariant')(function* newPublished(
    options: VariantOptions = {},
  ) {
    const variant = yield* variantOf(options);
    const { revisionId } = yield* save(variant, 'Zveřejněný text');
    yield* publish({ contentId: variant.contentId, variantId: variant.variantId }, revisionId);
    return { ...variant, revisionId };
  });

  const select = (
    input: Choice & {
      readonly expectedVersion?: number;
      readonly idempotencyKey?: string;
      readonly language?: string;
      readonly target?: SelectionTarget;
      readonly useKey?: string;
      readonly verifier?: Context.Context<StorefrontContextVerifier>;
    },
  ) => {
    const {
      expectedVersion = 0,
      idempotencyKey,
      language = 'cs',
      target = { kind: 'TENANT' },
      useKey = 'about-us',
      verifier = storefrontAnswers('OWNER_UNAVAILABLE'),
      ...choice
    } = input;
    return actions
      .run(changeSelectionAction, { ...choice, expectedVersion, language, target, use: { useKey } }, idempotencyKey)
      .pipe(Effect.provideContext(verifier));
  };

  const selectionsOf = database.inTenant(tenantId, (transaction) =>
    transaction.select().from(useSelections).where(eq(useSelections.tenantId, tenantId)),
  );
  const historyOf = database.inTenant(tenantId, (transaction) =>
    transaction
      .select()
      .from(selectionEvents)
      .where(eq(selectionEvents.tenantId, tenantId))
      .orderBy(asc(selectionEvents.changePosition)),
  );
  /**
   * What the published read answers for one use, language and context. A Storefront the owner cannot confirm is the
   * read's retryable failure, named here by its outcome.
   */
  const read = (input: ReadInput) =>
    publishedAnswer(actions, input).pipe(
      Effect.map(shownBy),
      Effect.catchTag('ReadHandlerUnavailable', (failure) =>
        input.target?.kind === 'STOREFRONT' && (input.storefront ?? 'OWNER_UNAVAILABLE') === 'OWNER_UNAVAILABLE'
          ? Effect.succeed({ outcome: 'OWNER_UNAVAILABLE' as const })
          : Effect.fail(failure),
      ),
    );

  return {
    actions,
    database,
    historyOf,
    publish,
    publishedVariant,
    read,
    save,
    select,
    selectionsOf,
    tenantId,
    variantOf,
    withdraw,
  };
};
