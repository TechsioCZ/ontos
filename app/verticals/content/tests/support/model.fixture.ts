import type { ContentKind } from '@app/content-contracts/content';
import type { ContentScope } from '@app/content-contracts/scope';
import { subjectKeyOf } from '@app/content-contracts/subject';
import type { ProductSubject } from '@app/content-contracts/subject';
import { asc, eq } from 'drizzle-orm';
import { Effect, Layer } from 'effect';

import { changeSelectionAction } from '../../src/actions/change-selection.action.ts';
import { createContentAction } from '../../src/actions/create-content.action.ts';
import { createVariantAction } from '../../src/actions/create-variant.action.ts';
import { publishRevisionAction } from '../../src/actions/publish-revision.action.ts';
import { saveRevisionAction } from '../../src/actions/save-revision.action.ts';
import { withdrawPublicationAction } from '../../src/actions/withdraw-publication.action.ts';
import { contentVariants, selectionEvents, useSelections } from '../../src/database/schema.ts';
import { scopeOfColumns } from '../../src/database/scope-columns.ts';
import { resolveUse } from '../../src/domain/resolution.ts';
import type {
  Determination,
  ResolutionInput,
  StorefrontVerification,
  VariantPublication,
} from '../../src/domain/resolution.ts';
import {
  StorefrontContextVerifier,
  UnapprovedStorefrontContextVerifierLive,
} from '../../src/integrations/storefront-context-verifier.ts';
import type { ContentActions } from './actions.fixture.ts';
import type { ContentTestDatabase } from './persistence.fixture.ts';

/**
 * A scripted Storefront answer. It drives a branch of Content only: it is no evidence that Content and Storefront
 * Registry work together.
 */
export const storefrontAnswers = (answer: StorefrontVerification) =>
  Layer.succeed(StorefrontContextVerifier, { verify: () => Effect.succeed(answer) });

export type SelectionTarget = typeof changeSelectionAction.descriptor.payloadSchema.Encoded.target;
type Choice = { readonly choice: 'VARIANT'; readonly variantId: string } | { readonly choice: 'NONE' | 'UNSET' };

export interface DraftTarget {
  readonly contentId: string;
  readonly variantId: string;
}

/** The draft payload over the stated head; the first revision of a variant states none. */
export const draftPayload = (
  { contentId, variantId }: DraftTarget,
  document: typeof saveRevisionAction.descriptor.payloadSchema.Encoded.document,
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

type VariantRow = typeof contentVariants.$inferSelect;
type SelectionRow = typeof useSelections.$inferSelect;

const publicationOf = (row: VariantRow): VariantPublication => {
  if (row.publishedRevisionId !== null) {
    return { revisionId: row.publishedRevisionId, state: 'PUBLISHED' };
  }
  return { state: row.publicationState === 'WITHDRAWN' ? 'WITHDRAWN' : 'NEVER_PUBLISHED' };
};

const determinationOf = Effect.fnUntraced(function* determinationOf(
  row: SelectionRow,
  variants: readonly VariantRow[],
) {
  const target = yield* scopeOfColumns({
    channel: row.channel,
    scopeKind: row.targetKind,
    storefrontAppId: row.storefrontAppId,
  });
  const variant = variants.find((candidate) => candidate.id === row.variantId);
  const determination: Determination =
    variant === undefined
      ? { choice: row.choice === 'UNSET' ? 'UNSET' : 'NONE', target }
      : {
          choice: 'VARIANT',
          target,
          variant: { contentId: variant.contentId, publication: publicationOf(variant), variantId: variant.id },
        };
  return determination;
});

const expectedOf = (contentId: string, variants: readonly VariantRow[]): NonNullable<ResolutionInput['expected']> => {
  const held = variants
    .filter((row) => row.contentId === contentId)
    .map((row) => ({ language: row.language, publicationState: publicationOf(row).state }));
  return { content: held.length === 0 ? undefined : { variants: held }, contentId };
};

/** Content as the Actions store it for one Tenant, with the resolution rules applied to the stored rows. */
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
    actions.run(saveRevisionAction, draftPayload(target, { blocks: [], title }, expectedHeadRevisionId));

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
      readonly verifier?: Layer.Layer<StorefrontContextVerifier>;
    },
  ) => {
    const {
      expectedVersion = 0,
      idempotencyKey,
      language = 'cs',
      target = { kind: 'TENANT' },
      useKey = 'about-us',
      verifier = UnapprovedStorefrontContextVerifierLive,
      ...choice
    } = input;
    return actions
      .run(changeSelectionAction, { ...choice, expectedVersion, language, target, use: { useKey } }, idempotencyKey)
      .pipe(Effect.provide(verifier));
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
  const variantRows = database.inTenant(tenantId, (transaction) =>
    transaction.select().from(contentVariants).where(eq(contentVariants.tenantId, tenantId)),
  );

  /** The resolution rules over the rows the Actions stored for one use, language and context target. */
  const read = Effect.fn('ContentTest.read')(function* readUse(input: ReadInput) {
    const {
      expectedContentId,
      language = 'cs',
      storefront,
      subject,
      target = { kind: 'TENANT' },
      useKey = 'about-us',
    } = input;
    const variants = yield* variantRows;
    const subjectKey = subjectKeyOf(subject);
    const rows = (yield* selectionsOf).filter(
      (row) => row.useKey === useKey && row.language === language && row.subjectKey === subjectKey,
    );
    const determinations = yield* Effect.all(
      rows.map((row) => determinationOf(row, variants)),
      { concurrency: 1 },
    );
    const stated = { determinations, language, target };
    const verified = storefront === undefined ? stated : { ...stated, storefront };
    return resolveUse(
      expectedContentId === undefined ? verified : { ...verified, expected: expectedOf(expectedContentId, variants) },
    );
  });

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
