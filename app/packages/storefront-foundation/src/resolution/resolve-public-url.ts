import { resourceOperation } from '../d24/host-admission.ts';
import type {
  StorefrontAddressResponse,
  StorefrontPageResponse,
} from '@app/commerce-storefront-api-contracts/host-bindings';
import { ConsumerTargetSchema, encodeTargetReference, routeTargetOf } from '@app/storefront-url-contracts/consumer';

import { ContentFacts } from './content-facts.ts';
import { scopeKey } from '../routing/target-key.ts';
import { servesScope } from '../routing/serves-scope.ts';
import { AddressStoreUnavailableError } from '../address/address-store-unavailable-error.ts';
import type { CanonicalLink } from '../address/links.ts';
import { homepageAlternateLimit, StorefrontLinks } from '../address/links.ts';

import { addressProfileFromDeployment } from '../address/profile.ts';
import { StorefrontUrlResolution } from './url-resolution.ts';
import { D24Reader } from '../d24/d24-reader.ts';
import { StorefrontDeployment } from '../host/deployment.ts';

import {
  PublicUrlSchema,
  CanonicalAddressSchema,
  isTargetOf,
  routeTargetEquivalence,
} from '@app/storefront-url-contracts';
import type {
  CanonicalAddress,
  PublicUrl,
  StorefrontLanguage,
  StorefrontMarketContext,
  StorefrontPublicOutcome,
  StorefrontRouteTarget,
} from '@app/storefront-url-contracts';
import { Layer, Ref, Redacted, Predicate, Duration, Effect, Exit, Match, Option, Schema } from 'effect';

import { decodeVariantParameter, encodeVariantParameter } from '../address/deep-link.ts';
import { normalizeAddressRequest } from '../address/normalize.ts';
import type { ParsedQuery } from '../address/normalize.ts';
import type { AddressProfile } from '../address/profile.ts';

import { canonicalUrlOn } from '../address/public-url.ts';

import { resolveLanguage } from '../host/language.ts';
import type { StorefrontDeploymentProfile } from '../host/profile.ts';
import { withOptional } from '../optional-key.ts';
import { stopOnFailure } from '../routing/owner-outcomes.ts';

import { evaluateTarget, readMarket } from './evaluate-target.ts';
import type { TargetOwners } from './evaluate-target.ts';
import { refusalOfTarget, resolutionOfRefusal } from './url-refusal.ts';
import type { UrlRefusal } from './url-refusal.ts';
import type { PublicUrlRequest, StorefrontResolution } from './url-resolution.ts';

type ProductNavigation = Pick<Extract<StorefrontPublicOutcome, { outcome: 'OK' }>, 'selection' | 'navigationHint'>;

/** The status of a move to the current address: permanent in meaning, and still checked again on every request. */
const PERMANENT = 308;
const TEMPORARY = 307;

/** The most time one request may spend deciding; what is not decided by then is an owner that did not answer. */
export const DEFAULT_RESOLUTION_DEADLINE = Duration.seconds(10);

const redirectOutcome = (disposition: string, location: PublicUrl): StorefrontResolution => ({
  publicOutcome:
    disposition === 'TEMPORARY'
      ? { location, outcome: 'TEMPORARY_REDIRECT', status: TEMPORARY }
      : { location, outcome: 'PERMANENT_REDIRECT', status: PERMANENT },
});

const decodePublicUrl = Schema.decodeUnknownOption(PublicUrlSchema);
const refuse = (refusal: UrlRefusal): Effect.Effect<never, UrlRefusal> => Effect.fail(refusal);

const resolveAlias = (
  profile: StorefrontDeploymentProfile,
  found: Extract<StorefrontAddressResponse, { _tag: 'REDIRECT' }>,
  host: string,
  path: string,
  query: ParsedQuery,
) => {
  const origin = profile.approvedHosts.find((entry) => entry.host === found.host)?.origin;
  const location = decodePublicUrl(found.canonicalUrl);
  if (
    origin === undefined ||
    found.canonicalUrl !== origin + found.path ||
    Option.isNone(location) ||
    (found.host === host && found.path === path) ||
    query.variant.kind !== 'ABSENT'
  ) {
    return refuse({ reason: 'CONFIGURATION_CONFLICT' });
  }
  return Effect.succeed(redirectOutcome(found.disposition, location.value));
};

