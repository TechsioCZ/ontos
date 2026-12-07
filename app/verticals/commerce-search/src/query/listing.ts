import { CoreSearchResourceRefSchema } from '@app/core-runtime';
import type { CoreSearchCompleteSetReadService } from '@app/core-runtime/search/retrieval/complete-set-read';
import {
  RetrievalRequestSchema,
  RetrievalSourceBasisSchema,
  CURRENT_EXACT_CODE,
  EXACT_PUBLIC_TITLE,
  HISTORICAL_CODE,
  OWNER_SOURCE,
} from '@app/core-runtime/search/retrieval/contracts';
import { coreSearchStableDigest, coreSearchStableJson } from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchStructuredHit } from '@app/core-runtime/search/structured/contracts';
import { DateTime, Effect, Layer, Option, Schema } from 'effect';
import assert from 'node:assert/strict';

import { DiscoveryProductHitSchema, discoveryTargetHint } from '../../shared/domain/discovery-result.ts';
import { CommerceSearchCatalogTargetSchema } from '../../shared/domain/target-hint.ts';
import { MatchReasonSchema } from '../../shared/domain/match-reasons.ts';
import { facetKeyOf, facetTermOf } from '../facets/model.ts';
import { decodeDiscoveryMatchSources } from '../projection/document/build.ts';
import { discoveryIndexedCode } from '../projection/document/members.ts';
import { buildCoreQuery } from './core-query.ts';
import {
  CompleteListingPlanner,
  readVerifiedDiscoveryPage,
  resolveServingDiscoveryBinding,
  runBoundDiscoveryQuery,
} from './discovery-pipeline.ts';
import type { DiscoveryQueryInput, runDiscoveryQuery } from './discovery-pipeline.ts';
import {
  discoveryRefKey,
  structuredCodeTarget,
  structuredMatchEvidence,
  toPublicMatchEvidence,
} from './j-consumer/evidence.ts';
import type { PublicMatchGrant, StructuredSourceWitness } from './j-consumer/evidence.ts';
import { commerceCompleteSetRead } from './j-consumer/complete-read.ts';
import type { SealedCompleteListing } from './j-consumer/complete-read.ts';
import { commerceDiscoveryOperation } from './j-consumer/plan.ts';
import { traverseCommerceClassification } from './j-consumer/relations.ts';
import type { SealedClassificationIndex } from './j-consumer/relations.ts';
import { RELEVANCE, unavailableCoreQuery } from './order.ts';
import { mapDiscoveryOutcome } from './outcome.ts';
import { QUERY_PARSE_OPTIONS, decodeListing } from './request.ts';
import type { DiscoveryIntent, ListingRequestSchema } from './request.ts';

export const productGroup = 'PRODUCTS';
const displayUse = 'DISPLAY';
const matchUse = 'MATCH';
const nonlinguistic = 'und';
const decodeReason = Schema.decodeUnknownOption(MatchReasonSchema, QUERY_PARSE_OPTIONS);
const decodeHit = Schema.decodeUnknownEffect(DiscoveryProductHitSchema, QUERY_PARSE_OPTIONS);

type Observation = ReturnType<typeof readVerifiedDiscoveryPage>;
const decodeRef = Schema.decodeUnknownOption(CoreSearchResourceRefSchema);
const decodeRepresentationId = Schema.decodeUnknownOption(RetrievalSourceBasisSchema.fields.representationId);
const decodeReleasedTarget = Schema.decodeUnknownOption(Schema.Struct({ target: CommerceSearchCatalogTargetSchema }));
const decodeRevision = Schema.decodeUnknownOption(RetrievalSourceBasisSchema.fields.revision);
type Sources = NonNullable<ReturnType<typeof decodeDiscoveryMatchSources>>;
type TextSource = Sources['fields'][number];
type CodeSource = Sources['codes'][number];

const sourceBasis = (
  ref: StructuredSourceWitness['productRef'],
  revision: number,
  field: string,
  locale: string,
  definition?: TextSource['definition'],
): Option.Option<StructuredSourceWitness['basis']> => {
  const parsed = decodeRevision(String(revision));
  const id = decodeRepresentationId(
    definition === undefined
      ? `${discoveryRefKey(ref)}:${field}`
      : coreSearchStableDigest([ref, field, definition.ref]),
  );
  if (Option.isNone(parsed) || Option.isNone(id)) {
    return Option.none();
  }
  return Option.some({
    field,
    locale,
    origin: OWNER_SOURCE,
    ref,
    representationId: id.value,
    representationRevision: parsed.value,
    revision: parsed.value,
    use: matchUse,
  });
};

