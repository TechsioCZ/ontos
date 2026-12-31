import { trustedNow } from '@app/core-runtime';
import {
  PublicationDisclosurePositionSchema,
  PublicationDisclosureRequestSchema,
} from '@app/assortment-contracts/publication-disclosure';
import type {
  PublicationDisclosurePosition,
  PublicationDisclosureResponse,
} from '@app/assortment-contracts/publication-disclosure';
import { ResolveCommerceMarketRequestSchema } from '@app/commerce-market-catalog-contracts/resolve-commerce-market';
import type { ResolveCommerceMarketResponse } from '@app/commerce-market-catalog-contracts/resolve-commerce-market';
import { Array as Arr, DateTime, Effect, Layer, Match, Option, Predicate, Schema } from 'effect';

import type { FeedContext, SitemapContext } from '../../domain/context.ts';
import { canonicalKey } from '../../domain/identifiers.ts';
import type { LanguageTag } from '../../domain/identifiers.ts';
import type { OfferSelection, RouteTarget } from '../../domain/items.ts';
import type { ChangeRead, ChangeSignalsPort } from '../../ports/change-signals.ts';
import { DisclosurePort, DisclosurePrefetch } from '../../ports/disclosure.ts';
import type { DisclosureOutcome } from '../../ports/disclosure.ts';
import { OpaqueCursorSchema, capabilityMissing } from '../../ports/outcomes.ts';
import type { OpaqueCursor, OwnerEvidence, Unverifiable } from '../../ports/outcomes.ts';
import { OwnerReadAuthority } from '../authority.ts';
import type { OwnerReadCaller } from '../authority.ts';
import { unverifiable } from '../catalog/source.ts';
import { disclosureMemo, marketDiscoveryMemo } from '../read-memos.ts';
import { ownerCallsFor, tenantOf } from '../clients.ts';
import type { OwnerCallAcquirer, OwnerCallFailed } from '../clients.ts';

/*
 * What Assortment discloses to a public publication (#1720, #1722, #1726, #1745). A feed names its seller and Market. A
 * sitemap belongs to a Storefront and Channel alone, so the Market Catalog is first asked which seller and Market pairs
 * serve anyone there, and an address is listed only if Assortment discloses it for every one of them. Nothing but a
 * confirmed `DISCLOSED` is a disclosure. Assortment states whether its rules moved since a kept position, not which
 * Product they moved for, so a change revalidates the whole application.
 */

const CONTRACT_VERSION = '1';
/** The most commercial scopes one disclosure question names; more cannot be asked and is no disclosure. */
const MAX_SCOPES = 50;
/** The most Products one disclosure question names, as the owner's contract states. */
const MAX_PRODUCTS = 50;

type Subject =
  | { readonly categoryId: string; readonly kind: 'category' }
  | { readonly kind: 'products'; readonly productId: string };

/** The context of a publication as Assortment is asked about it. */
interface Publication {
  readonly channel: SitemapContext['channel'];
  readonly scopes: Scopes['scopes'];
  readonly storefrontApplicationId: string;
}

interface Scopes {
  readonly scopes: readonly { readonly marketId: string; readonly sellingLegalEntityId: string }[];
  /** The next instant at which the set of pairs may change by the clock. */
  readonly validUntil?: DateTime.Utc | undefined;
}

const PositionSchema = Schema.fromJsonString(PublicationDisclosurePositionSchema);
const decodePosition = Schema.decodeUnknownOption(PositionSchema);
const encodePosition = Schema.encodeEffect(PositionSchema);

/** Whoever the current build or operator Action runs for; an owner is asked for nobody else. */
const askingCaller = Effect.gen(function* asking() {
  const authority = yield* OwnerReadAuthority;
  return Option.isSome(authority)
    ? authority.value
    : yield* Effect.fail(unverifiable('NOT_ADMITTED', 'Assortment was asked without a caller an owner admits'));
});

const callFailed = (owner: string) => (failure: OwnerCallFailed) =>
  Effect.logWarning('An owner could not be asked').pipe(
    Effect.annotateLogs({ failure: failure.failure, owner }),
    Effect.andThen(Effect.fail(unverifiable(failure.reason, `${owner} did not answer`))),
  );

