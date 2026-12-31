import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import { trustedNow } from '@app/core-runtime';
import type { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import { and, desc, eq, or } from 'drizzle-orm';
import { DateTime, Effect, Equal, Match, Option, Schema, Struct } from 'effect';

/* oxlint-disable perfectionist/sort-objects, anti-slop/no-conditional-empty-object-spread -- Typed Drizzle insert order follows relational keys; optional result fields are omitted to preserve absence. expires: 2027-03-31. */

import type { ProductRef } from '@app/catalog-selection-contracts/resources/product';
import type { VariantRef } from '@app/catalog-selection-contracts/resources/variant';
import type { CreateProductPayload } from '../../shared/actions/create-product.ts';
import { StoredCatalogLocaleSchema, CatalogLocaleSchema } from '../../shared/domain/product-descriptive-facts.ts';
import { isCatalogSourceRevision } from '../../shared/domain/catalog-source-correlation.ts';
import type { CatalogSourceRevision } from '../../shared/domain/catalog-source-correlation.ts';
import { decideSourceFact } from './catalog-source-fact-heads.ts';
import { catalogSourceProductIntentMatches } from './catalog-source-product-intent.ts';
import { writeSellableStaffEntries } from '../services/catalog-sellable-staff-index.service.ts';
import { writeStoredProductStaffEntry } from '../services/catalog-staff-index.service.ts';
import { productStaffColumns, productStaffRowOf } from './catalog-staff-rows.ts';
import {
  productLocalizedFactRevisions,
  productLocalizedFacts,
  products,
  productVariants,
  variantLocalizedFactRevisions,
  variantLocalizedFacts,
} from '../database/schema.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];
interface Facts {
  readonly description?: string;
  readonly name?: string;
  /** Held for Products only; a Variant has no short description. */
  readonly shortDescription?: string;
}
interface Change {
  readonly actionInvocationId: string;
  readonly evidenceRefs: readonly string[];
  /** The revision the caller read, or a source's claim that the text is as its own record left it. */
  readonly expectedRevision: CatalogSourceRevision | number;
  readonly locale: string;
  readonly principalId: string;
  readonly reason: string;
  readonly value: { readonly kind: 'REMOVE' } | { readonly facts: Facts; readonly kind: 'SET' };
}
export type ProductLocalizedChange = Change & {
  readonly productRef: ProductRef;
  readonly sourceProduct?: CreateProductPayload | undefined;
};
export type VariantLocalizedChange = Change & { readonly productRef: ProductRef; readonly variantRef: VariantRef };
export type LocalizedFactOutcome =
  | { readonly kind: 'CHANGED' | 'REPLAYED' | 'UNCHANGED'; readonly revision: number }
  | { readonly kind: 'NOT_FOUND' | 'INVALID' | 'TEXT_MINIMUM_CONFLICT' }
  | { readonly actualRevision: number; readonly kind: 'STALE' };
export type LocalizedFactLookup =
  | { readonly kind: 'MISSING_TRANSLATION'; readonly locale: string; readonly revision: number }
  | {
      readonly description?: string;
      readonly kind: 'PRESENT';
      readonly locale: string;
      readonly name?: string;
      readonly revision: number;
    };

export class LocalizedFactsPersistenceUnavailable extends Schema.TaggedError<LocalizedFactsPersistenceUnavailable>()(
  'LocalizedFactsPersistenceUnavailable',
  { code: Schema.Literal('localized_facts_persistence_unavailable'), reason: Schema.String },
) {}

const unavailable = (cause?: unknown) => {
  const failure = new LocalizedFactsPersistenceUnavailable({
    code: 'localized_facts_persistence_unavailable',
    reason: 'Localized Catalog facts are temporarily unavailable',
  });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  }
  return failure;
};
const uuid = (value: string) => Schema.is(Schema.String.check(Schema.isUUID()))(value);
const canonicalLocale = Schema.is(CatalogLocaleSchema);
const storedLocale = Schema.is(StoredCatalogLocaleSchema);
const validText = (value: string | undefined, limit: number) =>
  value === undefined || (value.length > 0 && value.length <= limit && value === value.trim());