interface Asked {
  readonly addressProfile: AddressProfile;
  readonly market: StorefrontMarketContext;
  readonly profile: StorefrontDeploymentProfile;
  readonly query: ParsedQuery;
  readonly request: PublicUrlRequest;
}

/**
 * The page of an address whose target is disclosed: its canonical URL, revision and any exact Variant it holds, and the
 * Market the request was resolved for, so that the page reads that and does not ask the owner for it again.
 */
const plainProduct = ({ query, request }: Asked, destination: CanonicalAddress) =>
  destination.target.kind === 'PRODUCT' && query.variant.kind === 'ABSENT' && request.customerSession === undefined;

const pageOf = (
  { market, profile }: Asked,
  destination: CanonicalAddress,
  revision: Extract<StorefrontPublicOutcome, { outcome: 'OK' }>['revision'],
  product?: ProductNavigation,
) =>
  Option.match(canonicalUrlOn(profile, destination), {
    onNone: () => refuse({ disclosed: true, reason: 'CONFIGURATION_CONFLICT' }),
    onSome: (canonical) => {
      const page: StorefrontPublicOutcome = {
        application: profile.application,
        canonical,
        language: destination.language,
        outcome: 'OK',
        revision,
        target: destination.target,
      };
      const withSelection = withOptional(page, 'selection', product?.selection);
      return Effect.succeed<StorefrontResolution>(
        withOptional(
          { publicOutcome: withOptional(withSelection, 'navigationHint', product?.navigationHint) },
          'market',
          market,
        ),
      );
    },
  });

/** The `Location` of a move: the canonical URL on its approved origin, and the exact Variant the visitor asked for. */
const locationOf = (
  { addressProfile, profile }: Asked,
  destination: CanonicalAddress,
  product?: ProductNavigation,
): Option.Option<PublicUrl> =>
  Option.flatMap(canonicalUrlOn(profile, destination), (canonical) => {
    const selection = product?.selection;
    if (selection === undefined) {
      return decodePublicUrl(canonical);
    }
    const url = new URL(canonical);
    url.searchParams.set(addressProfile.queryClasses.variantParameter, encodeVariantParameter(selection.variantRef));
    return decodePublicUrl(url.href);
  });

/**
 * The server's own record of an answer that is not a page: its reason and the owner's evidence, and nothing of the
 * request, the visitor or the target. An outage is a warning and absence is information, so every reason reaches the log
 * the application runs at; the request's correlation id is the one its caller put on the log (`requestId`), and this
 * adds none of its own.
 */
const record = (resolution: StorefrontResolution): Effect.Effect<void> => {
  const { diagnostic, publicOutcome } = resolution;
  if (publicOutcome.outcome === 'OK') {
    return Effect.void;
  }
  const log =
    publicOutcome.outcome === 'UNAVAILABLE' || publicOutcome.outcome === 'RATE_LIMITED'
      ? Effect.logWarning
      : Effect.logInfo;
  return log('The storefront request was not answered with a page', { outcome: publicOutcome.outcome, ...diagnostic });
};

type PublicTarget = Extract<StorefrontAddressResponse, { _tag: 'FOUND' }>['target'];
const routeOf = (profile: StorefrontDeploymentProfile, target: PublicTarget) => {
  const scoped = (kind: 'TENANT' | 'CHANNEL' | 'STOREFRONT') => {
    if (kind === 'TENANT') {
      return { kind };
    }
    const base = { channel: profile.d24.channel, kind };
    return kind === 'CHANNEL' ? base : { ...base, storefrontAppId: profile.application.storefrontAppId };
  };
  const raw =
    target.kind === 'CONTENT'
      ? withOptional(
          {
            contentId: target.contentId,
            kind: target.kind,
            scope: scoped(target.contentScope),
            useKey: target.useKey,
          },
          'subject',
          target.productId === undefined ? undefined : { id: target.productId, kind: 'PRODUCT' },
        )
      : target;
  return Schema.decodeUnknownOption(ConsumerTargetSchema)(raw).pipe(
    Option.flatMap((value) => routeTargetOf(profile.application, value)),
    Option.map((value) => value.target),
  );
};