const earliest = (...instants: readonly (DateTime.Utc | undefined)[]): DateTime.Utc | undefined =>
  instants.filter(Predicate.isNotUndefined).toSorted(DateTime.Order)[0];

const fail = (reason: Unverifiable['reason'], detail: string) => Effect.fail(unverifiable(reason, detail));
const anotherQuestion = () => fail('OWNER_CONFLICT', 'Assortment answered another question');
const unserved = () => fail('INDETERMINATE', 'The Commerce Market Catalog names no Market that serves anyone');

/** What a route asks Assortment about; other routes are not its to disclose. */
const subjectOfRoute = (route: RouteTarget): Option.Option<Subject> =>
  Match.value(route).pipe(
    Match.withReturnType<Option.Option<Subject>>(),
    Match.tag('ProductRoute', ({ productId }) => Option.some({ kind: 'products', productId })),
    Match.tag('ProductCategoryRoute', ({ categoryId }) => Option.some({ categoryId, kind: 'category' })),
    Match.orElse(() => Option.none()),
  );

const scopesOf = (
  context: SitemapContext,
  tenantId: string,
  answer: ResolveCommerceMarketResponse,
): Effect.Effect<Scopes, Unverifiable> => {
  const named = (
    tuples: Extract<ResolveCommerceMarketResponse, { readonly outcome: 'MARKET_SELECTION_REQUIRED' }>['choices'],
    validUntil: DateTime.Utc | undefined,
  ) => {
    if (tuples.some(({ channel, marketRef }) => channel !== context.channel || marketRef.tenantId !== tenantId)) {
      return fail('OWNER_CONFLICT', 'The Commerce Market Catalog named another Channel or Tenant');
    }
    if (tuples.length > MAX_SCOPES) {
      return fail('INDETERMINATE', 'The Storefront serves more Markets than one disclosure question names');
    }
    return Effect.succeed<Scopes>({
      scopes: tuples.map(({ marketRef, sellingLegalEntityRef }) => ({
        marketId: marketRef.resourceId,
        sellingLegalEntityId: sellingLegalEntityRef.resourceId,
      })),
      validUntil,
    });
  };
  return Match.value(answer).pipe(
    Match.discriminatorsExhaustive('outcome')({
      MARKET_CONFIGURATION_MISSING_OR_INCONSISTENT: unserved,
      MARKET_ELIGIBILITY_UNAVAILABLE: () =>
        fail('OWNER_UNAVAILABLE', 'The Commerce Market Catalog cannot tell eligibility now'),
      MARKET_NOT_ACTIVE: unserved,
      MARKET_NOT_ALLOWED_FOR_STOREFRONT: unserved,
      MARKET_NOT_ALLOWED_FOR_SUBJECT_OR_CHANNEL: unserved,
      MARKET_RESOLVED: ({ nextApplicabilityBoundary, selectedTuple }) =>
        named([selectedTuple], nextApplicabilityBoundary),
      MARKET_SELECTION_REQUIRED: ({ choices, nextApplicabilityBoundary }) => named(choices, nextApplicabilityBoundary),
    }),
  );
};

const evidenceOf = (
  observedAt: DateTime.Utc,
  { generation }: PublicationDisclosurePosition,
  validUntil: DateTime.Utc | undefined,
): OwnerEvidence => {
  const stated = {
    contractVersion: CONTRACT_VERSION,
    observedAt,
    owner: 'ASSORTMENT' as const,
    reference: `commerce.assortment.api.publication-disclosure:${generation}`,
  };
  return validUntil === undefined ? stated : { ...stated, validUntil };
};

const askAssortment = Effect.fnUntraced(function* askAssortment(
  caller: OwnerReadCaller,
  request: typeof PublicationDisclosureRequestSchema.Encoded,
  acquire: OwnerCallAcquirer | undefined,
) {
  const question = yield* Schema.decodeUnknownEffect(PublicationDisclosureRequestSchema)(request).pipe(
    Effect.catchTag('SchemaError', () =>
      Effect.fail(unverifiable('INDETERMINATE', 'Assortment cannot be asked about this context as declared')),
    ),
  );
  return yield* ownerCallsFor(caller, acquire)
    .assortment(question)
    .pipe(Effect.catchTag('OwnerCallFailed', (failure) => callFailed('Assortment')(failure)));
});