const textAllows = (source: TextSource, use: typeof displayUse | typeof matchUse) =>
  source.sourceUses?.includes(use) === true &&
  (source.labelUses === undefined || source.labelUses.includes(use)) &&
  (source.assignment === undefined || source.assignment.uses.includes(use)) &&
  (source.categoryPath === undefined || source.categoryPath.via.every(({ uses }) => uses.includes(use)));

type CodeBinding = NonNullable<ReturnType<typeof structuredCodeTarget>>;
interface MatchObservation {
  readonly binding?: CodeBinding;
  readonly display: boolean;
  readonly locus: { readonly level?: 'member'; readonly variantRef?: NonNullable<TextSource['member']>['ref'] };
  readonly witness: StructuredSourceWitness;
}

const memberLocus = (member: TextSource['member']): MatchObservation['locus'] => {
  if (member === undefined) {
    return {};
  }
  return member.identityUses.includes(displayUse) ? { variantRef: member.ref } : { level: 'member' };
};

const lexicalObservations = (
  hit: CoreSearchStructuredHit,
  sources: Sources,
  memberLimit?: number,
): readonly Option.Option<MatchObservation>[] => {
  const matched = new Set(hit.matchedMembers);
  const exhaustive = memberLimit !== undefined && hit.matchedMembers.length < memberLimit;
  return (hit.slots ?? []).flatMap(({ roles }, slot) =>
    roles.map((role): Option.Option<MatchObservation> => {
      // Slot roles identify a path, not which qualifying member supplied it.
      const [source, other] = sources.fields.filter(
        (entry) => entry.role === role && (entry.member === undefined || !exhaustive || matched.has(entry.member.key)),
      );
      if (source === undefined || other !== undefined || !textAllows(source, matchUse)) {
        return Option.none();
      }
      const owner = decodeRef(source.ownerRef);
      const subject = decodeRef(source.member?.ref ?? hit.document.ref);
      const basis = Option.isNone(owner)
        ? Option.none()
        : sourceBasis(
            owner.value,
            source.revision,
            source.field.kind,
            source.locale ?? nonlinguistic,
            source.definition,
          );
      if (Option.isNone(basis) || Option.isNone(subject)) {
        return Option.none();
      }
      return Option.some({
        display: textAllows(source, displayUse),
        locus: memberLocus(source.member),
        witness: {
          basis: basis.value,
          coherentSubject: subject.value,
          documentRevision: sources.sourceRevision,
          match: { kind: 'lexical', role, slot },
          productRef: hit.document.ref,
        },
      });
    }),
  );
};

const matchesCode = (source: CodeSource, actual: CoreSearchStructuredHit['codeMatches'][number]) => {
  const indexed = discoveryIndexedCode(source);
  return (
    indexed !== undefined &&
    indexed.kind === actual.kind &&
    indexed.member === actual.member &&
    indexed.state === actual.state &&
    indexed.target === actual.target
  );
};

const codeObservations = (hit: CoreSearchStructuredHit, sources: Sources): readonly Option.Option<MatchObservation>[] =>
  hit.codeMatches.map((code): Option.Option<MatchObservation> => {
    const [source, other] = sources.codes.filter((entry) => matchesCode(entry, code));
    const binding = structuredCodeTarget(code);
    if (source === undefined || other !== undefined || binding === undefined) {
      return Option.none();
    }
    const uses = new Set(source.code.uses);
    if (!uses.has(matchUse)) {
      return Option.none();
    }
    const owner = decodeRef(binding.attributedRef);
    const subject = decodeRef(source.member.ref);
    const basis = Option.isNone(owner)
      ? Option.none()
      : sourceBasis(owner.value, source.code.sourceRevision, code.kind, nonlinguistic);
    if (Option.isNone(basis) || Option.isNone(subject) || Option.isNone(owner)) {
      return Option.none();
    }
    return Option.some({
      binding,
      display: uses.has(displayUse),
      locus: {},
      witness: {
        basis: basis.value,
        coherentSubject: subject.value,
        documentRevision: sources.sourceRevision,
        match: { attributedRef: owner.value, code, kind: 'code' },
        productRef: hit.document.ref,
      },
    });
  });