const referenceOf = (profile: StorefrontDeploymentProfile, target: StorefrontRouteTarget) => {
  if (!isTargetOf(profile.application, target)) {
    return Option.none<string>();
  }
  const raw = Match.value(target).pipe(
    Match.discriminatorsExhaustive('kind')({
      CONTENT: ({ contentRef, kind, pageUse: { subject, useKey }, scope }) => {
        if (
          (subject !== undefined && subject.resourceType !== 'commerce.catalog.product') ||
          (scope.kind !== 'TENANT' && scope.channel !== profile.d24.channel)
        ) {
          return null;
        }
        return withOptional(
          { contentId: contentRef.resourceId, kind, scope, useKey },
          'subject',
          subject === undefined ? undefined : { id: subject.resourceId, kind: 'PRODUCT' },
        );
      },
      HOMEPAGE: ({ kind }) => ({ kind }),
      PRODUCT: ({ kind, productRef }) => ({ kind, productId: productRef.resourceId }),
      PRODUCT_CATEGORY: ({ categoryRef, kind }) => ({ categoryId: categoryRef.resourceId, kind }),
    }),
  );
  return Option.map(Schema.decodeUnknownOption(ConsumerTargetSchema)(raw), encodeTargetReference);
};

const lookupFailure = <E>(cause: E) =>
  new AddressStoreUnavailableError({
    cause: Redacted.make(cause),
    reason: 'The Storefront API could not confirm the requested address',
  });

// Registry aliases can outlive a namespace, but every segment must still be a slug.
const possibleAddress = (profile: AddressProfile, path: string): boolean =>
  (path === '/' || /^(?:\/[a-z0-9]+(?:-[a-z0-9]+)*)+$/u.test(path)) &&
  !profile.reservedPaths.some((reserved) => path === reserved || path.startsWith(`${reserved}/`));

