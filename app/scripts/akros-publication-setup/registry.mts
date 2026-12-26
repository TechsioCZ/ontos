import { Effect, Option, Predicate, Record, Schema } from 'effect';
import type { Redacted } from 'effect';
import { executeStorefrontAddressesWithAuthorization } from '../../packages/storefront-url-contracts/src/api/storefront-addresses-client.ts';
import type {
  StorefrontAddressesRequest,
  StorefrontAddressesResponseSchema,
} from '../../packages/storefront-url-contracts/src/apis/storefront-addresses.ts';
import { applicationIdentityEquivalence } from '../../packages/storefront-url-contracts/src/identity.ts';
import type { StorefrontApplicationIdentity } from '../../packages/storefront-url-contracts/src/identity.ts';
import { routeTargetEquivalence } from '../../packages/storefront-url-contracts/src/target.ts';
import {
  ChangeStorefrontAddressPayloadSchema,
  ChangeStorefrontAddressResultSchema,
  ChangeStorefrontLanguagePayloadSchema,
  ChangeStorefrontLanguageResultSchema,
} from '../../verticals/storefront-registry/shared/action-contracts.ts';
import {
  RegisterStorefrontClientBindingPayloadSchema,
  RegisterStorefrontClientBindingResultSchema,
} from '../../verticals/storefront-registry/shared/actions/register-storefront-client-binding.ts';
import {
  ClaimStorefrontHostPayloadSchema,
  ClaimStorefrontHostResultSchema,
} from '../../verticals/storefront-registry/shared/actions/storefront-host.ts';
import { executeChangeStorefrontAddressWithAuthorization } from '../../verticals/storefront-registry/src/api/change-storefront-address-action-client.ts';
import { executeChangeStorefrontLanguageWithAuthorization } from '../../verticals/storefront-registry/src/api/change-storefront-language-action-client.ts';
import { executeClaimStorefrontHostWithAuthorization } from '../../verticals/storefront-registry/src/api/claim-storefront-host-action-client.ts';
import { executeRegisterStorefrontClientBindingWithAuthorization } from '../../verticals/storefront-registry/src/api/register-storefront-client-binding-action-client.ts';
import { failure, reason, record, step } from './plan.mts';
import type { Address, Selection } from './plan.mts';
import type { Owners } from './owners.mts';

type Answer = typeof StorefrontAddressesResponseSchema.Type;
type Profile = Extract<Answer, { _tag: 'PROFILE' }>;
type Change = typeof ChangeStorefrontAddressPayloadSchema.Type;
export interface RegistryTarget extends Selection {
  readonly clientPrincipalId: string;
  readonly host: string;
  readonly sellerId: string;
}

export const readRegistry =
  (owners: Owners, application: StorefrontApplicationIdentity, publicationReader: Redacted.Redacted) =>
  (query: StorefrontAddressesRequest['query']) =>
    owners.issue('storefront-registry', 'tenant', publicationReader).pipe(
      Effect.flatMap(({ authorization, correlation, options }) =>
        executeStorefrontAddressesWithAuthorization({ application, query }, authorization, correlation, options),
      ),
      Effect.mapError(() =>
        failure(
          'Registry read refused or unavailable. Check the address-reader workload and the application PUBLICATION reader grant.',
        ),
      ),
    );