const observedSources = (hit: CoreSearchStructuredHit, memberLimit?: number) => {
  const sources = decodeDiscoveryMatchSources(hit.document);
  return sources === undefined
    ? Option.none()
    : Option.some([...lexicalObservations(hit, sources, memberLimit), ...codeObservations(hit, sources)]);
};

export const publicReasons = (hit: CoreSearchStructuredHit, slots: readonly string[], memberLimit?: number) => {
  const observations = observedSources(hit, memberLimit);
  if (Option.isNone(observations)) {
    return { reasons: [], undisclosed: true };
  }
  const choices = observations.value.map((observation) => {
    if (Option.isNone(observation) || !observation.value.display) {
      return Option.none();
    }
    const { binding, locus, witness } = observation.value;
    const evidence = structuredMatchEvidence(hit, witness, slots);
    const revision = decodeRevision(witness.documentRevision);
    if (evidence === undefined || Option.isNone(revision)) {
      return Option.none();
    }
    const grant: PublicMatchGrant = {
      evidence,
      productRef: witness.productRef,
      productRevision: witness.documentRevision,
    };
    const { target } = binding ?? {};
    const disclosedGrant = binding?.display === true && target !== undefined ? { ...grant, target } : grant;
    const membership = evidence.kind;
    const explanation = toPublicMatchEvidence(
      {
        codeTargets: binding === undefined ? [] : [{ display: binding.display, evidence, target: binding.target }],
        evidence: [evidence],
        membership,
        paths: [
          { coherentSubject: witness.coherentSubject, evidence: [evidence], membership, satisfiedPredicates: [] },
        ],
        ref: witness.productRef,
        revision: revision.value,
      },
      [disclosedGrant],
    );
    if (explanation.kind !== 'explained') {
      return Option.none();
    }
    const [entry] = explanation.entries;
    const releasedTarget = Option.getOrUndefined(decodeReleasedTarget(entry))?.target;
    if (entry.reason === CURRENT_EXACT_CODE && evidence.kind === CURRENT_EXACT_CODE) {
      const reason = { codeKind: evidence.codeKind, kind: 'current_code' };
      return decodeReason(releasedTarget === undefined ? reason : { ...reason, target: releasedTarget });
    }
    if (entry.reason === HISTORICAL_CODE) {
      return decodeReason({ codeKind: 'sku', kind: 'historical_code', originalTarget: releasedTarget });
    }
    return decodeReason({
      ...locus,
      field: witness.basis.field,
      kind: 'text',
      mechanism: entry.reason === EXACT_PUBLIC_TITLE ? 'exact_title' : entry.reason,
    });
  });
  return {
    reasons: [
      ...new Map(
        choices.flatMap((choice) =>
          Option.isSome(choice) ? [[coreSearchStableJson(choice.value), choice.value] as const] : [],
        ),
      ).values(),
    ],
    undisclosed: choices.some(Option.isNone),
  };
};

export const assembleProducts: (
  observation: Observation,
  memberLimit?: number,
) => Effect.Effect<readonly (typeof DiscoveryProductHitSchema.Type)[], Unavailable> = Effect.fnUntraced(
  function* assembleProducts(
    observation: Observation,
    memberLimit?: number,
  ): Effect.fn.Return<readonly (typeof DiscoveryProductHitSchema.Type)[], Unavailable> {
    const slots = observation.slots.map(({ id }) => id);
    const products = yield* Effect.forEach(
      observation.page.hits,
      (hit) => {
        const { reasons, undisclosed } = publicReasons(hit, slots, memberLimit);
        // Under broad compatibility an exact-code witness can be outside the filtered member set.
        const competingMember = hit.codeMatches.some(({ member }) => hit.matchedMembers.some((key) => key !== member));
        const targetHint = undisclosed || competingMember ? undefined : discoveryTargetHint(reasons);
        const product = {
          identity: { kind: 'product', productRef: hit.document.ref },
          matchReasons: reasons,
          title: hit.document.title,
        };
        return decodeHit(targetHint === undefined ? product : { ...product, targetHint }).pipe(
          Effect.mapError(unavailableCoreQuery),
        );
      },
      { concurrency: 1 },
    );
    return [
      ...new Map(products.toReversed().map((hit) => [discoveryRefKey(hit.identity.productRef), hit])).values(),
    ].toReversed();
  },
);

