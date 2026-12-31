import { trustedNow } from '@app/core-runtime';
import type {
  StorefrontAddressesResponseSchema,
  StorefrontAddressesRequest,
} from '@app/storefront-url-contracts/storefront-addresses';
import { ApplicationRefSchema } from '../../domain/context.ts';
import { ChannelSchema, PublicationTenantIdSchema, canonicalKey } from '../../domain/identifiers.ts';
import type { ChangeRead } from '../../ports/change-signals.ts';
import type { OpaqueCursor, OwnerEvidence, Unverifiable } from '../../ports/outcomes.ts';
import { StorefrontRouteTargetSchema } from '@app/storefront-url-contracts';
import type { StorefrontRouteTarget } from '@app/storefront-url-contracts';
import { RouteTargetSchema } from '../../domain/items.ts';
import type { RouteTarget } from '../../domain/items.ts';
import {
  CanonicalAddressSchema,
  SiteScopesPort,
  SiteScopeSchema as RegistryPublicationSiteScopeSchema,
} from '../../ports/site-scopes.ts';
import { OpaqueCursorSchema, capabilityMissing } from '../../ports/outcomes.ts';
import { StorefrontAddressesRequestSchema } from '@app/storefront-url-contracts/storefront-addresses';
import { ResolveCommerceMarketRequestSchema } from '@app/commerce-market-catalog-contracts/resolve-commerce-market';
import type { ResolveCommerceMarketResponse } from '@app/commerce-market-catalog-contracts/resolve-commerce-market';
import { CurrentStorefrontApplicationRequestSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import type { CurrentStorefrontApplicationResponse } from '@app/storefront-registry-contracts/current-storefront-application';
import { DateTime, Effect, Layer, Match, Option, Predicate, Schema } from 'effect';
import type { ApplicationRef, CommercialScope } from '../../domain/context.ts';
import type { Channel } from '../../domain/identifiers.ts';
import { registryApplicationMemo } from '../read-memos.ts';
import { StorefrontContextPort } from '../../ports/storefront-context.ts';
import { OwnerReadAuthority } from '../authority.ts';
import { ownerCallsFor, tenantOf } from '../clients.ts';
import type { OwnerCallAcquirer, OwnerCallFailed } from '../clients.ts';
/*
 * What the Storefront Registry and the Commerce Market Catalog answer, as the confirmations of a Publication Context
 * (#1720, #1722). Only a Current answer about exactly what was asked confirms anything. The Registry states which
 * channels of an application are published to anyone; an unstated channel is not public. The Market Catalog does not
 * own a currency, so it confirms the Market, the seller and the Channel of the commercial scope.
 */

const CONTRACT_VERSION = '1';
const marketRefType = 'commerce.market-catalog.market';

const unverifiable = (reason: Unverifiable['reason'], detail: string): Unverifiable => ({
  _tag: 'Unverifiable',
  detail: detail.slice(0, 500),
  reason,
});

const notAdmitted = (method: string) =>
  unverifiable('NOT_ADMITTED', `StorefrontContextPort.${method} was asked without a caller an owner admits`);

const callFailed = (method: string) => (failure: OwnerCallFailed) =>
  Effect.logWarning('An owner could not be asked').pipe(
    Effect.annotateLogs({ failure: failure.failure, method }),
    Effect.andThen(Effect.fail(unverifiable(failure.reason, `StorefrontContextPort.${method} failed`))),
  );

const evidenceOf =
  (owner: OwnerEvidence['owner']) =>
  (observedAt: DateTime.Utc, reference: string, validUntil?: DateTime.Utc | string): OwnerEvidence => {
    const stated = { contractVersion: CONTRACT_VERSION, observedAt, owner, reference: reference.slice(0, 500) };
    return validUntil === undefined ? stated : { ...stated, validUntil: DateTime.makeUnsafe(validUntil) };
  };
const registryEvidence = evidenceOf('STOREFRONT_REGISTRY');
const marketEvidence = evidenceOf('COMMERCE_MARKET_CATALOG');

interface ApplicationQuestion {
  readonly application: ApplicationRef;
  readonly channel: Channel;
  readonly tenantId: string;
}

/** The instant the Registry states a Current answer holds until; none where it states none. */
const boundOfApplication = ({
  effectiveInterval,
  nextApplicabilityBoundary,
}: Extract<CurrentStorefrontApplicationResponse, { readonly outcome: 'CURRENT' }>) => {
  const stated = nextApplicabilityBoundary ?? effectiveInterval.effectiveTo;
  return stated === undefined ? undefined : DateTime.toEpochMillis(DateTime.makeUnsafe(stated));
};

/** The answer of one Registry Read, as far as it is the same for every dimension. */
const registryAnswer = <Value>(
  { application, channel, tenantId }: ApplicationQuestion,
  answer: CurrentStorefrontApplicationResponse,
  now: DateTime.Utc,
  current: (
    found: Extract<CurrentStorefrontApplicationResponse, { readonly outcome: 'CURRENT' }>,
    evidence: OwnerEvidence,
  ) => Value,
) => {
  // Two owners brand the same identifiers; they are compared as the text both state.
  const asked: { readonly storefrontAppId: string; readonly storefrontApplicationId: string } = application;
  if (
    answer.tenantId !== tenantId ||
    answer.storefrontAppId !== asked.storefrontAppId ||
    answer.requestedChannel !== channel
  ) {
    return unverifiable('OWNER_CONFLICT', 'The Storefront Registry answered another request');
  }
  const absent = (reason: 'NOT_ELIGIBLE' | 'NOT_FOUND', reference: string) => ({
    _tag: 'Absent' as const,
    evidence: registryEvidence(now, reference),
    reason,
  });
  return Match.value(answer).pipe(
    Match.discriminatorsExhaustive('outcome')({
      CHANNEL_NOT_ALLOWED: ({ ownerRevision }) => absent('NOT_ELIGIBLE', ownerRevision),
      CURRENT: (found) => {
        const { effectiveInterval, nextApplicabilityBoundary, observedAt, ownerRevision, storefrontApplicationId } =
          found;
        const evidence = registryEvidence(
          DateTime.makeUnsafe(observedAt),
          ownerRevision,
          nextApplicabilityBoundary ?? effectiveInterval.effectiveTo,
        );
        if (storefrontApplicationId === undefined) {
          return unverifiable('INDETERMINATE', 'The Storefront Registry did not name the application it answered for');
        }
        return storefrontApplicationId === application.storefrontApplicationId
          ? current(found, evidence)
          : { _tag: 'OwnerRefused' as const, evidence, reason: 'SCOPE_MISMATCH' as const };
      },
      NOT_CURRENT: ({ lifecycle, ownerRevision }) => ({
        _tag: 'OwnerRefused' as const,
        evidence: registryEvidence(now, ownerRevision),
        reason: lifecycle === 'RETIRED' ? ('APPLICATION_RETIRED' as const) : ('CONTEXT_NOT_ELIGIBLE' as const),
      }),
      NOT_FOUND: () => absent('NOT_FOUND', `not-found:${application.storefrontAppId}`),
      STALE: () => unverifiable('INDETERMINATE', 'The Storefront Registry answer is stale'),
      UNAVAILABLE: () => unverifiable('OWNER_UNAVAILABLE', 'The Storefront Registry is unavailable'),
      UNVERIFIABLE: () => unverifiable('INDETERMINATE', 'The Storefront Registry cannot verify the application'),
    }),
  );
};

const marketAnswer = (
  channel: Channel,
  { currency, marketId, sellingLegalEntityId }: CommercialScope,
  answer: ResolveCommerceMarketResponse,
  now: DateTime.Utc,
) => {
  const notEligible = () => ({
    _tag: 'Absent' as const,
    evidence: marketEvidence(now, `market:${marketId}`),
    reason: 'NOT_ELIGIBLE' as const,
  });
  return Match.value(answer).pipe(
    Match.discriminatorsExhaustive('outcome')({
      MARKET_CONFIGURATION_MISSING_OR_INCONSISTENT: () =>
        unverifiable('OWNER_CONFLICT', 'The Market configuration is missing or inconsistent'),
      MARKET_ELIGIBILITY_UNAVAILABLE: () =>
        unverifiable('OWNER_UNAVAILABLE', 'The Commerce Market Catalog cannot tell eligibility now'),
      MARKET_NOT_ACTIVE: notEligible,
      MARKET_NOT_ALLOWED_FOR_STOREFRONT: notEligible,
      MARKET_NOT_ALLOWED_FOR_SUBJECT_OR_CHANNEL: notEligible,
      MARKET_RESOLVED: ({ evaluatedAt, marketDefinitionRevisionRef, nextApplicabilityBoundary, selectedTuple }) =>
        selectedTuple.marketRef.resourceId === marketId &&
        selectedTuple.sellingLegalEntityRef.resourceId === sellingLegalEntityId &&
        selectedTuple.channel === channel
          ? {
              _tag: 'Usable' as const,
              evidence: marketEvidence(
                evaluatedAt,
                `${marketDefinitionRevisionRef.resourceId}:${selectedTuple.associationRevision}`,
                nextApplicabilityBoundary,
              ),
              value: {
                dimension: 'COMMERCIAL_SCOPE' as const,
                verifiedValue: canonicalKey(sellingLegalEntityId, channel, marketId, currency),
              },
            }
          : unverifiable('OWNER_CONFLICT', 'The Commerce Market Catalog resolved another scope'),
      MARKET_SELECTION_REQUIRED: () =>
        unverifiable('INDETERMINATE', 'The Commerce Market Catalog asks for a selection'),
    }),
  );
};

/** A confirmation that could not be obtained is itself the outcome. */
const orUnverifiable = <Value>(confirmation: Effect.Effect<Value, Unverifiable>) =>
  confirmation.pipe(Effect.catchTag('Unverifiable', (outcome) => Effect.succeed(outcome)));

/** The port over the two owners; the acquirer is the Shell's delegation unless a test replaces it. */
export const storefrontContextPortWith = (acquire?: OwnerCallAcquirer) => {
  const askApplication = Effect.fnUntraced(function* askApplication(
    method: string,
    application: ApplicationRef,
    channel: Channel,
  ) {
    const caller = yield* OwnerReadAuthority;
    if (Option.isNone(caller)) {
      return yield* Effect.fail(notAdmitted(method));
    }
    const now = yield* trustedNow.pipe(Effect.orDie);
    const tenantId = tenantOf(caller.value);
    const request = yield* Schema.decodeUnknownEffect(CurrentStorefrontApplicationRequestSchema)({
      // Unpinned: the Registry lets only a Binding proof pin an identity, so the answer's identity is compared below.
      effectiveAt: DateTime.formatIso(now),
      requestedChannel: channel,
      storefrontAppId: application.storefrontAppId,
      tenantId,
    }).pipe(
      Effect.catchTag('SchemaError', () =>
        Effect.fail(unverifiable('INDETERMINATE', 'The application cannot be asked about as declared')),
      ),
    );
    // Application, Channel and audience are confirmed together by the one statement of the Registry, not by three.
    const answer = yield* registryApplicationMemo.run(
      canonicalKey('registry-application', tenantId, application.storefrontAppId, channel),
      ownerCallsFor(caller.value, acquire)
        .application(request)
        .pipe(Effect.catchTag('OwnerCallFailed', (failure) => callFailed(method)(failure))),
      (stated) => (stated.outcome === 'CURRENT' ? Option.some(boundOfApplication(stated)) : Option.none()),
    );
    return { answer, now, question: { application, channel, tenantId } };
  });

  const confirmApplication = Effect.fn('StorefrontContext.application')(function* confirmApplication(
    application: ApplicationRef,
  ) {
    // The Read answers per Channel and the application exists whichever it serves, so a refused Channel asks the other.
    const first = yield* askApplication('confirmApplication', application, 'B2C');
    const { answer, now, question } =
      first.answer.outcome === 'CHANNEL_NOT_ALLOWED'
        ? yield* askApplication('confirmApplication', application, 'B2B')
        : first;
    if (answer.outcome === 'CHANNEL_NOT_ALLOWED') {
      return unverifiable('INDETERMINATE', 'The Storefront Registry allows the application no Channel');
    }
    return registryAnswer(question, answer, now, (_found, evidence) => ({
      _tag: 'Usable' as const,
      evidence,
      value: {
        dimension: 'STOREFRONT_APPLICATION' as const,
        verifiedValue: canonicalKey(application.storefrontApplicationId, application.storefrontAppId),
      },
    }));
  }, orUnverifiable);

  const confirmAudience = Effect.fn('StorefrontContext.audience')(function* confirmAudience(
    application: ApplicationRef,
    channel: Channel,
  ) {
    const { answer, now, question } = yield* askApplication('confirmAudience', application, channel);
    return registryAnswer(question, answer, now, (found, evidence) =>
      found.publicPublicationChannels?.includes(channel) === true
        ? { _tag: 'Usable' as const, evidence, value: { dimension: 'AUDIENCE' as const, verifiedValue: 'PUBLIC' } }
        : { _tag: 'Absent' as const, evidence, reason: 'NOT_PUBLIC' as const },
    );
  }, orUnverifiable);

  const confirmChannel = Effect.fn('StorefrontContext.channel')(function* confirmChannel(
    application: ApplicationRef,
    channel: Channel,
  ) {
    const { answer, now, question } = yield* askApplication('confirmChannel', application, channel);
    return registryAnswer(question, answer, now, (_found, evidence) => ({
      _tag: 'Usable' as const,
      evidence,
      value: { dimension: 'CHANNEL' as const, verifiedValue: channel },
    }));
  }, orUnverifiable);

  const confirmCommercialScope = Effect.fn('StorefrontContext.commercialScope')(function* confirmCommercialScope(
    application: ApplicationRef,
    channel: Channel,
    commercial: CommercialScope,
  ) {
    const caller = yield* OwnerReadAuthority;
    if (Option.isNone(caller)) {
      return yield* Effect.fail(notAdmitted('confirmCommercialScope'));
    }
    const now = yield* trustedNow.pipe(Effect.orDie);
    const tenantId = tenantOf(caller.value);
    const sellingLegalEntityRef = {
      moduleId: 'core.identity',
      resourceId: commercial.sellingLegalEntityId,
      resourceType: 'core.identity.legal-entity',
      tenantId,
    };
    const request = yield* Schema.decodeUnknownEffect(ResolveCommerceMarketRequestSchema)({
      channel,
      effectiveAt: DateTime.formatIso(now),
      explicitSelection: {
        marketRef: {
          moduleId: 'commerce.market-catalog',
          resourceId: commercial.marketId,
          resourceType: marketRefType,
          tenantId,
        },
        sellingLegalEntityRef,
      },
      sellingLegalEntityRestriction: sellingLegalEntityRef,
      storefrontRef: { appId: application.storefrontAppId, tenantId },
    }).pipe(
      Effect.catchTag('SchemaError', () =>
        Effect.fail(unverifiable('INDETERMINATE', 'The commercial scope cannot be asked about as declared')),
      ),
    );
    const answer = yield* ownerCallsFor(caller.value, acquire)
      .market(request, commercial.sellingLegalEntityId)
      .pipe(Effect.catchTag('OwnerCallFailed', (failure) => callFailed('confirmCommercialScope')(failure)));
    return marketAnswer(channel, commercial, answer, now);
  }, orUnverifiable);

  return Layer.succeed(StorefrontContextPort, {
    confirmApplication,
    confirmAudience,
    confirmChannel,
    confirmCommercialScope,
  });
};

const decodePublicationRoute = Schema.decodeUnknownOption(RouteTargetSchema);

const publicationRouteOf = (target: StorefrontRouteTarget) =>
  Match.value(target).pipe(
    Match.discriminatorsExhaustive('kind')({
      CONTENT: ({ contentRef, pageUse, scope }) => {
        if (pageUse.subject !== undefined) {
          return Option.none<RouteTarget>();
        }
        const contentScope = Match.value(scope).pipe(
          Match.discriminatorsExhaustive('kind')({
            CHANNEL: ({ channel }) => ({ _tag: 'ChannelContentScope', channel }),
            STOREFRONT: ({ channel, storefrontAppId }) => ({
              _tag: 'StorefrontContentScope',
              channel,
              storefrontAppId,
            }),
            TENANT: () => ({ _tag: 'TenantContentScope' }),
          }),
        );
        return decodePublicationRoute({
          _tag: 'ContentRoute',
          contentId: contentRef.resourceId,
          pageUse: pageUse.useKey,
          scope: contentScope,
        });
      },
      HOMEPAGE: () => decodePublicationRoute({ _tag: 'HomepageRoute' }),
      PRODUCT: ({ productRef }) => decodePublicationRoute({ _tag: 'ProductRoute', productId: productRef.resourceId }),
      PRODUCT_CATEGORY: ({ categoryRef }) =>
        decodePublicationRoute({ _tag: 'ProductCategoryRoute', categoryId: categoryRef.resourceId }),
    }),
  );

const registryTargetOf = (route: RouteTarget, tenantId: string) => {
  const target = Match.value(route).pipe(
    Match.tagsExhaustive({
      ContentRoute: ({ contentId, pageUse, scope }) => ({
        contentRef: {
          moduleId: 'commerce.content',
          resourceId: contentId,
          resourceType: 'commerce.content.content',
          tenantId,
        },
        kind: 'CONTENT',
        pageUse: { useKey: pageUse },
        scope: Match.value(scope).pipe(
          Match.tagsExhaustive({
            ChannelContentScope: ({ channel }) => ({ channel, kind: 'CHANNEL' }),
            StorefrontContentScope: ({ channel, storefrontAppId }) => ({
              channel,
              kind: 'STOREFRONT',
              storefrontAppId,
            }),
            TenantContentScope: () => ({ kind: 'TENANT' }),
          }),
        ),
      }),
      HomepageRoute: () => ({ kind: 'HOMEPAGE' }),
      ProductCategoryRoute: ({ categoryId }) => ({
        categoryRef: {
          moduleId: 'commerce.catalog',
          resourceId: categoryId,
          resourceType: 'commerce.catalog.product-category',
          tenantId,
        },
        kind: 'PRODUCT_CATEGORY',
      }),
      ProductRoute: ({ productId }) => ({
        kind: 'PRODUCT',
        productRef: {
          moduleId: 'commerce.catalog',
          resourceId: productId,
          resourceType: 'commerce.catalog.product',
          tenantId,
        },
      }),
    }),
  );
  return Schema.decodeUnknownEffect(StorefrontRouteTargetSchema)(target).pipe(
    Effect.catchTag('SchemaError', () =>
      Effect.fail(unverifiable('INDETERMINATE', 'The Registry target cannot be represented')),
    ),
  );
};

/** Names both revisions: a language or host rule changes the profile alone and is another arrangement of addresses too. */
const addressEvidence = (
  { profileRevision, revision }: Pick<RegistryProfile, 'profileRevision' | 'revision'>,
  observedAt: DateTime.Utc,
): OwnerEvidence => ({
  contractVersion: '1',
  observedAt,
  owner: 'STOREFRONT_ADDRESSES',
  reference: `commerce.storefront-registry.api.storefront-addresses:profile:${profileRevision}:addresses:${revision}`,
});

const asRegistrySchemaConflict =
  (detail: string) =>
  <A, R>(effect: Effect.Effect<A, Schema.SchemaError, R>) =>
    effect.pipe(Effect.catchTag('SchemaError', () => Effect.fail(unverifiable('OWNER_CONFLICT', detail))));

type RegistryProfile = Extract<typeof StorefrontAddressesResponseSchema.Type, { readonly _tag: 'PROFILE' }>;

const RegistryInventoryCursorSchema = Schema.Struct({
  channel: ChannelSchema,
  hosts: Schema.Array(Schema.String),
  profileRevision: Schema.Int,
  request: StorefrontAddressesRequestSchema,
  revision: Schema.Int,
});

const languagesAt = (profile: RegistryProfile, area: RegistryProfile['siteScopes'][number]) =>
  profile.routing.languages.flatMap((language) => {
    if (!language.enabled || String(language.preferredHost) !== String(area.host)) {
      return [];
    }
    if (area.pathPrefix === '/') {
      return [language.language];
    }
    if (language.urlSegment !== undefined) {
      const prefix = `/${language.urlSegment}`;
      const overlaps =
        area.pathPrefix === prefix ||
        area.pathPrefix.startsWith(`${prefix}/`) ||
        prefix.startsWith(`${area.pathPrefix}/`);
      return overlaps ? [language.language] : [];
    }
    const claimedByAnotherLanguage = profile.routing.languages.some(
      (other) =>
        other.urlSegment !== undefined &&
        (area.pathPrefix === `/${other.urlSegment}` || area.pathPrefix.startsWith(`/${other.urlSegment}/`)),
    );
    return claimedByAnotherLanguage ? [] : [language.language];
  });

const registryLanguageIsEnabled = (profile: RegistryProfile, language: string) => {
  const hosts = new Set<string>(profile.hosts);
  return profile.routing.languages.some(
    (entry) => entry.enabled && entry.language === language && hosts.has(entry.preferredHost),
  );
};

/** Registry reservations are candidate addresses; builders still ask each content and disclosure owner. */
export const registrySiteScopesPortWith = (acquire?: OwnerCallAcquirer) => {
  const ask = Effect.fn('PublicationRegistry.addresses')(function* ask(
    application: ApplicationRef,
    query: StorefrontAddressesRequest['query'],
  ) {
    const caller = yield* OwnerReadAuthority;
    if (Option.isNone(caller)) {
      return yield* Effect.fail(notAdmitted('addresses'));
    }
    const payload = yield* Schema.decodeUnknownEffect(StorefrontAddressesRequestSchema)({
      application: { ...application, tenantId: tenantOf(caller.value) },
      query,
    }).pipe(
      Effect.catchTag('SchemaError', () =>
        Effect.fail(unverifiable('INDETERMINATE', 'The Registry request cannot be represented')),
      ),
    );
    const answer = yield* ownerCallsFor(caller.value, acquire)
      .addresses(payload)
      .pipe(Effect.mapError(({ reason }) => unverifiable(reason, 'The Registry address read did not answer')));
    if (
      'application' in answer &&
      (answer.application.tenantId !== payload.application.tenantId ||
        answer.application.storefrontAppId !== payload.application.storefrontAppId ||
        answer.application.storefrontApplicationId !== payload.application.storefrontApplicationId)
    ) {
      return yield* Effect.fail(unverifiable('OWNER_CONFLICT', 'The Registry answered another application'));
    }
    if (Predicate.isTagged(answer, 'CONFLICT') || Predicate.isTagged(answer, 'INVALID_REQUEST')) {
      return yield* Effect.fail(unverifiable('OWNER_CONFLICT', 'The Registry rejected the address snapshot'));
    }
    if (Predicate.isTagged(answer, 'UNAVAILABLE')) {
      return yield* Effect.fail(unverifiable('OWNER_UNAVAILABLE', 'The Registry address snapshot is unavailable'));
    }
    return answer;
  });
  const profile = Effect.fnUntraced(function* profile(application: ApplicationRef) {
    const answer = yield* ask(application, { _tag: 'PROFILE' });
    if (
      !Predicate.isTagged(answer, 'PROFILE') ||
      String(answer.application.storefrontAppId) !== String(application.storefrontAppId) ||
      String(answer.application.storefrontApplicationId) !== String(application.storefrontApplicationId)
    ) {
      return yield* Effect.fail(unverifiable('OWNER_CONFLICT', 'The Registry answered another profile request'));
    }
    return answer;
  });
  const confirmInventorySnapshot = Effect.fnUntraced(function* confirmInventorySnapshot(
    application: ApplicationRef,
    before: RegistryProfile,
    answer: typeof StorefrontAddressesResponseSchema.Type,
  ) {
    if (
      (!Predicate.isTagged(answer, 'PAGE') && !Predicate.isTagged(answer, 'COMPLETE')) ||
      before.revision !== answer.revision
    ) {
      return yield* Effect.fail(unverifiable('OWNER_CONFLICT', 'The address inventory changed during the pass'));
    }
    const after = yield* profile(application);
    const previousHosts = new Set(before.hosts);
    if (
      after.revision !== before.revision ||
      after.profileRevision !== before.profileRevision ||
      after.hosts.length !== before.hosts.length ||
      !after.hosts.every((host) => previousHosts.has(host))
    ) {
      return yield* Effect.fail(unverifiable('OWNER_CONFLICT', 'The address inventory changed during the pass'));
    }
    return yield* Effect.void;
  });
  const scopes = Effect.fnUntraced(function* scopes(application: ApplicationRef) {
    const stated = yield* profile(application);
    const claimedHosts = new Set(stated.hosts);
    const entries = yield* Effect.forEach(
      stated.siteScopes,
      Effect.fnUntraced(function* siteScope(area) {
        if (!claimedHosts.has(area.host)) {
          return yield* Effect.fail(unverifiable('OWNER_CONFLICT', 'A site scope names an unclaimed host'));
        }
        const languages = languagesAt(stated, area);
        if (languages.length === 0) {
          return Option.none();
        }
        const scope = yield* Schema.decodeUnknownEffect(RegistryPublicationSiteScopeSchema)({
          ...area,
          languages,
        }).pipe(
          Effect.catchTag('SchemaError', () =>
            Effect.fail(unverifiable('OWNER_CONFLICT', 'The Registry site scope cannot be represented')),
          ),
        );
        return Option.some(scope);
      }),
      { concurrency: 1 },
    );
    const value = entries.flatMap(Option.toArray);
    return { evidence: addressEvidence(stated, yield* trustedNow.pipe(Effect.orDie)), stated, value };
  });
  return Layer.succeed(SiteScopesPort, {
    addressInventory: (application, area, cursor) =>
      Effect.gen(function* inventory() {
        const before = yield* profile(application);
        if (
          !before.siteScopes.some(
            (scope) => String(scope.host) === String(area.host) && String(scope.pathPrefix) === String(area.pathPrefix),
          ) ||
          !before.hosts.some((host) => String(host) === String(area.host))
        ) {
          return yield* Effect.fail(unverifiable('OWNER_CONFLICT', 'The inventory scope is not currently approved'));
        }
        const authority = yield* OwnerReadAuthority;
        if (Option.isNone(authority)) {
          return yield* Effect.fail(notAdmitted('inventory'));
        }
        const initial = yield* Schema.decodeUnknownEffect(StorefrontAddressesRequestSchema)({
          application: { ...application, tenantId: tenantOf(authority.value) },
          query: { _tag: 'INVENTORY', area: { host: area.host, pathPrefix: area.pathPrefix }, limit: 200 },
        }).pipe(
          Effect.catchTag('SchemaError', () =>
            Effect.fail(unverifiable('INDETERMINATE', 'The inventory scope cannot be represented')),
          ),
        );
        let { query } = initial;
        if (cursor !== undefined) {
          const position = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(RegistryInventoryCursorSchema))(
            cursor,
          ).pipe(
            Effect.catchTag('SchemaError', () =>
              Effect.fail(unverifiable('OWNER_CONFLICT', 'The inventory cursor is invalid')),
            ),
          );
          const { request: continuation } = position;
          const previousHosts = new Set(position.hosts);
          if (
            position.channel !== area.channel ||
            position.revision !== before.revision ||
            position.profileRevision !== before.profileRevision ||
            position.hosts.length !== before.hosts.length ||
            !before.hosts.every((host) => previousHosts.has(host)) ||
            continuation.application.tenantId !== tenantOf(authority.value) ||
            !Predicate.isTagged(continuation.query, 'INVENTORY') ||
            String(continuation.application.storefrontAppId) !== String(application.storefrontAppId) ||
            String(continuation.application.storefrontApplicationId) !== String(application.storefrontApplicationId) ||
            String(continuation.query.area.host) !== String(area.host) ||
            String(continuation.query.area.pathPrefix) !== String(area.pathPrefix)
          ) {
            return yield* Effect.fail(unverifiable('OWNER_CONFLICT', 'The inventory cursor names another scope'));
          }
          ({ query } = continuation);
        }
        const answer = yield* ask(application, query);
        yield* confirmInventorySnapshot(application, before, answer);
        if (!Predicate.isTagged(answer, 'PAGE') && !Predicate.isTagged(answer, 'COMPLETE')) {
          return yield* Effect.fail(unverifiable('OWNER_CONFLICT', 'The Registry did not return an inventory page'));
        }
        const entries = yield* Effect.forEach(
          answer.addresses,
          Effect.fnUntraced(function* inventoryAddress(address) {
            if (
              String(address.host) !== String(area.host) ||
              !(
                area.pathPrefix === '/' ||
                String(address.path) === String(area.pathPrefix) ||
                address.path.startsWith(`${area.pathPrefix}/`)
              )
            ) {
              return yield* Effect.fail(
                unverifiable('OWNER_CONFLICT', 'The inventory contains an address outside its scope'),
              );
            }
            if (address.disposition !== 'CANONICAL') {
              return Option.none();
            }
            const route = publicationRouteOf(address.target);
            if (Option.isNone(route)) {
              return yield* Effect.fail(unverifiable('INDETERMINATE', 'An inventory target cannot be represented'));
            }
            const item = yield* Schema.decodeUnknownEffect(CanonicalAddressSchema)({
              language: address.language,
              revision: address.revision,
              route: route.value,
              url: `https://${address.host}${address.path}`,
            }).pipe(asRegistrySchemaConflict('The inventory address cannot be represented'));
            return Option.some(item);
          }),
          { concurrency: 1 },
        );
        const items = entries.flatMap(Option.toArray);
        const proof = addressEvidence(before, yield* trustedNow.pipe(Effect.orDie));
        if (Predicate.isTagged(answer, 'COMPLETE')) {
          return {
            _tag: 'FinalPage' as const,
            completeness: { _tag: 'SetComplete' as const, evidence: proof },
            evidence: proof,
            items,
          };
        }
        const caller = yield* OwnerReadAuthority;
        if (Option.isNone(caller)) {
          return yield* Effect.fail(notAdmitted('inventory'));
        }
        const continuation = yield* Schema.decodeUnknownEffect(StorefrontAddressesRequestSchema)({
          application: { ...application, tenantId: tenantOf(caller.value) },
          query: {
            _tag: 'INVENTORY',
            area: { host: area.host, pathPrefix: area.pathPrefix },
            cursor: answer.cursor,
            limit: 200,
          },
        }).pipe(
          Effect.catchTag('SchemaError', () =>
            Effect.fail(unverifiable('INDETERMINATE', 'The inventory cursor cannot be represented')),
          ),
        );
        const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(RegistryInventoryCursorSchema))({
          channel: area.channel,
          hosts: before.hosts,
          profileRevision: before.profileRevision,
          request: continuation,
          revision: before.revision,
        }).pipe(
          Effect.catchTag('SchemaError', () =>
            Effect.fail(unverifiable('INDETERMINATE', 'The inventory cursor cannot be encoded')),
          ),
        );
        const next = yield* Schema.decodeUnknownEffect(OpaqueCursorSchema)(encoded).pipe(
          Effect.catchTag('SchemaError', () =>
            Effect.fail(unverifiable('INDETERMINATE', 'The inventory cursor exceeds the supported bound')),
          ),
        );
        return { _tag: 'MorePages' as const, evidence: proof, items, next };
      }).pipe(orUnverifiable),
    canonicalAddress: (application, route, language) =>
      Effect.gen(function* canonical() {
        const current = yield* profile(application);
        const caller = yield* OwnerReadAuthority;
        if (Option.isNone(caller)) {
          return yield* Effect.fail(notAdmitted('canonical'));
        }
        const target = yield* registryTargetOf(route, tenantOf(caller.value));
        const query = yield* Schema.decodeUnknownEffect(StorefrontAddressesRequestSchema)({
          application: { ...application, tenantId: tenantOf(caller.value) },
          query: { _tag: 'TARGET', language, target },
        }).pipe(
          Effect.catchTag('SchemaError', () =>
            Effect.fail(unverifiable('INDETERMINATE', 'The canonical request cannot be represented')),
          ),
        );
        const answer = yield* ask(application, query.query);
        const proof = addressEvidence(current, yield* trustedNow.pipe(Effect.orDie));
        const absent = { _tag: 'Absent' as const, evidence: proof, reason: 'NOT_PUBLIC' as const };
        if (
          (!Predicate.isTagged(answer, 'FOUND') && !Predicate.isTagged(answer, 'UNKNOWN')) ||
          answer.revision !== current.revision
        ) {
          return yield* Effect.fail(unverifiable('OWNER_CONFLICT', 'The canonical address changed during the read'));
        }
        const finalProfile = yield* profile(application);
        const currentHosts = new Set(current.hosts);
        if (
          finalProfile.revision !== current.revision ||
          finalProfile.profileRevision !== current.profileRevision ||
          finalProfile.hosts.length !== current.hosts.length ||
          !finalProfile.hosts.every((host) => currentHosts.has(host))
        ) {
          return yield* Effect.fail(unverifiable('OWNER_CONFLICT', 'The profile changed during canonical resolution'));
        }
        if (Predicate.isTagged(answer, 'UNKNOWN')) {
          return absent;
        }
        const address = answer.canonical ?? answer.address;
        if (
          address.disposition !== 'CANONICAL' ||
          !current.routing.indexable ||
          !current.hosts.includes(address.host) ||
          !current.routing.languages.some(
            (entry) =>
              entry.enabled && entry.language === language && String(entry.preferredHost) === String(address.host),
          )
        ) {
          return absent;
        }
        const found = publicationRouteOf(address.target);
        if (
          Option.isNone(found) ||
          !Schema.toEquivalence(StorefrontRouteTargetSchema)(target, address.target) ||
          !Schema.toEquivalence(RouteTargetSchema)(route, found.value) ||
          address.language !== language
        ) {
          return yield* Effect.fail(unverifiable('OWNER_CONFLICT', 'The canonical address answers another target'));
        }
        const value = yield* Schema.decodeUnknownEffect(CanonicalAddressSchema)({
          language,
          revision: address.revision,
          route,
          url: `https://${address.host}${address.path}`,
        }).pipe(
          Effect.catchTag('SchemaError', () =>
            Effect.fail(unverifiable('OWNER_CONFLICT', 'The canonical address cannot be represented')),
          ),
        );
        return { _tag: 'Usable' as const, evidence: proof, value };
      }).pipe(orUnverifiable),
    confirmLanguage: (application, language) =>
      Effect.gen(function* confirmLanguage() {
        const current = yield* profile(application);
        const proof = addressEvidence(current, yield* trustedNow.pipe(Effect.orDie));
        return registryLanguageIsEnabled(current, language)
          ? {
              _tag: 'Usable' as const,
              evidence: proof,
              value: { dimension: 'LANGUAGE' as const, verifiedValue: language },
            }
          : { _tag: 'Absent' as const, evidence: proof, reason: 'NOT_ELIGIBLE' as const };
      }).pipe(orUnverifiable),
    confirmSiteScope: (application, area) =>
      scopes(application).pipe(
        Effect.map(({ evidence, value }) =>
          value.some((scope) => scope.host === area.host && scope.pathPrefix === area.pathPrefix)
            ? {
                _tag: 'Usable' as const,
                evidence,
                value: { dimension: 'SITE_SCOPE' as const, verifiedValue: canonicalKey(area.host, area.pathPrefix) },
              }
            : { _tag: 'Absent' as const, evidence, reason: 'NOT_ELIGIBLE' as const },
        ),
        orUnverifiable,
      ),
    offerAddress: () => Effect.succeed(capabilityMissing('Registry exact offer address contract')),
    siteScopes: (application) =>
      scopes(application).pipe(
        Effect.map(({ evidence, value }) => ({ _tag: 'Usable' as const, evidence, value })),
        orUnverifiable,
      ),
  });
};

