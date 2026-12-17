#!/usr/bin/env node
// From app/: node scripts/search-dev-proof/category.mts --apply --sha <DEV storefront edge SHA> --product-query <text> --product-id <UUID>
import { Console, DateTime, Effect, Exit, Option, Redacted, Schema } from 'effect';
import { Command, Flag } from 'effect/cli';

import {
  StorefrontProductSearchRequestSchema,
  StorefrontSearchProductSchema,
  StorefrontSearchResponseSchema,
  StorefrontSearchSuggestionsResponseSchema,
} from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import { CreateProductCategoryPayloadSchema } from '../../verticals/catalog/shared/actions/create-product-category.ts';
import { GovernDiscoveryAuthorityPayloadSchema } from '../../verticals/catalog/shared/actions/govern-discovery-authority.ts';
import { RetireProductCategoryPayloadSchema } from '../../verticals/catalog/shared/actions/retire-product-category.ts';
import { executeCreateProductCategoryWithAuthorization } from '../../verticals/catalog/src/api/create-product-category-action-client.ts';
import { executeGovernDiscoveryAuthorityWithAuthorization } from '../../verticals/catalog/src/api/govern-discovery-authority-action-client.ts';
import { executeRetireProductCategoryWithAuthorization } from '../../verticals/catalog/src/api/retire-product-category-action-client.ts';
import { governedAction } from '../search-local/owner-call.mts';
import { runToken } from '../search-local/seed-data.mts';
import {
  failed,
  cliOptions,
  proofFlags,
  proofServices,
  refuse,
  reportFailure,
  tenantId,
  withGuestProof,
} from './guest-proof.mts';
import type { GuestProof } from './guest-proof.mts';
import { decodeAnswer } from './http.mts';
import { OWNER_ACTOR, reason, STOREFRONT_LOCALE as language } from './seed.mts';
import { typedPrefix } from './staff.mts';
import { productsOf, questionOf } from './storefront.mts';