const routeChanges = Effect.fn('Publication.routeChanges')(function* routeChanges(
  profile: Profile,
  target: RegistryTarget,
) {
  const { application, routing } = profile;
  const { catalogLocale, host, language } = target;
  const current = routing.languages.find((row) => row.language === language);
  const namespaces = { content: 'obsah', product: 'produkt', productCategory: 'kategorie' };
  if (current !== undefined) {
    if (
      !current.enabled ||
      current.catalogLocale !== catalogLocale ||
      current.preferredHost !== host ||
      current.urlSegment !== language ||
      current.namespaces.product !== namespaces.product ||
      current.namespaces.productCategory !== namespaces.productCategory ||
      current.servesProductCategories !== true
    ) {
      return yield* failure(
        'Language disabled or routing differs. Review in Registry; setup never overrides an existing language.',
      );
    }
    return [];
  }
  const storefrontApplicationRef = {
    moduleId: 'commerce.storefront-registry',
    resourceId: application.storefrontApplicationId,
    resourceType: 'commerce.storefront-registry.storefront-application',
    tenantId: application.tenantId,
  };
  const operations = ['CREATE', 'ENABLE'] as const;
  return yield* Effect.all(
    operations.map((operation, index) =>
      Schema.decodeUnknownEffect(ChangeStorefrontLanguagePayloadSchema)({
        ...Record.getSomes({ defaultLanguage: Option.fromNullishOr(routing.defaultLanguage) }),
        expectedRevision: profile.profileRevision + index,
        language,
        languages: [
          ...routing.languages,
          {
            catalogLocale,
            enabled: operation === 'ENABLE',
            language,
            namespaces,
            preferredHost: host,
            servesProductCategories: true,
            urlSegment: language,
          },
        ],
        operation,
        reason,
        storefrontApplicationRef,
      }),
    ),
    { concurrency: 1 },
  );
});

/** Never convert a reserved path into a page or move an existing canonical address. The journal revision
 * belongs to the whole application (not to a target), so every observation must agree before the first write. */
export const addressState = (payload: Change, answer: Answer) => {
  if (
    (!Predicate.isTagged(answer, 'UNKNOWN') && !Predicate.isTagged(answer, 'FOUND')) ||
    answer.revision !== payload.expectedRevision
  ) {
    return 'unavailable';
  }
  if (Predicate.isTagged(answer, 'UNKNOWN')) {
    return 'missing';
  }
  const { address } = answer;
  return address.disposition === 'CANONICAL' &&
    address.host === payload.host &&
    address.language === payload.language &&
    address.path === payload.path &&
    routeTargetEquivalence(address.target, payload.target)
    ? 'alreadySet'
    : 'conflict';
};

export const planRegistry = Effect.fn('Publication.planRegistry')(function* plan(
  application: StorefrontApplicationIdentity,
  config: RegistryTarget,
  targets: readonly Address[],
  read: ReturnType<typeof readRegistry>,
) {
  const profile = yield* read({ _tag: 'PROFILE' });
  if (!Predicate.isTagged(profile, 'PROFILE') || !applicationIdentityEquivalence(application, profile.application)) {
    return yield* failure('No current Registry profile for this application');
  }
  const { clientPrincipalId, host, language, sellerId } = config;
  const { storefrontAppId, storefrontApplicationId, tenantId } = application;
  const client = yield* Schema.decodeUnknownEffect(RegisterStorefrontClientBindingPayloadSchema)({
    clientPrincipalId,
    reason,
    sellingLegalEntityIds: [sellerId],
    storefrontAppId,
  });
  const claim = profile.hosts.some((value) => value === host)
    ? undefined
    : yield* Schema.decodeUnknownEffect(ClaimStorefrontHostPayloadSchema)({
        host,
        reason,
        storefrontAppId,
        storefrontApplicationId,
      });
  const languages = yield* routeChanges(profile, config);
  const steps = { addresses: step(), application: step(), client: step(), host: step(), language: step() };
  record(steps.application, 'alreadySet', storefrontAppId);
  record(steps.client, 'unverified', clientPrincipalId, 'Register or verify; binding read is client-only');
  record(steps.host, claim === undefined ? 'alreadySet' : 'toSet', host);
  record(steps.language, languages.length > 0 ? 'toSet' : 'alreadySet', language);
  const addresses: Change[] = [];
  const paths = Map.groupBy(targets, (row) => `${row.kind}:${row.slug}`);
  for (const entries of paths.values()) {
    const [entry] = entries;
    if (entry === undefined) {
      return yield* failure('Empty group of address targets');
    }
    const { kind, resourceId, slug } = entry;
    if (entries.length !== 1 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(slug) || slug.length > 100) {
      for (const bad of entries) {
        record(steps.addresses, 'blocked', bad.resourceId, 'Invalid or duplicate Registry slug');
      }
      continue;
    }
    const ref = { moduleId: 'commerce.catalog', resourceId, tenantId };
    const target =
      kind === 'PRODUCT'
        ? { kind, productRef: { ...ref, resourceType: 'commerce.catalog.product' } }
        : { categoryRef: { ...ref, resourceType: 'commerce.catalog.product-category' }, kind };
    const path = `/${language}/${kind === 'PRODUCT' ? 'produkt' : 'kategorie'}/${slug}`;
    const payload = yield* Schema.decodeUnknownEffect(ChangeStorefrontAddressPayloadSchema)({
      application,
      disposition: 'CANONICAL',
      expectedRevision: profile.revision,
      host,
      language,
      path,
      reason,
      target,
    });
    let state: ReturnType<typeof addressState> = 'missing';
    if (profile.revision !== 0) {
      state = addressState(
        payload,
        yield* read({ _tag: 'TARGET', language: payload.language, target: payload.target }),
      );
      if (state === 'missing') {
        state = addressState(payload, yield* read({ _tag: 'ADDRESS', host: payload.host, path: payload.path }));
      }
    }
    if (state === 'unavailable') {
      return yield* failure('Registry journal unavailable or changed during planning');
    }
    if (state === 'missing') {
      addresses.push(payload);
    }
    if (state === 'conflict') {
      record(steps.addresses, 'blocked', path, 'Path or target already reserved');
    } else {
      record(steps.addresses, state === 'missing' ? 'toSet' : 'alreadySet', path);
    }
  }
  return { addresses, application, claim, client, languages, steps };
});