const RegistryRevisionPositionSchema = Schema.Struct({
  application: ApplicationRefSchema,
  channel: ChannelSchema,
  hosts: Schema.Array(Schema.String),
  profileRevision: Schema.Int,
  revision: Schema.Int,
  tenantId: PublicationTenantIdSchema,
});

/** A bounded profile poll invalidates the whole application; it never claims to be the Registry change journal. */
export const registryAddressChangesWith =
  (acquire?: OwnerCallAcquirer) => (read: ChangeRead, position?: OpaqueCursor) =>
    Effect.gen(function* changes() {
      const caller = yield* OwnerReadAuthority;
      if (Option.isNone(caller) || read.tenantId !== tenantOf(caller.value)) {
        return yield* Effect.fail(notAdmitted('changes'));
      }
      const payload = yield* Schema.decodeUnknownEffect(StorefrontAddressesRequestSchema)({
        application: { ...read.application, tenantId: read.tenantId },
        query: { _tag: 'PROFILE' },
      }).pipe(
        Effect.catchTag('SchemaError', () =>
          Effect.fail(unverifiable('INDETERMINATE', 'The Registry profile request is invalid')),
        ),
      );
      const answer = yield* ownerCallsFor(caller.value, acquire)
        .addresses(payload)
        .pipe(Effect.mapError(({ reason }) => unverifiable(reason, 'The Registry profile poll did not answer')));
      if (!Predicate.isTagged(answer, 'PROFILE')) {
        return yield* Effect.fail(
          unverifiable(
            Predicate.isTagged(answer, 'CONFLICT') ? 'OWNER_CONFLICT' : 'OWNER_UNAVAILABLE',
            'No current Registry profile was confirmed',
          ),
        );
      }
      if (
        answer.application.tenantId !== payload.application.tenantId ||
        answer.application.storefrontAppId !== payload.application.storefrontAppId ||
        answer.application.storefrontApplicationId !== payload.application.storefrontApplicationId
      ) {
        return yield* Effect.fail(
          unverifiable('OWNER_CONFLICT', 'The Registry profile poll answered another application'),
        );
      }
      const observedAt = yield* trustedNow.pipe(Effect.orDie);
      const evidence = addressEvidence(answer, observedAt);
      const snapshot = {
        application: read.application,
        channel: read.channel,
        hosts: [...answer.hosts].toSorted(),
        profileRevision: answer.profileRevision,
        revision: answer.revision,
        tenantId: read.tenantId,
      };
      const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(RegistryRevisionPositionSchema))(snapshot).pipe(
        Effect.catchTag('SchemaError', () =>
          Effect.fail(unverifiable('INDETERMINATE', 'The Registry profile position cannot be encoded')),
        ),
      );
      const resume = yield* Schema.decodeUnknownEffect(OpaqueCursorSchema)(encoded).pipe(
        Effect.catchTag('SchemaError', () =>
          Effect.fail(unverifiable('INDETERMINATE', 'The Registry profile position exceeds the supported bound')),
        ),
      );
      const previous = Schema.decodeUnknownOption(Schema.fromJsonString(RegistryRevisionPositionSchema))(position);
      if (
        position !== undefined &&
        (Option.isNone(previous) ||
          previous.value.tenantId !== read.tenantId ||
          previous.value.channel !== read.channel ||
          !Schema.toEquivalence(ApplicationRefSchema)(previous.value.application, read.application))
      ) {
        return { _tag: 'SignalPositionLost' as const, evidence };
      }
      const unchanged =
        Option.isSome(previous) && Schema.toEquivalence(RegistryRevisionPositionSchema)(previous.value, snapshot);
      return {
        _tag: 'Usable' as const,
        evidence,
        value: {
          resume,
          signals: unchanged
            ? []
            : [
                {
                  observedAt,
                  owner: 'STOREFRONT_ADDRESSES' as const,
                  position: resume,
                  scope: { _tag: 'ChangedApplication' as const, application: read.application },
                },
              ],
        },
      };
    }).pipe(orUnverifiable);