/** The unrelated product is a read-only control; never assign it to the new category. */
export const prove = Effect.fn('CategoryProof.run')(function* prove(
  { action, pinned, progress, read, runId }: GuestProof,
  productId: string,
  query: string,
) {
  const effectiveFrom = DateTime.formatIso(yield* DateTime.now);
  const word = runToken(runId);
  const name = `Kategorie ${word}`;
  const label = `Šroubováky ${word}`;
  const verify = Effect.fn('CategoryProof.verify')(function* verify(
    ...[stage, categoryId]: [stage: 'baseline' | 'before grant' | 'retired'] | [stage: 'approved', categoryId: string]
  ) {
    for (let attempt = 1; ; attempt += 1) {
      const listing = productsOf('listing', yield* read('listing', query));
      if (!Option.exists(listing, ({ productIds }) => productIds.some((id) => id === productId))) {
        return yield* failed(stage, 'unrelated product still listed');
      }
      const full = Option.getOrUndefined(decodeAnswer(StorefrontSearchResponseSchema, yield* read('full', word)));
      if (full?.state !== 'results' || full.categories.state !== 'ready') {
        return yield* failed(stage, 'ready category results');
      }
      const suggestions = Option.getOrUndefined(
        decodeAnswer(StorefrontSearchSuggestionsResponseSchema, yield* read('suggestions', typedPrefix(word))),
      );
      const categories =
        suggestions?.state === 'suggestions'
          ? suggestions.groups.find((item) => item.group === 'CATEGORIES')
          : undefined;
      if (categories === undefined) {
        return yield* failed(stage, 'category suggestions');
      }
      const groups = [full.categories.items, categories.items];
      // Only a healthy, still-empty read can lag the grant. Never wait out a refusal, wrong hit or stale retirement.
      if (
        groups.some(
          (items) => items.length > 1 || items.some((hit) => hit.categoryId !== categoryId || hit.name !== label),
        )
      ) {
        return yield* failed(
          stage,
          categoryId === undefined ? 'no category hits' : 'exact approved Czech label and ID',
        );
      }
      if (categoryId === undefined || groups.every((items) => items.length === 1)) {
        return attempt;
      }
      if (attempt === 10) {
        return yield* failed(stage, 'publication on both routes');
      }
      yield* Effect.sleep('1 second');
    }
  });

  const why = reason({ runId });
  yield* verify('baseline');
  const create = Effect.gen(function* create() {
    const { category, changed } = yield* governedAction({
      ...action('create-guest-category'),
      candidate: { name, reason: why },
      execute: executeCreateProductCategoryWithAuthorization,
      schema: CreateProductCategoryPayloadSchema,
    });
    if (
      !changed ||
      category.categoryRef.tenantId !== tenantId ||
      category.name !== name ||
      category.parentRef !== undefined ||
      category.lifecycle !== 'ACTIVE' ||
      category.revision !== 1
    ) {
      return yield* failed('create category', 'fresh Demo root category');
    }
    yield* progress('Category proof created its DEV category', category.categoryRef.resourceId);
    return category;
  });
  const result = yield* Effect.acquireUseRelease(
    create,
    ({ categoryRef }) =>
      Effect.gen(function* publish() {
        yield* verify('before grant');
        const { resourceId, resourceType } = categoryRef;
        const target = { resourceId, resourceType, tenantId };
        const identity = { ...target, field: 'CATEGORY_IDENTITY', scope: 'B2C_GUEST_DISCOVERY' } as const;
        const title = { ...identity, field: 'CATEGORY_LABEL', language } as const;
        const grant = (field: typeof identity | typeof title, use: 'DISPLAY' | 'MATCH') => ({
          decision: { effectiveFrom, revision: 1, state: 'GRANTED', target: field, use },
          evidenceRefs: [`${OWNER_ACTOR}:${runId}`],
          expectedRevision: 0,
          kind: 'FIELD_GRANT',
        });
        const changes = [
          {
            decision: { ...target, label, locale: language, revision: 1, state: 'APPROVED' },
            expectedRevision: 0,
            kind: 'LOCALIZED_LABEL',
          },
          grant(identity, 'DISPLAY'),
          grant(title, 'DISPLAY'),
          grant(title, 'MATCH'),
        ];
        const approved = yield* governedAction({
          ...action('approve-guest-category'),
          candidate: { changes, reason: why },
          execute: executeGovernDiscoveryAuthorityWithAuthorization,
          schema: GovernDiscoveryAuthorityPayloadSchema,
        });
        if (
          approved.changes.length !== changes.length ||
          approved.changes.some((change, i) => change.kind !== changes[i]?.kind || change.revision !== 1)
        ) {
          return yield* failed('approve category', 'new label and all three grants');
        }
        return { categoryId: resourceId, publicationAttempts: yield* verify('approved', resourceId) };
      }),
    ({ categoryRef, revision }) =>
      Effect.gen(function* retire() {
        const unconfirmed = failed(
          `retire category ${categoryRef.resourceId}`,
          `retirement of revision ${String(revision)}`,
        );
        const { category, changed } = yield* governedAction({
          ...action('retire-guest-category'),
          candidate: { categoryRef, expectedRevision: revision, reason: why },
          execute: executeRetireProductCategoryWithAuthorization,
          schema: RetireProductCategoryPayloadSchema,
        }).pipe(Effect.mapError(() => unconfirmed));
        if (
          !changed ||
          category.categoryRef.tenantId !== tenantId ||
          category.categoryRef.resourceId !== categoryRef.resourceId ||
          category.lifecycle !== 'RETIRED' ||
          category.revision !== revision + 1
        ) {
          return yield* unconfirmed;
        }
        return yield* Effect.void;
      }),
  );
  yield* verify('retired');
  yield* pinned;
  return result;
});

export const categoryCommand = Command.make(
  'category',
  {
    ...proofFlags,
    productId: Flag.String('product-id').pipe(Flag.withDescription('UUID of an existing unrelated Demo product')),
    productQuery: Flag.Redacted('product-query').pipe(Flag.withDescription('Czech query that lists that product')),
  },
  (flags) => {
    const query = Redacted.value(flags.productQuery);
    if (
      !Schema.is(StorefrontSearchProductSchema.fields.productId)(flags.productId) ||
      query.trim().length === 0 ||
      !Schema.is(StorefrontProductSearchRequestSchema)(questionOf('listing', query))
    ) {
      return Effect.fail(refuse('Require a valid product UUID and a non-empty storefront query.'));
    }
    return withGuestProof('catalog', flags, (proof) =>
      prove(proof, flags.productId, query).pipe(
        Effect.flatMap(({ categoryId, publicationAttempts }) =>
          Console.log(
            `PASS DEV Category ${flags.sha}: category ${categoryId} verified and retired; publication attempts: ${String(publicationAttempts)}.`,
          ),
        ),
      ),
    );
  },
);

if (import.meta.main) {
  const exit = await Effect.runPromiseExit(
    Command.run(categoryCommand, cliOptions).pipe(Effect.tapError(reportFailure), Effect.provide(proofServices)),
  );
  process.exitCode = Exit.isSuccess(exit) ? 0 : 1;
}