export const ensureGroupRelease: (observation: Observation) => Effect.Effect<void, Unavailable> = Effect.fnUntraced(
  function* checkRelease(observation: Observation) {
    const at = yield* DateTime.now;
    return yield* observation.proof.allowsReleaseAt(at) ? Effect.void : Effect.fail(unavailableCoreQuery());
  },
);

type VerifiedPage = Parameters<typeof readVerifiedDiscoveryPage>[0];
interface ListingObservation {
  readonly memberLimit?: number;
  readonly observation: Observation;
}

// Only the listing operation pairs a verified page with its actual request limit.
const completeListingPageMint = Symbol('complete listing page mint');

class CompleteListingPage {
  readonly #page: VerifiedPage;
  readonly #memberLimit: number | undefined;

  constructor(mint: typeof completeListingPageMint, page: VerifiedPage, memberLimit: number | undefined) {
    assert.ok(mint === completeListingPageMint);
    this.#page = page;
    this.#memberLimit = memberLimit;
  }

  get verifiedPage(): VerifiedPage {
    return this.#page;
  }

  static readonly read = (page: CompleteListingPage | VerifiedPage): ListingObservation => {
    if (!(#page in page)) {
      return { observation: readVerifiedDiscoveryPage(page) };
    }
    const observation = readVerifiedDiscoveryPage(page.#page);
    const memberLimit = page.#memberLimit;
    return memberLimit === undefined ? { observation } : { memberLimit, observation };
  };
}

const readCompleteListingPage = CompleteListingPage.read;

type CompleteInput = Parameters<CoreSearchCompleteSetReadService['read']>[1];
type TraversalResult = ReturnType<typeof traverseCommerceClassification>;

interface ListingClassificationInput extends Pick<
  SealedCompleteListing,
  'authority' | 'coreScopeId' | 'members' | 'scope'
> {
  readonly allowsCategory: SealedClassificationIndex['allowsCategory'];
  readonly budget: Parameters<typeof traverseCommerceClassification>[3];
  /** Trusted complete planner input for this exact listing execution. Never accepted from the wire. */
  readonly complete: CompleteInput;
  readonly roots: Parameters<typeof traverseCommerceClassification>[2];
}

const noClassification = { kind: 'unavailable' } as const;

interface ListingClassificationRoot {
  readonly kind: 'ready';
  readonly request: Parameters<typeof traverseCommerceClassification>[0];
  readonly result: Extract<SealedClassificationIndex['result'], { kind: 'ready' }>;
}

/** Bind the internal reader and its original ready result to the already released listing. */
export const readListingClassificationRoot: (
  page: CompleteListingPage | VerifiedPage,
  input: ListingClassificationInput,
) => Effect.Effect<ListingClassificationRoot | typeof noClassification> = Effect.fnUntraced(
  function* readRoot(page, input) {
    const { memberLimit, observation } = readCompleteListingPage(page);
    const { authority, coreScopeId, members, scope } = input;
    const complete = observation.completeInput;
    const { guest } = observation.evidence;
    if (
      !observation.isAdmittedScope(scope) ||
      guest.tenantId !== scope.tenantId ||
      guest.sellingLegalEntityId !== scope.legalEntityId ||
      guest.storefrontAppId !== scope.trustedStorefrontId ||
      complete === undefined ||
      coreSearchStableJson(complete) !== coreSearchStableJson(input.complete) ||
      observation.continuation ||
      observation.page.next !== undefined ||
      observation.page.total !== observation.page.hits.length ||
      new Set(observation.page.hits.map(({ document }) => discoveryRefKey(document.ref))).size !==
        observation.page.total ||
      complete.ownerSort.kind !== 'none' ||
      complete.request.mode !== 'RANK_ONLY'
    ) {
      return noClassification;
    }
    const witnesses = observation.page.hits.map((hit) => {
      const sources = observedSources(hit, memberLimit);
      return Option.isNone(sources)
        ? []
        : sources.value.flatMap((source) => (Option.isNone(source) ? [] : [source.value.witness]));
    });
    const reader = yield* commerceCompleteSetRead(
      {
        read: (readScope, request) =>
          readScope === scope && coreSearchStableJson(request) === coreSearchStableJson(complete)
            ? Effect.succeed({ authority, coreScopeId, members, observation, scope, witnesses })
            : Effect.fail(noClassification),
      },
      scope,
    );
    const result = yield* reader.read(scope, complete).pipe(Effect.orElseSucceed(() => noClassification));
    if (result.kind !== 'ready') {
      return noClassification;
    }
    return { kind: 'ready', request: { reader, scope, sliceBinding: observation.evidence.seal.sliceBasisKey }, result };
  },
);

/** Internal composition over the already released listing; never issues another owner or page read. */
export const readListingClassification: (
  page: CompleteListingPage | VerifiedPage,
  input: ListingClassificationInput,
) => TraversalResult = Effect.fnUntraced(function* classify(verifiedPage, input) {
  const root = yield* readListingClassificationRoot(verifiedPage, input);
  if (root.kind !== 'ready') {
    return root;
  }
  return yield* traverseCommerceClassification(
    root.request,
    { allowsCategory: input.allowsCategory, result: root.result },
    input.roots,
    input.budget,
  );
});

export type GroupQueryContext = Parameters<typeof runDiscoveryQuery>[1];
type Unavailable = ReturnType<typeof unavailableCoreQuery>;
export type GroupResponse = Effect.Success<ReturnType<typeof mapDiscoveryOutcome>>;
export type GroupReaderError = Effect.Error<ReturnType<typeof mapDiscoveryOutcome>>;
export type BindingError = Effect.Error<ReturnType<typeof resolveServingDiscoveryBinding>>;
export type GroupReaderEnv = Effect.Services<ReturnType<typeof runDiscoveryQuery<never, never>>>;
export type ProductQueryOptions<E, R> = Pick<DiscoveryQueryInput<E, R>, 'requestedMarketId' | 'resolveTerms'>;
export type PagedProductOptions<E, R> = ProductQueryOptions<E, R> & { readonly total?: boolean };

type RawProductPage = Extract<Effect.Success<ReturnType<typeof runDiscoveryQuery>>, { kind: 'page' }>['page'];
interface PublicProductPage {
  readonly hits: Effect.Success<ReturnType<typeof assembleProducts>>;
  next?: string;
  total?: { readonly kind: 'exact'; readonly value: number };
}

export const publicProductPage = (page: RawProductPage, hits: Effect.Success<ReturnType<typeof assembleProducts>>) => {
  const result: PublicProductPage = { hits };
  if (page.next !== undefined) {
    result.next = page.next;
  }
  if (page.total !== undefined) {
    result.total = { kind: 'exact', value: page.total };
  }
  return result;
};

export const productQueryInput = <E, R>(
  intent: DiscoveryIntent,
  options: ProductQueryOptions<E, R>,
  pageSize: number,
  total: boolean,
): DiscoveryQueryInput<E, R> => {
  const input: DiscoveryQueryInput<E, R> = {
    group: productGroup,
    include: { matchedMembers: 50, total },
    intent,
    pageSize,
    resolveTerms: options.resolveTerms,
  };
  const { requestedMarketId } = options;
  return requestedMarketId === undefined ? input : { ...input, requestedMarketId };
};

const compileCompleteListing: Effect.Services<typeof CompleteListingPlanner>['compile'] = Effect.fnUntraced(
  function* compile(listingPlan, scope) {
    // This planner can attest only lexical membership. A semantic-enabled policy has no paired mapping here.
    if (listingPlan.policy.options.semanticEnabled) {
      return Option.none();
    }
    const core = yield* buildCoreQuery(listingPlan).pipe(Effect.mapError(unavailableCoreQuery));
    const { filters, lexical, unit } = core;
    if (
      listingPlan.group !== productGroup ||
      unit.tenantId !== scope.tenantId ||
      lexical === undefined ||
      core.after !== undefined ||
      core.order.kind !== 'relevance'
    ) {
      return Option.none();
    }
    const categoryKind = 'category';
    const termsKind = 'terms';
    const categories =
      listingPlan.listingTerms?.filters.flatMap((filter) =>
        filter.kind === termsKind && filter.key.kind === categoryKind
          ? filter.values.flatMap((value) => (value.kind === categoryKind ? [value] : []))
          : [],
      ) ?? [];
    const [category] = categories;
    const expectedFilters =
      category === undefined
        ? []
        : [{ facet: facetKeyOf({ kind: categoryKind }), kind: termsKind, values: [facetTermOf(category)] }];
    if (categories.length > 1 || coreSearchStableJson(filters) !== coreSearchStableJson(expectedFilters)) {
      return Option.none();
    }
    const request = yield* Schema.decodeUnknownEffect(RetrievalRequestSchema)({
      consumer: commerceDiscoveryOperation,
      groups: [productGroup],
      hardPredicates:
        category === undefined
          ? []
          : [
              {
                id: 'public-category',
                kind: 'owner-rule',
                ownerModuleId: category.categoryRef.moduleId,
                rule: category.categoryRef.resourceId,
                ruleRevision: '1',
              },
            ],
      mode: 'RANK_ONLY',
      paths: ['lexical'],
      requestBinding: coreSearchStableDigest(core),
      requiredTextSlots: lexical.request.slots.map(({ id }) => id),
      tenantId: scope.tenantId,
    }).pipe(Effect.mapError(unavailableCoreQuery));
    return Option.some({
      completeInput: { group: request.groups[0], ownerSort: { kind: 'none' } as const, request },
      listingPlan,
    });
  },
);

type CompleteListingPageError<E> = E | GroupReaderError | BindingError;
export const commerceCompleteListingPlannerLayer: Layer.Layer<Effect.Services<typeof CompleteListingPlanner>> =
  Layer.succeed(CompleteListingPlanner, {
    compile: compileCompleteListing,
  });

type CompleteListingPageEnv<R> = R | GroupReaderEnv | Effect.Services<typeof CompleteListingPlanner>;

/** Internal root read. The installed complete planner sees the same admitted Core plan before queryPage. */
export const runCompleteListingPage: <E, R>(
  request: typeof ListingRequestSchema.Encoded,
  options: ProductQueryOptions<E, R>,
  context: GroupQueryContext,
) => Effect.Effect<CompleteListingPage, CompleteListingPageError<E>, CompleteListingPageEnv<R>> = Effect.fnUntraced(
  function* runCompleteListingPage(request, options, context) {
    yield* CompleteListingPlanner;
    const intent = yield* decodeListing(request);
    if (intent.cursor !== null && intent.cursor !== undefined) {
      return yield* unavailableCoreQuery();
    }
    const input = productQueryInput(intent, options, 24, true);
    const binding = yield* resolveServingDiscoveryBinding(input, context);
    if ('kind' in binding) {
      return yield* unavailableCoreQuery();
    }
    const result = yield* runBoundDiscoveryQuery(input, { ...binding, emitContinuation: false }, context).pipe(
      Effect.catchTag('RestartRequired', unavailableCoreQuery),
    );
    const observation = readVerifiedDiscoveryPage(result.verifiedPage);
    if (observation.completeInput === undefined) {
      return yield* unavailableCoreQuery();
    }
    return new CompleteListingPage(completeListingPageMint, result.verifiedPage, input.include.matchedMembers);
  },
);

export const runProductListing: <E, R>(
  request: typeof ListingRequestSchema.Encoded,
  options: PagedProductOptions<E, R>,
  context: GroupQueryContext,
) => Effect.Effect<GroupResponse, E | GroupReaderError | BindingError, R | GroupReaderEnv> = Effect.fnUntraced(
  function* executeListing<E, R>(
    request: typeof ListingRequestSchema.Encoded,
    options: PagedProductOptions<E, R>,
    context: GroupQueryContext,
  ): Effect.fn.Return<
    Effect.Success<ReturnType<typeof mapDiscoveryOutcome>>,
    E | GroupReaderError | BindingError,
    R | GroupReaderEnv
  > {
    const intent = yield* decodeListing(request);
    const input = productQueryInput(intent, options, 24, options.total === true);
    const binding = yield* resolveServingDiscoveryBinding(input, context);
    if ('kind' in binding) {
      return yield* mapDiscoveryOutcome(intent, binding);
    }
    const result = yield* runBoundDiscoveryQuery(input, binding, context).pipe(
      Effect.catchTag('RestartRequired', (error) => Effect.succeed(error)),
    );
    if (!('kind' in result)) {
      return yield* mapDiscoveryOutcome(intent, result);
    }
    const observation = readVerifiedDiscoveryPage(result.verifiedPage);
    const hits = yield* assembleProducts(observation, input.include.matchedMembers);
    const outcome = {
      appliedSort: intent.sort ?? binding.configuration.options.defaultSort ?? RELEVANCE,
      kind: intent.kind,
      products: publicProductPage(result.page, hits),
    };
    const response = yield* mapDiscoveryOutcome(
      intent,
      intent.facets === 'include' ? { ...outcome, facets: result.page.facets } : outcome,
    );
    yield* ensureGroupRelease(observation);
    return response;
  },
);