/** One request shares its selected Market with every canonical and alternate lookup. No address survives the request. */
export const registryPageLayer = Layer.unwrap(
  Effect.gen(function* registryPage() {
    const { profile, response } = yield* StorefrontDeployment;
    const reader = yield* D24Reader;
    const ports = yield* Effect.context<TargetOwners>();
    const selected = yield* Ref.make(Option.none<StorefrontMarketContext>());
    const addressProfile = yield* Effect.fromResult(addressProfileFromDeployment(profile)).pipe(
      Effect.mapError(lookupFailure),
    );

    const verifyHomepage = Effect.fn('RegistryPage.verifyHomepage')(function* verify(
      destination: CanonicalAddress,
      market: StorefrontMarketContext | undefined,
    ) {
      // The authenticated page operation checked every mandatory use before releasing these destinations.
      if (response !== undefined) {
        return true;
      }
      // Redirects and alternate links never reach page rendering. Verify their mandatory
      // texts before emitting a Location or hreflang.
      if (destination.target.kind === 'HOMEPAGE' && profile.contentUses.homepage.length > 0) {
        const content = yield* ContentFacts.pipe(Effect.provideContext(ports));
        const context = withOptional(
          {
            application: profile.application,
            channel: profile.d24.channel,
            host: destination.host,
            language: destination.language,
          },
          'market',
          market,
        );
        const disclosed = yield* Effect.forEach(
          profile.contentUses.homepage,
          Effect.fnUntraced(function* verifyUse({ scope, useKey }) {
            if (!servesScope(scope, context)) {
              return false;
            }
            const text = yield* content
              .read({ context, pageUse: { useKey }, scope })
              .pipe(Effect.mapError(lookupFailure));
            if (text.outcome !== 'DISCLOSED') {
              return false;
            }
            if (
              text.facts.language !== context.language ||
              text.facts.useKey !== useKey ||
              scopeKey(text.servedScope) !== scopeKey(scope)
            ) {
              return yield* lookupFailure('Mismatched homepage content');
            }
            return true;
          }),
          { concurrency: 2 },
        );
        if (disclosed.includes(false)) {
          return false;
        }
      }
      return true;
    });

    const checkCanonical = (destination: CanonicalAddress, url: string | undefined) =>
      url === undefined || url === Option.getOrUndefined(canonicalUrlOn(profile, destination));
    const optIn = profile.languages.length > 1 && (response?.indexable ?? profile.indexable) !== false;
    const xDefaultLanguage = response === undefined ? profile.xDefaultLanguage : response.xDefaultLanguage;
    const resolvedPage = yield* Ref.make<Option.Option<StorefrontAddressResponse>>(Option.none());
    const lookup = Effect.fn('RegistryPage.lookup')(function* lookupAddress(
      input:
        | { readonly host: string; readonly language: string; readonly path: string; readonly target?: never }
        | { readonly host?: never; readonly language: string; readonly target: string },
    ) {
      const market = Option.getOrUndefined(yield* Ref.get(selected));
      let answer = response?.page ?? Option.getOrUndefined(yield* Ref.get(resolvedPage));
      if (input.host !== undefined && response === undefined) {
        const address = { host: input.host, path: input.path };
        const query =
          market === undefined
            ? address
            : { ...address, marketId: market.marketId, sellingLegalEntityId: market.sellingLegalEntityId };
        const operation = resourceOperation(profile, input.path);
        const result = yield* reader
          .read<StorefrontPageResponse>({
            call: (client) => {
              if (operation === 'products.localized') {
                return client.products.localized({ query });
              }
              if (operation === 'contents.localized') {
                return client.contents.localized({ query });
              }
              return client.contents.homepage({ query });
            },
            context: withOptional({ application: profile.application, channel: profile.d24.channel }, 'market', market),
            operation,
          })
          .pipe(stopOnFailure);
        if (result.outcome !== 'ANSWER') {
          return yield* lookupFailure(result.outcome);
        }
        answer = result.value.page;
        yield* Ref.set(resolvedPage, Option.some(answer));
      }
      if (answer === undefined) {
        return { _tag: 'UNKNOWN' } as const;
      }
      if (!Predicate.isTagged(answer, 'FOUND')) {
        return answer;
      }
      if (input.target === 'homepage' && answer.homepage !== undefined) {
        answer = {
          _tag: 'FOUND',
          ...answer.homepage,
          disposition: 'CANONICAL',
          language: answer.language,
          revision: answer.revision,
          target: { kind: 'HOMEPAGE' },
        };
      }
      const target = routeOf(profile, answer.target);
      if (
        input.target !== undefined &&
        Option.isSome(target) &&
        Option.getOrUndefined(referenceOf(profile, target.value)) !== input.target
      ) {
        return { _tag: 'UNKNOWN' } as const;
      }
      const language = profile.languages.find((route) => route.language === input.language);
      if (
        Option.isNone(target) ||
        answer.language !== input.language ||
        language === undefined ||
        !addressProfile.hosts.some((host) => host === answer.host)
      ) {
        return yield* lookupFailure('Mismatched address response');
      }
      const destination = yield* Schema.decodeUnknownEffect(CanonicalAddressSchema)({
        application: profile.application,
        createdRevision: answer.revision,
        host: answer.host,
        language: answer.language,
        path: answer.path,
        profileVersion: profile.profileVersion,
        state: 'CANONICAL',
        target: target.value,
      }).pipe(Effect.mapError(lookupFailure));
      if (!checkCanonical(destination, answer.canonicalUrl)) {
        return yield* lookupFailure('Unapproved canonical URL');
      }
      if (!(yield* verifyHomepage(destination, market))) {
        return { _tag: 'UNKNOWN' } as const;
      }
      return { _tag: 'FOUND', alternates: answer.alternates, destination, disposition: answer.disposition } as const;
    });

    const canonicalUrl = Effect.fn('RegistryPage.link')(function* link(
      target: StorefrontRouteTarget,
      language: StorefrontLanguage,
    ) {
      const reference = referenceOf(profile, target);
      if (Option.isNone(reference) || !profile.languages.some((route) => route.language === language)) {
        return Option.none();
      }
      const found = yield* lookup({ language, target: reference.value }).pipe(Effect.mapError(lookupFailure));
      if (!Predicate.isTagged(found, 'FOUND')) {
        return Option.none();
      }
      if (!routeTargetEquivalence(found.destination.target, target) || found.disposition !== 'CANONICAL') {
        return yield* lookupFailure('Mismatched address response');
      }
      return Option.map(canonicalUrlOn(profile, found.destination), (url) => ({
        revision: found.destination.createdRevision,
        url,
      }));
    });
    const links = StorefrontLinks.of({
      alternates: Effect.fn('RegistryPage.alternates')(function* verifyAddresses(
        target: StorefrontRouteTarget,
        current?: CanonicalLink & { readonly language: StorefrontLanguage },
      ) {
        const reference = referenceOf(profile, target);
        if (current === undefined || Option.isNone(reference)) {
          return yield* lookupFailure('No page to verify');
        }
        const { language } = current;
        const request = { language, target: reference.value };
        const found = yield* lookup(request).pipe(Effect.mapError(lookupFailure));
        if (
          !Predicate.isTagged(found, 'FOUND') ||
          found.disposition !== 'CANONICAL' ||
          !routeTargetEquivalence(found.destination.target, target)
        ) {
          return yield* lookupFailure('Page no longer canonical');
        }
        const { alternates, destination } = found;
        const self = canonicalUrlOn(profile, destination);
        const revision = destination.createdRevision;
        if (Option.isNone(self) || (optIn && alternates?.revision !== revision)) {
          return yield* lookupFailure('Unconfirmed page or alternate snapshot');
        }
        const primary = { candidateUrl: self.value, language, revision };
        if (!optIn || alternates === undefined) {
          return { candidates: [primary] };
        }
        const { entries, status } = alternates;
        if (
          status !== 'COMPLETE' ||
          (target.kind === 'HOMEPAGE' && entries.length > homepageAlternateLimit(profile.contentUses.homepage.length))
        ) {
          yield* Effect.logWarning('Omitting incomplete alternate set', {
            status: status === 'COMPLETE' ? 'LIMIT_REACHED' : status,
          });
          return { candidates: [primary] };
        }
        if (new Set([language, ...entries.map((entry) => entry.language)]).size !== entries.length + 1) {
          return yield* lookupFailure('Ambiguous alternate languages');
        }
        const market = Option.getOrUndefined(yield* Ref.get(selected));
        const other = yield* Effect.forEach(
          entries,
          Effect.fnUntraced(function* alternate(entry) {
            const address = yield* Schema.decodeUnknownEffect(CanonicalAddressSchema)({
              ...destination,
              ...entry,
            }).pipe(Effect.mapError(lookupFailure));
            const url = canonicalUrlOn(profile, address);
            if (
              Option.isNone(url) ||
              (entry.url !== undefined && entry.url !== url.value) ||
              !profile.languages.some((route) => route.language === entry.language) ||
              !possibleAddress(addressProfile, address.path)
            ) {
              return yield* lookupFailure('Unapproved alternate address');
            }
            return (yield* verifyHomepage(address, market))
              ? Option.some({ candidateUrl: url.value, language: address.language, revision })
              : Option.none();
          }),
          { concurrency: 2 },
        );
        const candidates = [primary, ...other.flatMap(Option.toArray)];
        return withOptional(
          { candidates },
          'xDefaultCandidate',
          candidates.find((c) => c.language === xDefaultLanguage)?.candidateUrl,
        );
      }),
      canonicalUrl,
      checksAnonymousDisclosure: true,
    });

    const requestLanguage = Effect.fn('RegistryPage.requestLanguage')(function* requestLanguage(
      host: CanonicalAddress['host'],
      path: string,
    ) {
      if (response !== undefined) {
        const { page } = response;
        const language =
          'language' in page
            ? profile.languages.find((route) => route.language === page.language)?.language
            : profile.languages[0]?.language;
        if (language === undefined) {
          return yield* refuse({ reason: 'LANGUAGE_UNSUPPORTED' });
        }
        return { language, outcome: 'LANGUAGE_RESOLVED' } as const;
      }
      const language = resolveLanguage(profile, { host, path });
      if (language.outcome !== 'LANGUAGE_RESOLVED' && language.outcome !== 'LANGUAGE_PREFIX_REDUNDANT') {
        return yield* refuse({ reason: 'LANGUAGE_UNSUPPORTED' });
      }
      if (!possibleAddress(addressProfile, path)) {
        return yield* refuse({ reason: 'ADDRESS_UNKNOWN' });
      }
      return language;
    });

    const navigationOf = Effect.fn('RegistryPage.navigation')(function* navigation(
      asked: Asked,
      destination: CanonicalAddress,
      direct: boolean,
    ): Effect.fn.Return<ProductNavigation | undefined, UrlRefusal, TargetOwners> {
      if (response !== undefined && Predicate.isTagged(response.page, 'FOUND')) {
        // The authenticated resource already evaluated disclosure and the exact selection.
        const { navigationHint, variantId } = response.page;
        if (variantId === undefined) {
          return navigationHint === undefined ? undefined : { navigationHint };
        }
        const selectedVariant = decodeVariantParameter(profile.application, { kind: 'PRESENT', value: variantId });
        if (Option.isNone(selectedVariant) || destination.target.kind !== 'PRODUCT') {
          return yield* refuse({ reason: 'INVALID_SELECTION' });
        }
        return { selection: { kind: 'EXACT_VARIANT', variantRef: selectedVariant.value } };
      }
      if (direct && plainProduct(asked, destination)) {
        return undefined;
      }
      const safe = yield* evaluateTarget({ ...asked, destination });
      return safe.family === 'PRODUCT' ? safe : undefined;
    });
    const resolve = Effect.fn('RegistryPage.resolve')(function* resolveRequest(
      request: PublicUrlRequest,
    ): Effect.fn.Return<StorefrontResolution, UrlRefusal, TargetOwners> {
      const normalized = normalizeAddressRequest(addressProfile, request);
      if (normalized.outcome === 'MALFORMED') {
        return yield* refuse({ reason: 'MALFORMED_URL' });
      }
      const { host, path, query, spelledCanonically } = normalized;
      if (!addressProfile.hosts.includes(host)) {
        return yield* refuse({ reason: 'HOST_UNKNOWN' });
      }
      const language = yield* requestLanguage(host, path);
      const market = yield* readMarket(
        profile,
        { application: profile.application, channel: profile.d24.channel, host, language: language.language },
        request.marketSelection,
      );
      yield* Ref.set(selected, Option.some(market));
      const requested = language.outcome === 'LANGUAGE_PREFIX_REDUNDANT' ? language.canonicalPath : path;
      const found = yield* lookup({ host, language: language.language, path: requested }).pipe(
        Effect.mapError((failure): UrlRefusal =>
          'diagnostic' in failure
            ? refusalOfTarget(failure, {})
            : {
                evidence: { ownerCode: failure.name },
                reason: 'ADDRESS_STORE_UNAVAILABLE',
              },
        ),
      );
      const asked = { addressProfile, market, profile, query, request };
      if (Predicate.isTagged(found, 'REDIRECT')) {
        return yield* resolveAlias(profile, found, host, path, query);
      }
      if (!('destination' in found)) {
        const retired = Predicate.isTagged(found, 'GONE') && requested === path;
        return yield* refuse({ reason: retired ? 'ADDRESS_RETIRED' : 'ADDRESS_UNKNOWN' });
      }
      const { destination, disposition } = found;
      const sameAddress = spelledCanonically && destination.path === path && destination.host === host;
      const direct = disposition === 'CANONICAL' && sameAddress;
      const navigation = yield* navigationOf(asked, destination, direct);
      if (direct) {
        return yield* pageOf(asked, destination, destination.createdRevision, navigation);
      }
      const location = locationOf(asked, destination, navigation);
      if (Option.isNone(location) || sameAddress) {
        return yield* refuse({ disclosed: true, reason: 'CONFIGURATION_CONFLICT' });
      }
      return redirectOutcome(disposition, location.value);
    });
    return Layer.merge(
      Layer.succeed(StorefrontLinks, links),
      Layer.succeed(StorefrontUrlResolution, {
        resolve: (request) =>
          resolve(request).pipe(
            Effect.provideContext(ports),
            Effect.timeoutOption(DEFAULT_RESOLUTION_DEADLINE),
            Effect.map(Option.getOrElse(() => resolutionOfRefusal({ reason: 'OWNER_UNAVAILABLE' }))),
            Effect.match({ onFailure: resolutionOfRefusal, onSuccess: (value) => value }),
            Effect.exit,
            Effect.flatMap((exit) =>
              Exit.isSuccess(exit)
                ? Effect.succeed(exit.value)
                : Effect.logError('The storefront request failed in the application itself', exit.cause).pipe(
                    Effect.as(resolutionOfRefusal({ reason: 'INTERNAL_DEFECT' })),
                  ),
            ),
            Effect.tap(record),
          ),
      }),
    );
  }),
);