/** The statement of Assortment about exactly the asked thing, or nothing. */
const statementOf = (subject: Subject, tenantId: string, answer: PublicationDisclosureResponse) => {
  if (answer.kind === 'indeterminate') {
    return Effect.fail(unverifiable('INDETERMINATE', 'Assortment cannot establish the state of its rules'));
  }
  if (answer.kind === 'changes' || answer.kind === 'purchase' || answer.position.tenantId !== tenantId) {
    return anotherQuestion();
  }
  if (answer.kind === 'category') {
    return subject.kind === 'category' && answer.categoryId === subject.categoryId
      ? Effect.succeed({ answer, outcome: answer.outcome })
      : anotherQuestion();
  }
  const [product, ...others] = answer.products;
  return subject.kind === 'products' && others.length === 0 && product?.productId === subject.productId
    ? Effect.succeed({ answer, outcome: product.outcome })
    : anotherQuestion();
};

/** What a disclosed or withheld subject is, from the statement of Assortment about it; none where it cannot tell. */
const outcomeOf = (
  outcome: 'DISCLOSED' | 'INDETERMINATE' | 'NOT_DISCLOSED',
  answer: Pick<PublicationDisclosureResponse & { readonly kind: 'category' | 'products' }, 'observedAt' | 'position'>,
  scopesValidUntil: DateTime.Utc | undefined,
): DisclosureOutcome => {
  if (outcome === 'INDETERMINATE') {
    return unverifiable('INDETERMINATE', 'Assortment cannot tell whether this is disclosed');
  }
  const evidence = evidenceOf(
    answer.observedAt,
    answer.position,
    earliest(answer.position.validUntil, scopesValidUntil),
  );
  return outcome === 'DISCLOSED'
    ? { _tag: 'Usable', evidence, value: 'DISCLOSED' }
    : { _tag: 'Absent', evidence, reason: 'NOT_PUBLIC' };
};

/** An answer is kept for the build until the instant Assortment or the Market Catalog stated it holds until. */
const keepDisclosure = (outcome: DisclosureOutcome): Option.Option<number | undefined> =>
  Predicate.isTagged(outcome, 'Usable') || Predicate.isTagged(outcome, 'Absent')
    ? Option.some(
        outcome.evidence.validUntil === undefined ? undefined : DateTime.toEpochMillis(outcome.evidence.validUntil),
      )
    : Option.none();

const disclosureKey = (tenantId: string, publication: Publication, subject: Subject) =>
  canonicalKey(
    'disclosure',
    tenantId,
    publication.storefrontApplicationId,
    publication.channel,
    ...publication.scopes.map(({ marketId, sellingLegalEntityId }) => canonicalKey(marketId, sellingLegalEntityId)),
    subject.kind,
    subject.kind === 'category' ? subject.categoryId : subject.productId,
  );

/** The pairs that serve anyone in the sitemap's Storefront and Channel; the Market Catalog is asked once per build. */
const sitemapScopes = Effect.fnUntraced(function* sitemapScopes(
  caller: OwnerReadCaller,
  context: SitemapContext,
  acquire: OwnerCallAcquirer | undefined,
) {
  const tenantId = tenantOf(caller);
  const asked = {
    channel: context.channel,
    effectiveAt: DateTime.formatIso(yield* trustedNow.pipe(Effect.orDie)),
    storefrontRef: { appId: context.application.storefrontAppId, tenantId },
  };
  const question = yield* Schema.decodeUnknownEffect(ResolveCommerceMarketRequestSchema)(asked).pipe(
    Effect.catchTag('SchemaError', () =>
      Effect.fail(unverifiable('INDETERMINATE', 'The Storefront cannot be asked about as declared')),
    ),
  );
  // The question differs between routes by its instant alone, and the answer states until when it holds.
  const markets = yield* marketDiscoveryMemo.run(
    canonicalKey('market-discovery', tenantId, context.application.storefrontAppId, context.channel),
    ownerCallsFor(caller, acquire)
      .marketDiscovery(question)
      .pipe(Effect.catchTag('OwnerCallFailed', (failure) => callFailed('The Commerce Market Catalog')(failure))),
    (answer) =>
      answer.outcome === 'MARKET_RESOLVED' || answer.outcome === 'MARKET_SELECTION_REQUIRED'
        ? Option.some(
            answer.nextApplicabilityBoundary === undefined
              ? undefined
              : answer.nextApplicabilityBoundary.pipe(DateTime.makeUnsafe, DateTime.toEpochMillis),
          )
        : Option.none(),
  );
  return yield* scopesOf(context, tenantId, markets);
});