export const applyRegistry = Effect.fn('Publication.applyRegistry')(function* apply(
  plan: Effect.Success<ReturnType<typeof planRegistry>>,
  { write }: Owners,
) {
  const { addresses, application, claim, client, languages } = plan;
  const binding = yield* write(
    'client',
    client,
    executeRegisterStorefrontClientBindingWithAuthorization,
    RegisterStorefrontClientBindingResultSchema,
  );
  if (
    binding.storefrontApplicationRef.resourceId !== application.storefrontApplicationId ||
    binding.storefrontApplicationRef.tenantId !== application.tenantId ||
    binding.clientPrincipalId !== client.clientPrincipalId
  ) {
    return yield* failure('Client binding belongs to another application');
  }
  if (claim !== undefined) {
    const claimed = yield* write(
      'host',
      claim,
      executeClaimStorefrontHostWithAuthorization,
      ClaimStorefrontHostResultSchema,
    );
    if (
      claimed.host !== claim.host ||
      claimed.storefrontApplicationRef.resourceId !== application.storefrontApplicationId
    ) {
      return yield* failure('Host claim did not match the application');
    }
  }
  for (const payload of languages) {
    const result = yield* write(
      'language',
      payload,
      executeChangeStorefrontLanguageWithAuthorization,
      ChangeStorefrontLanguageResultSchema,
      payload.operation === 'CREATE' ? 2 : 1,
    );
    if (
      result.revision !== payload.expectedRevision + 1 ||
      result.storefrontApplicationRef.resourceId !== application.storefrontApplicationId
    ) {
      return yield* failure('Registry language revision mismatch');
    }
  }
  for (const [index, payload] of addresses.entries()) {
    const expectedRevision = payload.expectedRevision + index;
    const result = yield* write(
      'address',
      { ...payload, expectedRevision },
      executeChangeStorefrontAddressWithAuthorization,
      ChangeStorefrontAddressResultSchema,
    );
    if (!result.changed || result.revision !== expectedRevision + 1) {
      return yield* failure('Registry journal changed; re-run the dry run');
    }
  }
  return binding.created;
});
