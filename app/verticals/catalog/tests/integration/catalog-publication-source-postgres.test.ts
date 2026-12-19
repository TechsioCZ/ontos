import type {
  CatalogPublicationOffer,
  CatalogPublicationSelection,
  CatalogPublicationSourceResponse,
} from '@app/catalog-selection-contracts/catalog-publication-source';
import { DateTime, Effect, Match, Option, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { catalogMediaPersistenceForScope } from '../../src/persistence/catalog-media-persistence.ts';
import { productConfigurationSelectionImpactForScope } from '../../src/persistence/catalog-selection-change-impact.ts';
import { productConfigurationPersistenceForScope } from '../../src/persistence/product-configuration-persistence.ts';
import { gtinPersistenceForScope } from '../../src/persistence/gtin-persistence.ts';
import { setCompositionBasisForScope } from '../../src/actions/set-composition-action-support.ts';
import { configurationUnitPersistenceForScope } from '../../src/persistence/configuration-unit-persistence.ts';
import { packageActivationPersistenceForScope } from '../../src/persistence/package-activation-persistence.ts';
import { packageContentBasisForTransaction } from '../../src/persistence/package-content-basis.ts';
import { packageOptionPersistenceForScope } from '../../src/persistence/package-option-persistence.ts';
import { packagePersistenceForScope } from '../../src/persistence/package-persistence.ts';
import { productUnitPersistenceForScope } from '../../src/persistence/product-unit-persistence.ts';
import { productUnitTargetBasisForScope } from '../../src/persistence/product-unit-target-basis.ts';
import { CreateConfigurationUnitPayloadSchema } from '../../shared/actions/create-configuration-unit.ts';
import { CreatePackageDefinitionPayloadSchema } from '../../shared/actions/create-package-definition.ts';
import { ReviseConfigurationUnitPayloadSchema } from '../../shared/actions/revise-configuration-unit.ts';
import type { ProductUnitRef } from '@app/catalog-selection-contracts/resources/product-unit';
import { setCompositionPersistenceForScope } from '../../src/persistence/set-composition-persistence.ts';
import { skuPersistenceForScope } from '../../src/persistence/sku-persistence.ts';
import { SetCompositionRevisionSchema } from '../../shared/domain/set-composition.ts';
import type { CatalogSelection } from '@app/catalog-selection-contracts/catalog-selection';
import {
  makePublicationSourceNative,
  publicationSourceEvidenceRefs as evidenceRefs,
  publicationSourceReason as reason,
  publicationSourceServices,
  publicationSourceUuid as uuid,
} from '../support/publication-source-native.ts';
import { produceCatalogSelection } from '../support/retired-sibling-receiver.fixture.ts';

type Answer<Kind extends CatalogPublicationSourceResponse['kind']> = Extract<
  CatalogPublicationSourceResponse,
  { readonly kind: Kind }
>;
const unexpected = ({ kind }: CatalogPublicationSourceResponse) => Effect.die(`Unexpected ${kind} answer`);
const pageOf = (response: CatalogPublicationSourceResponse): Effect.Effect<Answer<'page'>> =>
  response.kind === 'page' ? Effect.succeed(response) : unexpected(response);
const describedOf = (response: CatalogPublicationSourceResponse): Effect.Effect<Answer<'described'>> =>
  response.kind === 'described' ? Effect.succeed(response) : unexpected(response);
const quantifiedOf = (response: CatalogPublicationSourceResponse): Effect.Effect<Answer<'quantified'>> =>
  response.kind === 'quantified' ? Effect.succeed(response) : unexpected(response);
const classifiedOf = (response: CatalogPublicationSourceResponse): Effect.Effect<Answer<'classified'>> =>
  response.kind === 'classified' ? Effect.succeed(response) : unexpected(response);
const changesOf = (response: CatalogPublicationSourceResponse): Effect.Effect<Answer<'changes'>> =>
  response.kind === 'changes' ? Effect.succeed(response) : unexpected(response);
const expectKind = (kind: CatalogPublicationSourceResponse['kind']) => (response: CatalogPublicationSourceResponse) =>
  Effect.sync(() => expect(response.kind).toBe(kind));

const present = <Value>(value: Value | undefined, what: string) =>
  value === undefined ? Effect.die(`Expected ${what}`) : Effect.succeed(value);

const selectionOf = ({ configurationRevisionId, quantity, ...selection }: CatalogPublicationOffer) => {
  expect(configurationRevisionId).toBeUndefined();
  expect(quantity.amount).toBe('1');
  return selection satisfies CatalogPublicationSelection;
};

type Native = Effect.Success<ReturnType<typeof makePublicationSourceNative>>;

const assignMedia = (native: Native, subjectRef: CatalogSelection['productRef'] | CatalogSelection['variantRef']) =>
  Effect.gen(function* assign() {
    const { principalId } = native.fixture.manager;
    const { tenantId } = native.fixture;
    const resourceId = yield* uuid;
    const outcome = yield* native.owner((transaction, scope) =>
      Effect.gen(function* assignOwnerMedia() {
        return yield* catalogMediaPersistenceForScope(transaction, scope).assign({
          actionInvocationId: yield* uuid,
          assignmentId: yield* uuid,
          evidenceRefs,
          expectedSetRevision: 0,
          order: 1,
          principalId,
          purpose: 'gallery',
          reason,
          resourceKind: 'MEDIA',
          resourceRef: {
            moduleId: 'commerce.media',
            resourceId,
            resourceType: 'commerce.media.asset',
            tenantId,
          },
          subjectRef,
        });
      }),
    );
    expect(
      Match.value(outcome).pipe(
        Match.tag('assigned', () => true),
        Match.orElse(() => false),
      ),
    ).toBe(true);
    return resourceId;
  });

const publishDefinition = (
  native: Native,
  {
    definitionId,
    effectiveFrom,
    expectedRevision,
    productId,
    unitId,
  }: {
    readonly definitionId: string;
    readonly effectiveFrom?: Date;
    readonly expectedRevision: number;
    readonly productId: string;
    /** Makes the one choice optional and adds an optional measured one in this Configuration Unit. */
    readonly unitId?: string;
  },
  label: string,
  meaning: string,
) =>
  native.owner((transaction, scope) =>
    Effect.gen(function* publish() {
      const { principalId } = native.fixture.manager;
      const { tenantId } = scope;
      const published = yield* productConfigurationPersistenceForScope(
        transaction,
        scope,
        productConfigurationSelectionImpactForScope(transaction, scope, {
          read: () =>
            Effect.succeed({
              complete: true,
              observedAt: DateTime.formatIso(native.observedAt),
              revisionToken: '1710-empty-population',
              selections: [],
              tenantId,
            }),
        }),
      ).publish({
        actionInvocationId: yield* uuid,
        choices: [
          {
            choiceKey: 'mount',
            kind: 'SINGLE_CHOICE',
            label,
            meaning: 'Mount',
            options: [{ label: 'A', meaning, optionKey: 'A' }],
            required: unitId === undefined,
          },
          ...(unitId === undefined
            ? []
            : [
                {
                  choiceKey: 'width',
                  kind: 'MEASURED_VALUE' as const,
                  label: 'Width',
                  meaning: 'Width',
                  required: false,
                  unitId,
                },
              ]),
        ],
        compatibilityRules: [],
        definitionId,
        effectiveFrom:
          effectiveFrom ??
          DateTime.toDateUtc(DateTime.add(native.observedAt, { milliseconds: 100 * (expectedRevision + 1) })),
        evidenceRefs,
        expectedRevision,
        measuredRules:
          unitId === undefined
            ? []
            : [
                {
                  choiceKey: 'width',
                  evidenceRefs,
                  maximum: '100',
                  maximumInclusive: true,
                  minimum: '1',
                  minimumInclusive: true,
                },
              ],
        optionAllowances: [{ allowed: true, choiceKey: 'mount', evidenceRefs, optionKey: 'A' }],
        principalId,
        productId,
        reason,
      });
      expect(Predicate.isTagged(published, 'published')).toBe(true);
    }),
  );

type SetRevision = typeof SetCompositionRevisionSchema.Encoded;

const publishSetRevision = (
  native: Native,
  revision: SetRevision,
  {
    definedBy,
    effectiveFrom,
    effectiveTo,
    expectedRevision,
    lifecycleState = 'ACTIVE',
  }: {
    readonly definedBy?: 'MANUFACTURER' | 'MERCHANT';
    readonly effectiveFrom: Date;
    readonly effectiveTo?: Date;
    readonly expectedRevision: number;
    readonly lifecycleState?: 'ACTIVE' | 'DRAFT' | 'RETIRED';
  },
) =>
  Effect.gen(function* publishRevision() {
    const decoded = yield* Schema.decodeUnknownEffect(SetCompositionRevisionSchema)(revision);
    const published = yield* native.owner((transaction, scope) =>
      Effect.gen(function* publishSet() {
        const input = {
          actingPrincipalId: native.fixture.manager.principalId,
          actionInvocationId: yield* uuid,
          effectiveFrom,
          expectedRevision,
          lifecycleState,
          revision: decoded,
        };
        const stated = definedBy === undefined ? input : { ...input, definedBy };
        return yield* setCompositionPersistenceForScope(
          transaction,
          scope,
          setCompositionBasisForScope(transaction, scope),
        ).publish(effectiveTo === undefined ? stated : { ...stated, effectiveTo });
      }),
    );
    expect(Predicate.isTagged(published, 'published')).toBe(true);
  });

it.live('lists, describes and follows the sellable selections of real Catalog owner records', () =>
  Effect.gen(function* publicationSourceAcceptance() {
    const native = yield* makePublicationSourceNative();
    const { principalId } = native.fixture.manager;
    const { tenantId } = native.fixture;
    const effectiveAt = DateTime.toDateUtc(native.observedAt);
    const produce = (existing?: Parameters<typeof produceCatalogSelection>[4]) =>
      native.owner((transaction, scope) =>
        produceCatalogSelection(transaction, scope, principalId, effectiveAt, existing, false),
      );
    const produced = yield* produce();
    const components = yield* produce(produced.ownerDefinitions);
    const productId = produced.selected.productRef.resourceId;
    const variantId = produced.selected.variantRef.resourceId;

    const listAll = Effect.fn('PublicationSourceNative.listAll')(function* listAll() {
      return yield* native.read({ kind: 'list', limit: 50 }).pipe(Effect.flatMap(pageOf));
    });
    const all = yield* listAll();
    expect(all.next).toBeUndefined();
    expect(all.unconfirmed).toEqual([]);
    // Each Product has two Variants and one selectable Package Option.
    expect(all.entries).toHaveLength(6);
    const own = all.entries.filter((entry) => entry.productId === productId);
    const packaged = yield* present(
      own.find((entry) => entry.packageOptionRevisionId !== undefined),
      'the Package Option',
    );
    const plain = yield* present(
      own.find((entry) => entry.variantId === variantId && entry.packageOptionRevisionId === undefined),
      'the Variant',
    );

    // A change between pages is never mixed into one traversal.
    const first = yield* native.read({ kind: 'list', limit: 1 }).pipe(Effect.flatMap(pageOf));
    const cursor = yield* present(first.next, 'a further page');
    const rest = yield* native.read({ cursor, kind: 'list', limit: 50 }).pipe(Effect.flatMap(pageOf));
    expect([...first.entries, ...rest.entries]).toEqual(all.entries);

    const describeOffer = (offer: CatalogPublicationSelection, language = 'en') =>
      native.read({ kind: 'describe', language, selection: offer });
    const described = yield* describeOffer(selectionOf(plain)).pipe(Effect.flatMap(describedOf));
    expect(described.selection).toEqual(plain);
    expect(described.facts).toEqual({ language: 'en', name: 'Observed sample' });
    // The Unit facts behind that quantity are asked without a language, and the Package Option is named in them.
    const quantify = (offer: CatalogPublicationSelection) =>
      native.read({ kind: 'quantity', selection: offer }).pipe(Effect.flatMap(quantifiedOf));
    const quantified = yield* quantify(selectionOf(plain));
    expect(quantified.selection).toEqual(plain);
    expect(quantified.quantityBasis).toMatchObject({ divisible: expect.any(Boolean), unitRuleRevision: 1 });
    expect(quantified.quantityBasis.packageDefinitionId).toBeUndefined();
    const quantifiedPack = yield* quantify(selectionOf(packaged));
    expect(quantifiedPack.quantityBasis.packageDefinitionId).toBe(
      produced.packageSelection.packageOption?.optionRef.resourceId,
    );
    // Catalog states a selection meaning only for a Variant sold on its own.
    expect(quantified.exactSelectionMeaning).toEqual({
      id: `catalog-variant:${plain.variantId}`,
      kind: 'PRODUCT_VARIANT',
    });
    // One content revision of the pack is its own stock subject, never the loose Variant's
    expect(quantifiedPack.exactSelectionMeaning).toEqual({
      id: `catalog-package-option:${quantifiedPack.selection.packageOptionRevisionId}`,
      kind: 'PACKAGE_OPTION',
      packageContent: {
        packageDefinitionId: quantifiedPack.quantityBasis.packageDefinitionId,
        revision: produced.packageSelection.packageOption?.contentRevision.revision,
      },
    });
    yield* describeOffer(selectionOf(plain), 'cs').pipe(Effect.flatMap(expectKind('no_text')));
    yield* describeOffer({ productId, variantId: yield* uuid }).pipe(Effect.flatMap(expectKind('not_found')));

    const classified = yield* native
      .read({ kind: 'classify', selection: selectionOf(plain) })
      .pipe(Effect.flatMap(classifiedOf));
    expect(classified.assignments).toHaveLength(1);
    const categoryId = classified.assignments[0]?.categoryId ?? '';
    expect(classified.assignments[0]?.kind).toBe('DIRECT');
    yield* native.read({ categoryId, kind: 'category' }).pipe(Effect.flatMap(expectKind('category_known')));
    yield* native.read({ categoryId: yield* uuid, kind: 'category' }).pipe(Effect.flatMap(expectKind('not_found')));

    // Only a position of the changes question follows published images; the list's basis cannot show them unchanged.
    const since = yield* native.read({ kind: 'changes' }).pipe(Effect.flatMap(changesOf));
    const unchanged = yield* native
      .read({ kind: 'changes', since: { basis: since.basis } })
      .pipe(Effect.flatMap(changesOf));
    expect(unchanged.changed).toBe(false);
    const unfollowed = yield* native
      .read({ kind: 'changes', since: { basis: all.basis } })
      .pipe(Effect.flatMap(changesOf));
    expect(unfollowed.changed).toBe(true);

    const productImage = yield* assignMedia(native, produced.selected.productRef);
    const moved = yield* native
      .read({ kind: 'changes', since: { basis: since.basis } })
      .pipe(Effect.flatMap(changesOf));
    expect(moved.changed).toBe(true);
    yield* native.read({ cursor, kind: 'list', limit: 50 }).pipe(Effect.flatMap(expectKind('restart')));
    yield* native
      .read({ kind: 'changes', since: { basis: { ...all.basis, discoveryIncarnation: yield* uuid } } })
      .pipe(Effect.flatMap(expectKind('position_lost')));

    const illustrated = yield* describeOffer(selectionOf(plain)).pipe(Effect.flatMap(describedOf));
    expect(illustrated.facts.media?.representation).toBe('ILLUSTRATIVE_PRODUCT');
    expect(illustrated.facts.media?.resources.map(({ resourceId }) => resourceId)).toEqual([productImage]);
    const variantImage = yield* assignMedia(native, produced.selected.variantRef);
    const exact = yield* describeOffer(selectionOf(plain)).pipe(Effect.flatMap(describedOf));
    expect(exact.facts.media?.representation).toBe('EXACT_VARIANT');
    expect(exact.facts.media?.resources.map(({ resourceId }) => resourceId)).toEqual([variantImage]);

    // Codes belong to exactly the level they are attributed to; the Variant's never stands for the pack's.
    const packageDefinitionId = produced.packageSelection.packageOption?.optionRef.resourceId ?? '';
    yield* native.owner((transaction, scope) =>
      Effect.gen(function* attributeCodes() {
        const sku = yield* skuPersistenceForScope(transaction, scope).assign({
          actionInvocationId: yield* uuid,
          code: 'SKU-VARIANT-1',
          evidenceRefs,
          expectedRevision: 0,
          principalId,
          reason,
          target: { kind: 'VARIANT', tenantId, variantId },
        });
        const gtin = yield* gtinPersistenceForScope(transaction, scope).confirm({
          actionInvocationId: yield* uuid,
          attributionEvidenceRef: 'fixture:1710:gtin',
          code: '4006381333931',
          effectiveAt,
          expectedRevision: 0,
          principalId,
          reason,
          target: { kind: 'PACKAGE_LEVEL', packageDefinitionId, tenantId },
        });
        expect(
          Match.value(gtin).pipe(
            Match.tag('confirmed', () => true),
            Match.orElse(() => false),
          ),
        ).toBe(true);
        return sku;
      }),
    );
    const coded = yield* describeOffer(selectionOf(plain)).pipe(Effect.flatMap(describedOf));
    expect(coded.facts.sku).toBe('SKU-VARIANT-1');
    expect(coded.facts.gtin).toBeUndefined();
    expect(coded.facts.pack).toBeUndefined();
    const pack = yield* describeOffer(selectionOf(packaged)).pipe(Effect.flatMap(describedOf));
    expect(pack.facts.gtin).toEqual({ level: 'PACKAGE', value: '4006381333931' });
    expect(pack.facts.sku).toBeUndefined();
    expect(pack.facts.pack?.amount).toBe('2');

    // A Set is one selection pinned to its Current Composition revision.
    const compositionRef: SetRevision['reference']['resourceRef'] = {
      moduleId: 'commerce.catalog',
      resourceId: yield* uuid,
      resourceType: 'commerce.catalog.set-composition',
      tenantId,
    };
    const revision: SetRevision = {
      components: [
        {
          componentId: yield* uuid,
          quantity: { amount: '1', unitRef: components.unitRef },
          selection: components.selected,
        },
        {
          componentId: yield* uuid,
          quantity: { amount: '1', unitRef: components.unitRef },
          selection: components.alternate,
        },
      ],
      productRef: produced.selected.productRef,
      provenance: { changeKind: 'INITIAL', evidenceRefs, reason },
      reference: { resourceRef: compositionRef, revision: 1 },
      variantRef: produced.alternate.variantRef,
    };
    yield* publishSetRevision(native, revision, {
      definedBy: 'MERCHANT',
      effectiveFrom: effectiveAt,
      expectedRevision: 0,
    });
    const withSet = yield* listAll();
    const setOffer = yield* present(
      withSet.entries.find((entry) => entry.setCompositionRevisionId !== undefined),
      'the Set selection',
    );
    expect(setOffer.variantId).toBe(produced.alternate.variantRef.resourceId);
    const set = yield* describeOffer(selectionOf(setOffer)).pipe(Effect.flatMap(describedOf));
    expect(set.selection).toEqual(setOffer);
    // Who put the Set together is the revision's own statement; a Variant sold on its own states none.
    expect(set.facts.set).toEqual({ definedBy: 'MERCHANT' });
    expect(coded.facts.set).toBeUndefined();
    expect(pack.facts.pack?.definedBy).toBeUndefined();
    yield* describeOffer({ ...selectionOf(setOffer), setCompositionRevisionId: yield* uuid }).pipe(
      Effect.flatMap(expectKind('not_found')),
    );

    // A retired Variant is no longer for sale and is not listed.
    yield* native.admin.unsafe(
      'update catalog.product_variants set lifecycle_state=$1, combination_key=null, combination_axis_revision=null where tenant_id=$2 and variant_id=$3',
      ['RETIRED', tenantId, variantId],
    );
    yield* describeOffer(selectionOf(plain)).pipe(Effect.flatMap(expectKind('not_sellable')));
    const afterRetirement = yield* listAll();
    expect(afterRetirement.entries.filter((entry) => entry.variantId === variantId)).toEqual([]);

    // A configured Selection is never listed. Named, it is judged under the Current definition and keeps its
    // identity across a relabel; a changed meaning is not translated into it.
    const configurableProduct = yield* produce(produced.ownerDefinitions);
    const configurableProductId = configurableProduct.selected.productRef.resourceId;
    const definitionId = yield* uuid;
    const configurableOf = Effect.fn('PublicationSourceNative.configurable')(function* configurableOf() {
      const page = yield* listAll();
      return page.configurable.filter((row) => row.productId === configurableProductId);
    });
    yield* publishDefinition(
      native,
      { definitionId, expectedRevision: 0, productId: configurableProductId },
      'Mount',
      'Mount A',
    );
    const stated = yield* present((yield* configurableOf())[0], 'the configurable Product');
    const configured: CatalogPublicationSelection = {
      configuration: { choices: [{ choiceKey: 'mount', value: 'A' }], meaningRevisionId: stated.meaningRevisionId },
      productId: configurableProductId,
      variantId: configurableProduct.selected.variantRef.resourceId,
    };
    const chosen = yield* describeOffer(configured).pipe(Effect.flatMap(describedOf));
    expect(chosen.selection.configuration).toEqual(configured.configuration);
    expect(chosen.selection.configurationRevisionId).toBe(stated.meaningRevisionId);

    yield* publishDefinition(
      native,
      { definitionId, expectedRevision: 1, productId: configurableProductId },
      'Mounting',
      'Mount A',
    );
    const [relabelled] = yield* configurableOf();
    expect(relabelled?.meaningRevisionId).not.toBe(stated.meaningRevisionId);
    const kept = yield* describeOffer(configured).pipe(Effect.flatMap(describedOf));
    expect(kept.selection.configuration).toEqual(configured.configuration);
    expect(kept.selection.configurationRevisionId).toBe(relabelled?.meaningRevisionId);

    yield* publishDefinition(
      native,
      { definitionId, expectedRevision: 2, productId: configurableProductId },
      'Mounting',
      'Mount A, reinforced',
    );
    yield* describeOffer(configured).pipe(Effect.flatMap(expectKind('indeterminate')));
  }).pipe(Effect.scoped, Effect.provide(publicationSourceServices), Effect.timeout('180 seconds')),
);

/** A sellable Package Option whose content delivers the given Set Composition, with no Unit assigned to it. */
const offerSetPack = (
  native: Native,
  form: Pick<CatalogSelection, 'productRef' | 'variantRef'>,
  setComposition: (typeof CreatePackageDefinitionPayloadSchema.Encoded)['content']['setComposition'],
  unitRef: ProductUnitRef,
) =>
  native.owner((transaction, scope) =>
    Effect.gen(function* offerPack() {
      const { principalId } = native.fixture.manager;
      const contentBasis = packageContentBasisForTransaction(transaction, scope);
      const payload = yield* Schema.decodeUnknownEffect(CreatePackageDefinitionPayloadSchema)({
        content: {
          amount: '1',
          definedBy: 'MERCHANT',
          effectiveAt: DateTime.formatIso(native.observedAt),
          form,
          identicalItemCount: 3,
          setComposition,
          unitRef,
        },
        definitionRef: {
          moduleId: 'commerce.catalog',
          resourceId: yield* uuid,
          resourceType: 'commerce.catalog.package-definition',
          tenantId: scope.tenantId,
        },
        evidenceRefs,
        reason,
      });
      const { resourceId: packageDefinitionId } = payload.definitionRef;
      const created = yield* packagePersistenceForScope(transaction, scope, contentBasis).create({
        actionInvocationId: yield* uuid,
        payload,
        principalId,
      });
      expect(Predicate.isTagged(created, 'created')).toBe(true);
      const activated = yield* packageActivationPersistenceForScope(transaction, scope, contentBasis, {
        verify: () => Effect.succeed(true),
      }).activate({
        actionInvocationId: yield* uuid,
        evidenceRefs,
        expectedRevision: 1,
        packageDefinitionId,
        principalId,
        reason,
      });
      expect(Predicate.isTagged(activated, 'activated')).toBe(true);
      const option = yield* packageOptionPersistenceForScope(
        transaction,
        scope,
        {
          verify: () =>
            Effect.succeed(
              Option.some({
                evidenceRefs,
                independentlyRequested: true,
                looseUnitsSubstitutable: false,
                validationReason: 'A set sold as one sealed pack',
              }),
            ),
        },
        { verify: () => Effect.succeed(true) },
      ).activate({
        actionInvocationId: yield* uuid,
        expectedContentRevision: 2,
        expectedOptionRevision: 0,
        packageDefinitionId,
      });
      expect(Predicate.isTagged(option, 'changed')).toBe(true);
    }),
  );

/** A Catalog with these produced Products, and how each is read back. */
const makeProducts = Effect.fn('PublicationSourceNative.products')(function* makeProducts() {
  const native = yield* makePublicationSourceNative();
  const { principalId } = native.fixture.manager;
  const effectiveAt = DateTime.toDateUtc(native.observedAt);
  return {
    after: (duration: Parameters<typeof DateTime.add>[1]) =>
      DateTime.toDateUtc(DateTime.add(native.observedAt, duration)),
    describeOffer: (offer: CatalogPublicationSelection) =>
      native.read({ kind: 'describe', language: 'en', selection: offer }),
    effectiveAt,
    listAll: () => native.read({ kind: 'list', limit: 50 }).pipe(Effect.flatMap(pageOf)),
    native,
    principalId,
    produce: (
      existing?: Parameters<typeof produceCatalogSelection>[4],
      options?: Parameters<typeof produceCatalogSelection>[6],
    ) =>
      native.owner((transaction, scope) =>
        produceCatalogSelection(transaction, scope, principalId, effectiveAt, existing, false, options),
      ),
  };
});

type Produced = Effect.Success<ReturnType<typeof produceCatalogSelection>>;

/** What a page says about one Product: `A` is its first Variant, which also has the Package Option, `B` the other. */
const ofProduct = (page: Answer<'page'>, { selected }: Produced) => {
  const own = ({ productId }: { readonly productId: string }) => productId === selected.productRef.resourceId;
  return {
    entries: page.entries.filter(own),
    unconfirmed: page.unconfirmed
      .filter(own)
      .map(({ reason: why, variantId }) => `${why}:${variantId === selected.variantRef.resourceId ? 'A' : 'B'}`)
      .toSorted(),
  };
};

it.live('keeps what the Catalog has not finished out of its own selections only, and still answers the page', () =>
  Effect.gen(function* unfinishedRecords() {
    const { after, describeOffer, listAll, native, principalId, produce } = yield* makeProducts();
    const { tenantId } = native.fixture;
    const unitless = yield* produce(undefined, { unitlessAlternate: true });
    const host = yield* produce(unitless.ownerDefinitions);
    const parts = yield* produce(unitless.ownerDefinitions);

    // A Variant nobody has given a Unit is named as such; everything else is listed.
    const start = yield* listAll();
    expect(ofProduct(start, unitless).unconfirmed).toEqual(['UNIT_NOT_AVAILABLE:B']);
    expect(ofProduct(start, unitless).entries).toHaveLength(2);
    expect(start.entries).toHaveLength(8);
    yield* describeOffer({
      productId: unitless.alternate.productRef.resourceId,
      variantId: unitless.alternate.variantRef.resourceId,
    }).pipe(Effect.flatMap(expectKind('not_sellable')));

    // A Set of which nothing is Current yet, as a draft or for later, is not for sale and is no open question.
    const setOf = (variantRef: CatalogSelection['variantRef'], resourceId: string) => {
      const reference: SetRevision['reference'] = {
        resourceRef: {
          moduleId: 'commerce.catalog',
          resourceId,
          resourceType: 'commerce.catalog.set-composition',
          tenantId,
        },
        revision: 1,
      };
      return (revision: number, changeKind: SetRevision['provenance']['changeKind'], quantity = '1') => {
        const set: SetRevision = {
          components: [parts.selected, parts.alternate].map((selection, index) => ({
            componentId: `${resourceId.slice(0, -1)}${String(index)}`,
            quantity: { amount: quantity, unitRef: parts.unitRef },
            selection,
          })),
          productRef: host.selected.productRef,
          provenance: { changeKind, evidenceRefs, reason },
          reference: { ...reference, revision },
          variantRef,
        };
        return revision === 1 ? set : { ...set, predecessor: { ...reference, revision: revision - 1 } };
      };
    };
    const futureSet = setOf(host.alternate.variantRef, yield* uuid);
    const draftSet = setOf(host.selected.variantRef, yield* uuid);
    // The database holds a first revision only while it is in force, so both Sets start as drafts. Each later revision
    // takes effect after the one before it.
    const at = (revision: number) => ({
      effectiveFrom: after({ milliseconds: revision }),
      expectedRevision: revision - 1,
    });
    const nothingYet = () =>
      listAll().pipe(Effect.map((page) => expect(ofProduct(page, host)).toEqual({ entries: [], unconfirmed: [] })));
    for (const set of [futureSet, draftSet]) {
      yield* publishSetRevision(native, set(1, 'INITIAL'), { ...at(1), lifecycleState: 'DRAFT' });
    }
    yield* nothingYet();
    yield* publishSetRevision(native, futureSet(2, 'EVIDENCE_CORRECTION'), {
      ...at(2),
      effectiveTo: after({ milliseconds: 3 }),
    });
    yield* nothingYet();
    yield* publishSetRevision(native, futureSet(3, 'EVIDENCE_CORRECTION'), {
      effectiveFrom: after({ days: 30 }),
      expectedRevision: 2,
    });
    yield* nothingYet();

    // A correction of the evidence keeps the Set's name; what it delivers changing gives it a new one.
    const setIds = () =>
      listAll().pipe(
        Effect.map((page) =>
          ofProduct(page, host).entries.flatMap(({ setCompositionRevisionId }) =>
            setCompositionRevisionId === undefined ? [] : [setCompositionRevisionId],
          ),
        ),
      );
    yield* publishSetRevision(native, draftSet(2, 'EVIDENCE_CORRECTION'), at(2));
    const [delivered] = yield* setIds();
    const setId = yield* present(delivered, 'the Set selection');
    yield* publishSetRevision(native, draftSet(3, 'EVIDENCE_CORRECTION'), at(3));
    expect(yield* setIds()).toEqual([setId]);
    const named = {
      productId: host.selected.productRef.resourceId,
      setCompositionRevisionId: setId,
      variantId: host.selected.variantRef.resourceId,
    };
    const corrected = yield* describeOffer(named).pipe(Effect.flatMap(describedOf));
    expect(corrected.selection.setCompositionRevisionId).toBe(setId);

    // A Package Option that delivers the Set has no Unit yet, and goes with the Set when it is retired.
    yield* offerSetPack(native, host.selected, draftSet(3, 'EVIDENCE_CORRECTION').reference, host.unitRef);
    expect(ofProduct(yield* listAll(), host).unconfirmed).toEqual(['UNIT_NOT_AVAILABLE:A']);
    // Activating the pack keeps who put it together and how many pieces it holds.
    expect(
      yield* native.admin.unsafe(
        'select defined_by, identical_item_count from catalog.package_content_revisions where tenant_id=$1 and variant_id=$2 and revision=2 order by recorded_at desc limit 1',
        [tenantId, host.selected.variantRef.resourceId],
      ),
    ).toEqual([{ defined_by: 'MERCHANT', identical_item_count: 3 }]);
    yield* publishSetRevision(native, draftSet(4, 'MATERIAL_CHANGE', '2'), at(4));
    const changedIds = yield* setIds();
    expect(changedIds).toHaveLength(1);
    expect(changedIds).not.toContain(setId);
    yield* describeOffer(named).pipe(Effect.flatMap(expectKind('not_sellable')));
    yield* publishSetRevision(native, draftSet(5, 'EVIDENCE_CORRECTION', '2'), { ...at(5), lifecycleState: 'RETIRED' });
    expect(ofProduct(yield* listAll(), host)).toEqual({ entries: [], unconfirmed: [] });

    // An indivisible target is offered only in a whole quantity.
    const reviseStep = (step: string, expectedRevision: number) =>
      native.owner((transaction, scope) =>
        Effect.gen(function* revise() {
          const revised = yield* productUnitPersistenceForScope(
            transaction,
            scope,
            productUnitTargetBasisForScope(transaction, scope),
          ).revise({
            actionInvocationId: yield* uuid,
            payload: {
              evidenceRefs,
              expectedCurrent: { revision: expectedRevision, unit: unitless.unitRef },
              reason,
              rule: { rounding: 'UP', step },
            },
            principalId,
          });
          expect(Predicate.isTagged(revised, 'revised')).toBe(true);
        }),
      );
    yield* reviseStep('1.5', 1);
    const halves = ofProduct(yield* listAll(), unitless);
    expect(halves).toEqual({
      entries: [],
      unconfirmed: ['UNIT_NOT_AVAILABLE:A', 'UNIT_NOT_AVAILABLE:A', 'UNIT_NOT_AVAILABLE:B'],
    });
    yield* reviseStep('3', 2);
    expect(ofProduct(yield* listAll(), unitless).entries.map(({ quantity }) => quantity.amount)).toEqual(['3', '3']);
  }).pipe(Effect.scoped, Effect.provide(publicationSourceServices), Effect.timeout('180 seconds')),
);

it.live('keeps a definition the Catalog cannot apply to its own Product, and still answers the page', () =>
  Effect.gen(function* unfinishedDefinitions() {
    const { after, describeOffer, listAll, native, principalId, produce } = yield* makeProducts();
    const { tenantId } = native.fixture;
    const neighbour = yield* produce();
    const later = yield* produce(neighbour.ownerDefinitions);
    const measured = yield* produce(neighbour.ownerDefinitions);

    // A definition that is not in force yet leaves its Product's applicability open: that Product only.
    yield* publishDefinition(
      native,
      {
        definitionId: yield* uuid,
        effectiveFrom: after({ days: 30 }),
        expectedRevision: 0,
        productId: later.selected.productRef.resourceId,
      },
      'Mount',
      'Mount A',
    );
    const pending = yield* listAll();
    expect(ofProduct(pending, later)).toEqual({
      entries: [],
      unconfirmed: ['NOT_ESTABLISHED:A', 'NOT_ESTABLISHED:A', 'NOT_ESTABLISHED:B'],
    });
    expect(ofProduct(pending, neighbour).entries).toHaveLength(3);

    // A definition whose Configuration Unit was revised since can no longer be read: the page answers without it.
    const configurationUnit = {
      moduleId: 'commerce.catalog',
      resourceId: yield* uuid,
      resourceType: 'commerce.catalog.unit',
      tenantId,
    };
    const unitText = { dimension: 'length', evidenceRefs, meaning: 'Centimetre', reason };
    yield* native.owner((transaction, scope) =>
      Effect.gen(function* createUnit() {
        const created = yield* configurationUnitPersistenceForScope(transaction, scope).create({
          actionInvocationId: yield* uuid,
          payload: yield* Schema.decodeUnknownEffect(CreateConfigurationUnitPayloadSchema)({
            ...unitText,
            code: 'cm',
            effectiveFrom: DateTime.formatIso(native.observedAt),
            unitRef: configurationUnit,
          }),
          principalId,
        });
        expect(created.status).toBe('CREATED');
      }),
    );
    const definitionId = yield* uuid;
    const measuredProductId = measured.selected.productRef.resourceId;
    yield* publishDefinition(
      native,
      { definitionId, expectedRevision: 0, productId: measuredProductId, unitId: configurationUnit.resourceId },
      'Mount',
      'Mount A',
    );
    const readable = yield* listAll();
    expect(ofProduct(readable, measured).entries).toHaveLength(3);
    const meaning = yield* present(
      readable.configurable.find((row) => row.productId === measuredProductId),
      'the measured definition',
    );
    yield* native.owner((transaction, scope) =>
      Effect.gen(function* reviseUnit() {
        const revised = yield* configurationUnitPersistenceForScope(transaction, scope).revise({
          actionInvocationId: yield* uuid,
          payload: yield* Schema.decodeUnknownEffect(ReviseConfigurationUnitPayloadSchema)({
            ...unitText,
            effectiveFrom: DateTime.formatIso(DateTime.add(native.observedAt, { milliseconds: 500 })),
            expectedRevision: 1,
            unitRef: configurationUnit,
          }),
          principalId,
        });
        expect(revised.status).toBe('REVISED');
      }),
    );
    const unreadable = yield* listAll();
    expect(unreadable.configurable.filter((row) => row.productId === measuredProductId)).toEqual([]);
    expect(ofProduct(unreadable, measured)).toEqual({
      entries: [],
      unconfirmed: ['NOT_ESTABLISHED:A', 'NOT_ESTABLISHED:A', 'NOT_ESTABLISHED:B'],
    });
    expect(ofProduct(unreadable, neighbour).entries).toHaveLength(3);
    yield* describeOffer({
      configuration: { choices: [], meaningRevisionId: meaning.meaningRevisionId },
      productId: measuredProductId,
      variantId: measured.selected.variantRef.resourceId,
    }).pipe(Effect.flatMap(expectKind('not_sellable')));
  }).pipe(Effect.scoped, Effect.provide(publicationSourceServices), Effect.timeout('180 seconds')),
);