/** The one seller and Market pair a feed is asked under. */
const feedScopes = ({ commercial }: FeedContext): Publication['scopes'] => [
  { marketId: commercial.marketId, sellingLegalEntityId: commercial.sellingLegalEntityId },
];

const publicationOf = (context: FeedContext | SitemapContext, scopes: Publication['scopes']): Publication => ({
  channel: context.channel,
  scopes,
  storefrontApplicationId: context.application.storefrontApplicationId,
});

/** The seller and Market pairs a context is asked under: the feed's own one, or the ones that serve a sitemap's Storefront. */
const scopesOfContext = (
  caller: OwnerReadCaller,
  context: FeedContext | SitemapContext,
  acquire: OwnerCallAcquirer | undefined,
) =>
  Predicate.isTagged(context, 'SitemapContext')
    ? sitemapScopes(caller, context, acquire)
    : Effect.succeed<Scopes>({ scopes: feedScopes(context) });

/** Keeps what a batch answer states for each Product, only if it names exactly the asked Products once each. */
const keepBatch = Effect.fn('AssortmentDisclosure.keepBatch')(function* keepBatch(
  tenantId: string,
  publication: Publication,
  scopesValidUntil: DateTime.Utc | undefined,
  asked: readonly string[],
  response: PublicationDisclosureResponse,
) {
  if (response.kind !== 'products' || response.position.tenantId !== tenantId) {
    return;
  }
  const answered = new Set(response.products.map(({ productId }) => productId));
  if (response.products.length !== asked.length || asked.some((productId) => !answered.has(productId))) {
    return;
  }
  yield* Effect.forEach(
    response.products,
    ({ outcome, productId }) => {
      const kept = outcomeOf(outcome, response, scopesValidUntil);
      const bound = keepDisclosure(kept);
      return Option.isSome(bound)
        ? disclosureMemo.seed(disclosureKey(tenantId, publication, { kind: 'products', productId }), kept, bound.value)
        : Effect.void;
    },
    { concurrency: 1, discard: true },
  );
});