const validChange = (input: Change) => {
  const facts = input.value.kind === 'SET' ? input.value.facts : undefined;
  return (
    uuid(input.actionInvocationId) &&
    uuid(input.principalId) &&
    (isCatalogSourceRevision(input.expectedRevision) ||
      (Number.isSafeInteger(input.expectedRevision) && input.expectedRevision >= 0)) &&
    canonicalLocale(input.locale) &&
    input.reason.length > 0 &&
    validText(input.reason, 1000) &&
    input.evidenceRefs.every((ref) => validText(ref, 300)) &&
    (facts === undefined ||
      ((facts.name !== undefined || facts.description !== undefined) &&
        validText(facts.name, 240) &&
        validText(facts.description, 4000) &&
        validText(facts.shortDescription, 1000)))
  );
};
/** Whether a recorded revision is the one the command writes. A source names none, so any it wrote is. */
const wroteRevision = ({ expectedRevision }: Change, revision: number) =>
  isCatalogSourceRevision(expectedRevision) || revision === expectedRevision + 1;
const validProduct = (ref: ProductRef, tenantId: string) =>
  ref.tenantId === tenantId &&
  ref.moduleId === 'commerce.catalog' &&
  ref.resourceType === 'commerce.catalog.product' &&
  uuid(ref.resourceId);
const validVariant = (ref: VariantRef, tenantId: string) =>
  ref.tenantId === tenantId &&
  ref.moduleId === 'commerce.catalog' &&
  ref.resourceType === 'commerce.catalog.variant' &&
  uuid(ref.resourceId);
const rowValue = (input: Change) => ({
  description: input.value.kind === 'SET' ? (input.value.facts.description ?? null) : null,
  name: input.value.kind === 'SET' ? (input.value.facts.name ?? null) : null,
  state: input.value.kind === 'SET' ? 'SET' : 'REMOVED',
});
interface Stored {
  readonly description: string | null;
  readonly name: string | null;
  readonly shortDescription?: string | null;
  readonly state: string;
}
/** Whether a stored text is exactly the one a command writes. */
const holdsText = (row: Stored | undefined, value: Stored): boolean =>
  row !== undefined && Struct.keys(value).every((key) => row[key] === value[key]);
/** The newest text a source wrote or confirmed, compared with the one it states now. */
const statedText =
  (value: Stored) =>
  ([row]: readonly (Stored & { readonly revision: number })[]) =>
    Option.fromUndefinedOr(row).pipe(
      Option.map((stated) => ({ restated: holdsText(stated, value), revision: stated.revision })),
    );
const productRowValue = (input: Change) => ({
  ...rowValue(input),
  shortDescription: input.value.kind === 'SET' ? (input.value.facts.shortDescription ?? null) : null,
});
const hasOtherName = (
  rows: readonly { readonly locale: string; readonly name: string | null; readonly state: string }[],
  locale: string,
) =>
  rows.some((row) => row.locale !== locale && row.state === 'SET' && row.name !== null && row.name.trim().length > 0);
const lookup = (
  row:
    | {
        readonly currentRevision: number;
        readonly description: string | null;
        readonly name: string | null;
        readonly state: string;
      }
    | undefined,
  locale: string,
): LocalizedFactLookup =>
  row === undefined || row.state === 'REMOVED'
    ? { kind: 'MISSING_TRANSLATION', locale, revision: row?.currentRevision ?? 0 }
    : {
        kind: 'PRESENT',
        locale,
        revision: row.currentRevision,
        ...(row.name === null ? {} : { name: row.name }),
        ...(row.description === null ? {} : { description: row.description }),
      };