/** The port over Assortment and the Market Catalog; the acquirer is the Shell's delegation unless a test replaces it. */
export const disclosurePortWith = (acquire?: OwnerCallAcquirer) => {
  const disclose = Effect.fnUntraced(function* disclose(
    caller: OwnerReadCaller,
    publication: Publication,
    subject: Subject,
    scopesValidUntil?: DateTime.Utc,
  ) {
    const question = { ...publication, scopes: [...publication.scopes] };
    // A Product or Category asked again in the same build, for another language of a route for one, is asked once.
    return yield* disclosureMemo.run(
      disclosureKey(tenantOf(caller), publication, subject),
      Effect.gen(function* ask() {
        const response = yield* askAssortment(
          caller,
          subject.kind === 'category'
            ? { ...question, categoryId: subject.categoryId, kind: 'category' }
            : { ...question, kind: 'products', productIds: [subject.productId] },
          acquire,
        );
        const { answer, outcome } = yield* statementOf(subject, tenantOf(caller), response);
        return outcomeOf(outcome, answer, scopesValidUntil);
      }),
      keepDisclosure,
    );
  });

  const discloseRoute = Effect.fn('AssortmentDisclosure.route')(
    function* discloseRoute(context: SitemapContext, _language: LanguageTag, route: RouteTarget) {
      const subject = subjectOfRoute(route);
      if (Option.isNone(subject)) {
        return capabilityMissing('DisclosurePort.discloseRoute');
      }
      const caller = yield* askingCaller;
      const { scopes, validUntil } = yield* sitemapScopes(caller, context, acquire);
      return yield* disclose(caller, publicationOf(context, scopes), subject.value, validUntil);
    },
    Effect.catchTag('Unverifiable', Effect.succeed),
  );

  const discloseSelection = Effect.fn('AssortmentDisclosure.selection')(
    function* discloseSelection(context: FeedContext, selection: OfferSelection) {
      return yield* disclose(yield* askingCaller, publicationOf(context, feedScopes(context)), {
        kind: 'products',
        productId: selection.productId,
      });
    },
    Effect.catchTag('Unverifiable', Effect.succeed),
  );

  /**
   * Asks Assortment for many Products in one question (up to the 50 its contract takes) and keeps what it states for the
   * reads of the same build, so a read of one of them finds its answer. An answer that does not name exactly the asked
   * Products once each, and a question that failed, keep nothing: each Product is then asked for by itself, as before.
   */
  const discloseAhead = Effect.fn('AssortmentDisclosure.ahead')(
    function* discloseAhead(context: FeedContext | SitemapContext, productIds: readonly string[]) {
      if (!(yield* disclosureMemo.active)) {
        return;
      }
      const caller = yield* askingCaller;
      const { scopes, validUntil } = yield* scopesOfContext(caller, context, acquire);
      const publication = publicationOf(context, scopes);
      yield* Effect.forEach(
        Arr.chunksOf([...new Set(productIds)], MAX_PRODUCTS),
        (asked) =>
          askAssortment(
            caller,
            { ...publication, kind: 'products', productIds: asked, scopes: [...scopes] },
            acquire,
          ).pipe(
            Effect.flatMap((response) => keepBatch(tenantOf(caller), publication, validUntil, asked, response)),
            Effect.catchTag('Unverifiable', () => Effect.void),
          ),
        { concurrency: 1, discard: true },
      );
    },
    Effect.catchTag('Unverifiable', () => Effect.void),
  );

  return Layer.mergeAll(
    Layer.succeed(DisclosurePort, { discloseRoute, discloseSelection }),
    Layer.succeed(DisclosurePrefetch, discloseAhead),
  );
};

/** Assortment's change coverage as change signals. Its rules are the Tenant's, so only the Tenant scope reports them. */
export const assortmentChangesSinceWith = (
  acquire?: OwnerCallAcquirer,
): (typeof ChangeSignalsPort.Service)['changesSince'] =>
  Effect.fn('AssortmentDisclosure.changesSince')(
    function* changesSince(read: ChangeRead, position?: OpaqueCursor) {
      const since = position === undefined ? Option.none() : decodePosition(position);
      if (position !== undefined && Option.isNone(since)) {
        return unverifiable('OWNER_CONFLICT', 'The change position is none this adapter issued');
      }
      // The position was decoded here, so its encoding cannot fail.
      const kept = Option.isSome(since)
        ? yield* Schema.encodeEffect(PublicationDisclosurePositionSchema)(since.value).pipe(Effect.orDie)
        : undefined;
      const answer = yield* askAssortment(
        yield* askingCaller,
        kept === undefined ? { kind: 'changes' } : { kind: 'changes', since: kept },
        acquire,
      );
      if (answer.kind === 'indeterminate') {
        return unverifiable('INDETERMINATE', 'Assortment cannot establish the state of its rules');
      }
      if (answer.kind !== 'changes' || answer.position.tenantId !== read.tenantId) {
        return unverifiable('OWNER_CONFLICT', 'Assortment answered another question');
      }
      const resume = OpaqueCursorSchema.make(yield* encodePosition(answer.position).pipe(Effect.orDie));
      const signals =
        answer.changed && read.scope === 'TENANT'
          ? [
              {
                observedAt: answer.observedAt,
                owner: 'ASSORTMENT' as const,
                position: resume,
                scope: { _tag: 'ChangedApplication' as const, application: read.application },
              },
            ]
          : [];
      return {
        _tag: 'Usable' as const,
        evidence: evidenceOf(answer.observedAt, answer.position, answer.position.validUntil),
        value: { resume, signals },
      };
    },
    Effect.catchTag('Unverifiable', Effect.succeed),
  );