/** Core installs tenant scope before constructing this transaction-bound owner service. */
export const localizedProductFactsPersistenceForScope = (transaction: ScopedTransaction, scope: OperationalScope) => {
  const { tenantId } = scope;
  const productWhere = (productId: string, locale: string) =>
    and(
      eq(productLocalizedFacts.tenantId, tenantId),
      eq(productLocalizedFacts.productId, productId),
      eq(productLocalizedFacts.locale, locale),
    );
  const variantWhere = (productId: string, variantId: string, locale: string) =>
    and(
      eq(variantLocalizedFacts.tenantId, tenantId),
      eq(variantLocalizedFacts.productId, productId),
      eq(variantLocalizedFacts.variantId, variantId),
      eq(variantLocalizedFacts.locale, locale),
    );
  const readProduct = Effect.fn('LocalizedFacts.readProduct')(function* readProduct(ref: ProductRef, locale: string) {
    if (!validProduct(ref, tenantId) || !storedLocale(locale)) {
      return { kind: 'MISSING_TRANSLATION', locale, revision: 0 } as const;
    }
    const [owner] = yield* transaction
      .select({ productId: products.productId })
      .from(products)
      .where(and(eq(products.tenantId, tenantId), eq(products.productId, ref.resourceId)))
      .limit(1);
    if (owner === undefined) {
      return { kind: 'MISSING_TRANSLATION', locale, revision: 0 } as const;
    }
    const [row] = yield* transaction
      .select()
      .from(productLocalizedFacts)
      .where(productWhere(ref.resourceId, locale))
      .limit(1);
    return lookup(row, locale);
  }, Effect.mapError(unavailable));
  const readVariant = Effect.fn('LocalizedFacts.readVariant')(function* readVariant(
    productRef: ProductRef,
    variantRef: VariantRef,
    locale: string,
  ) {
    if (!validProduct(productRef, tenantId) || !validVariant(variantRef, tenantId) || !storedLocale(locale)) {
      return { kind: 'MISSING_TRANSLATION', locale, revision: 0 } as const;
    }
    const [owner] = yield* transaction
      .select({ variantId: productVariants.variantId })
      .from(productVariants)
      .where(
        and(
          eq(productVariants.tenantId, tenantId),
          eq(productVariants.productId, productRef.resourceId),
          eq(productVariants.variantId, variantRef.resourceId),
        ),
      )
      .limit(1);
    if (owner === undefined) {
      return { kind: 'MISSING_TRANSLATION', locale, revision: 0 } as const;
    }
    const [row] = yield* transaction
      .select()
      .from(variantLocalizedFacts)
      .where(variantWhere(productRef.resourceId, variantRef.resourceId, locale))
      .limit(1);
    return lookup(row, locale);
  }, Effect.mapError(unavailable));
  /**
   * Whether the change may write the next revision: the caller read the current one, or it is a source whose record
   * last left the text as it is. Otherwise the outcome that ends the command.
   */
  const admitChange = Effect.fn('LocalizedFacts.admitChange')(function* admitChange(
    input: Change,
    target: { readonly productId: string; readonly variantId?: string },
    current: Parameters<typeof decideSourceFact<LocalizedFactsPersistenceUnavailable>>[4],
  ): Effect.fn.Return<
    | { readonly record: (revision: number) => Effect.Effect<void, LocalizedFactsPersistenceUnavailable> }
    | { readonly settled: LocalizedFactOutcome },
    LocalizedFactsPersistenceUnavailable
  > {
    if (!isCatalogSourceRevision(input.expectedRevision)) {
      return current.revision === input.expectedRevision
        ? { record: () => Effect.void }
        : { settled: { kind: 'STALE', actualRevision: current.revision } };
    }
    const decision = yield* decideSourceFact(
      transaction,
      scope,
      input.expectedRevision,
      { ...target, fact: `TEXT:${input.locale}` },
      current,
      unavailable,
    );
    return Match.value(decision).pipe(
      Match.discriminatorsExhaustive('kind')({
        APPLY: ({ record }) => ({ record }),
        UNBOUND: () => ({ settled: { kind: 'INVALID' as const } }),
        UNCHANGED: () => ({ settled: { kind: 'UNCHANGED' as const, revision: current.revision } }),
        UNSEEN_CHANGE: () => ({ settled: { kind: 'STALE' as const, actualRevision: current.revision } }),
      }),
    );
  });
  /* oxlint-disable eslint/complexity -- One transactional CAS includes owner lock, invocation replay, ACTIVE-name invariant and append-only evidence; one point over advisory threshold. expires: 2027-03-31. */
  const changeProduct = Effect.fn('LocalizedFacts.changeProduct')(function* changeProduct(
    input: ProductLocalizedChange,
  ): Effect.fn.Return<LocalizedFactOutcome, LocalizedFactsPersistenceUnavailable, CoreSearchStaffWriters> {
    if (!validProduct(input.productRef, tenantId) || !validChange(input)) {
      return { kind: 'INVALID' };
    }
    const productId = input.productRef.resourceId;
    const [owner] = yield* transaction
      .select(productStaffColumns)
      .from(products)
      .where(and(eq(products.tenantId, tenantId), eq(products.productId, productId)))
      .for('update')
      .limit(1)
      .pipe(Effect.mapError(unavailable));
    if (owner === undefined) {
      return { kind: 'NOT_FOUND' };
    }
    const sourceMatches = yield* catalogSourceProductIntentMatches(transaction, scope, {
      productRef: input.productRef,
      sourceProduct: input.sourceProduct,
    }).pipe(Effect.mapError(unavailable));
    if (input.sourceProduct !== undefined && (!sourceMatches || owner.lifecycleState === 'RETIRED')) {
      return { kind: 'INVALID' };
    }
    const [prior] = yield* transaction
      .select()
      .from(productLocalizedFactRevisions)
      .where(
        and(
          eq(productLocalizedFactRevisions.tenantId, tenantId),
          eq(productLocalizedFactRevisions.actionInvocationId, input.actionInvocationId),
        ),
      )
      .limit(1)
      .pipe(Effect.mapError(unavailable));
    const value = productRowValue(input);
    if (prior !== undefined) {
      return prior.productId === productId &&
        prior.locale === input.locale &&
        prior.state === value.state &&
        prior.name === value.name &&
        prior.description === value.description &&
        prior.shortDescription === value.shortDescription &&
        prior.actingPrincipalId === input.principalId &&
        wroteRevision(input, prior.revision) &&
        prior.reason === input.reason &&
        Equal.equals(prior.evidenceRefs, input.evidenceRefs)
        ? { kind: 'REPLAYED', revision: prior.revision }
        : { kind: 'INVALID' };
    }
    // Every writer of these rows holds the Product row lock taken above, so one read of all locales serves the
    // revision check, the last-name check and the staff entry.
    const held = yield* transaction
      .select()
      .from(productLocalizedFacts)
      .where(and(eq(productLocalizedFacts.tenantId, tenantId), eq(productLocalizedFacts.productId, productId)))
      .pipe(Effect.mapError(unavailable));
    const current = held.find(({ locale }) => locale === input.locale);
    const actualRevision = current?.currentRevision ?? 0;
    const same = holdsText(current, value);
    if (sourceMatches && input.expectedRevision === 0 && actualRevision === 1 && same) {
      return { kind: 'REPLAYED', revision: actualRevision };
    }
    const admitted = yield* admitChange(
      input,
      { productId },
      {
        revision: actualRevision,
        same,
        stated: (principalId, confirmedRevision) =>
          transaction
            .select()
            .from(productLocalizedFactRevisions)
            .where(
              and(
                eq(productLocalizedFactRevisions.tenantId, tenantId),
                eq(productLocalizedFactRevisions.productId, productId),
                eq(productLocalizedFactRevisions.locale, input.locale),
                or(
                  eq(productLocalizedFactRevisions.actingPrincipalId, principalId),
                  eq(productLocalizedFactRevisions.revision, confirmedRevision),
                ),
              ),
            )
            .orderBy(desc(productLocalizedFactRevisions.revision))
            .limit(1)
            .pipe(Effect.mapError(unavailable), Effect.map(statedText(value))),
      },
    );
    if ('settled' in admitted) {
      return admitted.settled;
    }
    if (owner.lifecycleState === 'ACTIVE' && value.name === null && !hasOtherName(held, input.locale)) {
      return { kind: 'TEXT_MINIMUM_CONFLICT' };
    }
    const revision = actualRevision + 1;
    if (current === undefined) {
      yield* transaction
        .insert(productLocalizedFacts)
        .values({ tenantId, productId, locale: input.locale, currentRevision: revision, ...value })
        .pipe(Effect.mapError(unavailable));
    } else {
      const updatedAt = DateTime.toDate(yield* trustedNow.pipe(Effect.orDie));
      yield* transaction
        .update(productLocalizedFacts)
        .set({ currentRevision: revision, updatedAt, ...value })
        .where(productWhere(productId, input.locale))
        .pipe(Effect.mapError(unavailable));
    }
    yield* transaction
      .insert(productLocalizedFactRevisions)
      .values({
        locale: input.locale,
        productId,
        revision,
        tenantId,
        ...value,
        actingPrincipalId: input.principalId,
        actionInvocationId: input.actionInvocationId,
        evidenceRefs: [...input.evidenceRefs],
        reason: input.reason,
      })
      .pipe(Effect.mapError(unavailable));
    yield* admitted.record(revision);
    // The changed localized name or description reaches the Product's staff search entry in this same transaction.
    const stored = [
      ...held.flatMap(({ currentRevision, description, locale, name, state }) =>
        locale === input.locale ? [] : [{ description, locale, name, revision: currentRevision, state }],
      ),
      { ...rowValue(input), locale: input.locale, revision },
    ];
    yield* writeStoredProductStaffEntry(transaction, scope, productStaffRowOf(owner, stored), unavailable);
    return { kind: 'CHANGED', revision };
  });
  /* oxlint-enable eslint/complexity */
  const changeVariant = Effect.fn('LocalizedFacts.changeVariant')(function* changeVariant(
    input: VariantLocalizedChange,
  ): Effect.fn.Return<LocalizedFactOutcome, LocalizedFactsPersistenceUnavailable, CoreSearchStaffWriters> {
    if (!validProduct(input.productRef, tenantId) || !validVariant(input.variantRef, tenantId) || !validChange(input)) {
      return { kind: 'INVALID' };
    }
    const productId = input.productRef.resourceId;
    const variantId = input.variantRef.resourceId;
    const [owner] = yield* transaction
      .select({ variantId: productVariants.variantId })
      .from(productVariants)
      .where(
        and(
          eq(productVariants.tenantId, tenantId),
          eq(productVariants.productId, productId),
          eq(productVariants.variantId, variantId),
        ),
      )
      .for('update')
      .limit(1)
      .pipe(Effect.mapError(unavailable));
    if (owner === undefined) {
      return { kind: 'NOT_FOUND' };
    }
    const [prior] = yield* transaction
      .select()
      .from(variantLocalizedFactRevisions)
      .where(
        and(
          eq(variantLocalizedFactRevisions.tenantId, tenantId),
          eq(variantLocalizedFactRevisions.actionInvocationId, input.actionInvocationId),
        ),
      )
      .limit(1)
      .pipe(Effect.mapError(unavailable));
    const value = rowValue(input);
    if (prior !== undefined) {
      return prior.productId === productId &&
        prior.variantId === variantId &&
        prior.locale === input.locale &&
        prior.state === value.state &&
        prior.name === value.name &&
        prior.description === value.description &&
        prior.actingPrincipalId === input.principalId &&
        wroteRevision(input, prior.revision) &&
        prior.reason === input.reason &&
        Equal.equals(prior.evidenceRefs, input.evidenceRefs)
        ? { kind: 'REPLAYED', revision: prior.revision }
        : { kind: 'INVALID' };
    }
    const [current] = yield* transaction
      .select()
      .from(variantLocalizedFacts)
      .where(variantWhere(productId, variantId, input.locale))
      .for('update')
      .limit(1)
      .pipe(Effect.mapError(unavailable));
    const actualRevision = current?.currentRevision ?? 0;
    const admitted = yield* admitChange(
      input,
      { productId, variantId },
      {
        revision: actualRevision,
        same: holdsText(current, value),
        stated: (principalId, confirmedRevision) =>
          transaction
            .select()
            .from(variantLocalizedFactRevisions)
            .where(
              and(
                eq(variantLocalizedFactRevisions.tenantId, tenantId),
                eq(variantLocalizedFactRevisions.productId, productId),
                eq(variantLocalizedFactRevisions.variantId, variantId),
                eq(variantLocalizedFactRevisions.locale, input.locale),
                or(
                  eq(variantLocalizedFactRevisions.actingPrincipalId, principalId),
                  eq(variantLocalizedFactRevisions.revision, confirmedRevision),
                ),
              ),
            )
            .orderBy(desc(variantLocalizedFactRevisions.revision))
            .limit(1)
            .pipe(Effect.mapError(unavailable), Effect.map(statedText(value))),
      },
    );
    if ('settled' in admitted) {
      return admitted.settled;
    }
    const revision = actualRevision + 1;
    if (current === undefined) {
      yield* transaction
        .insert(variantLocalizedFacts)
        .values({ tenantId, productId, variantId, locale: input.locale, currentRevision: revision, ...value })
        .pipe(Effect.mapError(unavailable));
    } else {
      const updatedAt = DateTime.toDate(yield* trustedNow.pipe(Effect.orDie));
      yield* transaction
        .update(variantLocalizedFacts)
        .set({ currentRevision: revision, updatedAt, ...value })
        .where(variantWhere(productId, variantId, input.locale))
        .pipe(Effect.mapError(unavailable));
    }
    yield* transaction
      .insert(variantLocalizedFactRevisions)
      .values({
        locale: input.locale,
        productId,
        revision,
        tenantId,
        variantId,
        ...value,
        actingPrincipalId: input.principalId,
        actionInvocationId: input.actionInvocationId,
        evidenceRefs: [...input.evidenceRefs],
        reason: input.reason,
      })
      .pipe(Effect.mapError(unavailable));
    yield* admitted.record(revision);
    // The changed localized name reaches the Variant's staff search entry in this same transaction.
    yield* writeSellableStaffEntries(transaction, scope, { variantIds: [variantId] }, unavailable);
    return { kind: 'CHANGED', revision };
  });
  return { changeProduct, changeVariant, readProduct, readVariant };
};
