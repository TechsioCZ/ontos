import { NodeServices } from '@effect/platform-node';
import { Effect, Layer, Option, Predicate, Schema } from 'effect';
import type { Scope } from 'effect';
import type { Digest, SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';
import { makeCommerceExternalIdentityDeployment } from '../../api/auth/commerce-external-identity-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { issueGatewayContextAssertion, makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../../tests/fixtures/application-composition.ts';
import { templateDatabaseLayer, withAccessAdminCase } from '../../tests/support/access-admin-real-gate-fixture.ts';
import type { AccessAdminCase } from '../../tests/support/access-admin-real-gate-fixture.ts';
import {
  assortmentPolicyOf,
  nameCatalogProducts,
  seedCatalogProducts,
} from '../../tests/support/commerce-storefront-products.ts';
import {
  makeWorld,
  marketCatalog,
  productRequests,
  ProductDetailSchema,
  registry,
} from '../../tests/support/commerce-storefront-world.ts';
import type { World } from '../../tests/support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../../tests/support/impersonation-service-doubles.ts';
import { staffRequest } from '../../tests/support/storefront-acceptance/world.ts';
import { LocalizedProductResponseSchema } from '../../../../packages/commerce-storefront-api-contracts/src/host-bindings.ts';
import { GatewayTrustedPrincipalContextSchema } from '../../../../packages/shared-contracts/src/gateway-context.ts';
import { StorefrontAddressesRequestSchema } from '../../../../packages/storefront-url-contracts/src/apis/storefront-addresses.ts';
import { ApplicationRefSchema } from '../../../../verticals/channel-publication/src/domain/context.ts';
import { disclosurePortWith } from '../../../../verticals/channel-publication/src/owners/assortment/disclosure.ts';
import { OwnerReadAuthority } from '../../../../verticals/channel-publication/src/owners/authority.ts';
import type { OwnerCallAcquirer } from '../../../../verticals/channel-publication/src/owners/clients.ts';
import { ownerCallsFor } from '../../../../verticals/channel-publication/src/owners/clients.ts';
import { StorefrontContextPort } from '../../../../verticals/channel-publication/src/ports/storefront-context.ts';
import {
  registrySiteScopesPortWith,
  storefrontContextPortWith,
} from '../../../../verticals/channel-publication/src/owners/storefront/storefront-context.ts';
import {
  acceptanceServices,
  buildersOver,
  createSitemap,
  documentPath,
  heldBuild,
  lastFailureReason,
  locationsOf,
  makeAcceptanceWorld,
  ownerInputs,
  requestRefresh,
  serve,
  sitemapOf,
  workerRun,
} from '../../../../verticals/channel-publication/tests/support/acceptance-world.fixture.ts';
import { operatorOwners } from '../../../../verticals/channel-publication/tests/support/operator-owners.fixture.ts';

/*
 * #2385. REAL: the Storefront Registry, Assortment, Market Catalog, Catalog and Storefront API processes with their own
 * access decisions, and Channel Publication's owner adapters, builder, worker run and HTTP origin.
 * LABELLED TEST SETUP: an operator's own assertions stand in for the builder's outbox delegation (the Market is asked
 * in the scope of the Storefront), Content publishes nothing, the part directory is fixed, and Channel Publication has
 * its own database with the module and key services its acceptance tests use.
 */
const host = 'obchod.cz';
const languages = [
  { catalogLocale: 'cs-CZ', language: 'cs' },
  { catalogLocale: 'de-DE', language: 'de' },
].map(({ catalogLocale, language }) => ({
  catalogLocale,
  enabled: true,
  language,
  namespaces: { content: 'articles', product: 'product', productCategory: 'category' },
  preferredHost: host,
  urlSegment: language,
}));
const pathOf = (language: string) => `/${language}/product/sample`;
const urlOf = (language: string) => `https://${host}${pathOf(language)}`;
const categoryPath = '/cs/category/sample';

const prepare = Effect.fn('Sitemap.prepare')(function* prepare(accessCase: AccessAdminCase) {
  const shop = yield* makeWorld(
    accessCase,
    {
      makeAuthDatabase,
      makeAuthenticationServiceDouble,
      makeCommerceExternalIdentityDeployment,
      makeCompositionSnapshot,
      makeGatewayIssuerLayer,
      makeInstalledModuleCatalogLoader,
      makeShellAuthenticationApiRuntime,
    },
    { routeDeadlineMillis: 60_000 },
  );
  const { applicationId, storefrontAppId, tenantA: tenantId } = shop;
  const application = { storefrontAppId, storefrontApplicationId: applicationId, tenantId };
  const scope = yield* accessCase.scopeFor('member');
  yield* accessCase.assignRole({
    capabilityKeys: [
      'commerce.storefront-registry.storefront-address.change',
      'commerce.storefront-registry.storefront-language.change',
      'commerce.storefront-registry.storefront-application.read-current',
      'commerce.storefront-registry.storefront-addresses.read',
      'commerce.assortment.publication-disclosure.read',
      'commerce.market-catalog.market.resolve',
    ],
    persona: 'member',
  });
  const { secret } = yield* shop.bindKey(scope.principalId, tenantId);
  const operator = { secret, world: shop };
  const [product] = yield* seedCatalogProducts(accessCase, { count: 1, tenantId });
  if (product === undefined) {
    return yield* Effect.die('Missing fixture Product');
  }
  const { categoryId, productId } = product;
  const bind = yield* assortmentPolicyOf(accessCase, {
    legalEntityId: shop.companyA,
    marketId: shop.marketId,
    storefrontApplicationId: applicationId,
    tenantId,
  });
  yield* bind({ effect: 'ALLOW' });
  const translate = (locale: string) =>
    nameCatalogProducts(accessCase, { locales: [locale], productIds: [productId], tenantId });
  yield* translate('cs-CZ');

  // Seed the initial public, bilingual revision and host only. All reservations and the
  // subsequent language transition go through Registry Actions.
  const routing = { defaultLanguage: 'cs', indexable: true, languages, siteScopes: [{ host, pathPrefix: '/' }] };
  yield* accessCase.admin`insert into storefront_registry.storefront_host_reservations
    (host, host_normalizer_version, tenant_id, storefront_application_id, state, current_revision)
    values (${host}, 1, ${tenantId}, ${applicationId}, 'CURRENT', 1)`;
  yield* accessCase.admin`insert into storefront_registry.storefront_application_revisions
    (tenant_id, storefront_application_id, revision_number, allowed_channels, public_publication_channels,
     lifecycle, effective_from, reason, action_invocation_id, acting_principal_id, routing)
    values (${tenantId}, ${applicationId}, 2, '["B2C"]', '["B2C"]', 'ACTIVE', now() - interval '1 hour',
      'Bilingual public fixture', gen_random_uuid(), ${scope.principalId}, ${JSON.stringify(routing)}::jsonb)`;
  yield* accessCase.admin`update storefront_registry.storefront_applications set current_revision = 2
    where tenant_id = ${tenantId} and storefront_application_id = ${applicationId}`;
  const catalogRef = (resourceId: string, resourceType: string) => ({
    moduleId: 'commerce.catalog',
    resourceId,
    resourceType,
    tenantId,
  });
  const reserve = Effect.fnUntraced(function* reserve(
    expectedRevision: number,
    language: string,
    path: string,
    target: Readonly<Record<string, Readonly<Record<string, string>> | string>>,
  ) {
    const assigned = yield* staffRequest(operator, {
      action: 'change-storefront-address',
      body: {
        application,
        disposition: 'CANONICAL',
        expectedRevision,
        host,
        language,
        path,
        reason: 'Reserve a canonical address',
        target,
      },
      module: registry,
    });
    expect(assigned.status, assigned.text).toBe(200);
  });
  for (const [expectedRevision, { language }] of languages.entries()) {
    yield* reserve(expectedRevision, language, pathOf(language), {
      kind: 'PRODUCT',
      productRef: catalogRef(productId, 'commerce.catalog.product'),
    });
  }
  const reserveCategory = reserve(languages.length, 'cs', categoryPath, {
    categoryRef: catalogRef(categoryId, 'commerce.catalog.product-category'),
    kind: 'PRODUCT_CATEGORY',
  });
  const disable = staffRequest(operator, {
    action: 'change-storefront-language',
    body: {
      defaultLanguage: 'cs',
      expectedRevision: 2,
      language: 'de',
      languages: languages.map((route) => ({ ...route, enabled: route.language !== 'de' })),
      operation: 'DISABLE',
      reason: 'Disable only German after enumeration',
      storefrontApplicationRef: {
        moduleId: 'commerce.storefront-registry',
        resourceId: applicationId,
        resourceType: 'commerce.storefront-registry.storefront-application',
        tenantId,
      },
    },
    module: registry,
  });
  // The next revision, equal to the current one and stating the public B2C grant: another change of the profile alone,
  // seeded like revision 2.
  const grantAgain = Effect.gen(function* grantAgain() {
    yield* accessCase.admin`insert into storefront_registry.storefront_application_revisions
      (tenant_id, storefront_application_id, revision_number, allowed_channels, public_publication_channels,
       lifecycle, effective_from, reason, action_invocation_id, acting_principal_id, allowed_origins, routing)
      select tenant_id, storefront_application_id, revision_number + 1, allowed_channels, '["B2C"]',
        lifecycle, effective_from, 'State the public grant again', gen_random_uuid(), acting_principal_id,
        allowed_origins, routing
      from storefront_registry.storefront_application_revisions
      where tenant_id = ${tenantId} and storefront_application_id = ${applicationId} and revision_number = 3`;
    yield* accessCase.admin`update storefront_registry.storefront_applications set current_revision = 4
      where tenant_id = ${tenantId} and storefront_application_id = ${applicationId}`;
  });
  const principal = yield* Schema.decodeUnknownEffect(GatewayTrustedPrincipalContextSchema)(scope);
  // Discovery belongs to the enrolled builder; a person's Market question is admitted in one Storefront's scope.
  const seller = yield* Schema.decodeUnknownEffect(GatewayTrustedPrincipalContextSchema)({
    ...(yield* accessCase.scopeFor('member', shop.companyA)),
    trustedStorefrontId: storefrontAppId,
    trustedStorefrontResourceId: applicationId,
  });
  const acquire: OwnerCallAcquirer = ({ audience }) =>
    issueGatewayContextAssertion({
      audience,
      compositionRevision: shop.compositionRevision,
      principal: audience === marketCatalog ? seller : principal,
    }).pipe(
      Effect.provide(shop.issuerLayer),
      Effect.orDie,
      Effect.map(({ apiBaseUrl, compositionRevision, expiresAt, token }) => ({
        apiBaseUrl: shop.shellOrigin + apiBaseUrl,
        authorization: `Bearer ${token}` as const,
        compositionRevision,
        expiresAt,
      })),
    );
  const ports = Layer.mergeAll(
    storefrontContextPortWith(acquire),
    registrySiteScopesPortWith(acquire),
    disclosurePortWith(acquire),
  );
  const owners = Layer.merge(operatorOwners, ports);
  const caller = { _tag: 'Requester', scope } as const;
  const calls = ownerCallsFor(caller, acquire);
  const addresses = (
    query: { _tag: 'PROFILE' } | { _tag: 'INVENTORY'; area: { host: string; pathPrefix: string }; limit: number },
  ) =>
    Schema.decodeUnknownEffect(StorefrontAddressesRequestSchema)({ application, query }).pipe(
      Effect.flatMap(calls.addresses),
    );
  const profile = addresses({ _tag: 'PROFILE' });
  const inventory = addresses({ _tag: 'INVENTORY', area: { host, pathPrefix: '/' }, limit: 10 });
  const app = yield* Schema.decodeUnknownEffect(ApplicationRefSchema)(application);
  const audience = StorefrontContextPort.pipe(
    Effect.flatMap((port) => port.confirmAudience(app, 'B2C')),
    Effect.provide(ports),
  );
  const publication = yield* makeAcceptanceWorld;
  const builders = buildersOver(publication, Layer.merge(ownerInputs({}), ports));
  const target = yield* createSitemap(publication, {
    application: { storefrontAppId, storefrontApplicationId: applicationId },
    host,
    tenantId,
  }).pipe(Effect.provide(owners), Effect.provideService(OwnerReadAuthority, Option.some(caller)));
  const { download } = yield* serve(publication);
  const listed = Effect.gen(function* listed() {
    const { index, parts } = yield* sitemapOf(download, target);
    expect(index.status).toBe(200);
    expect(parts.length).toBeGreaterThan(0);
    expect(parts.filter(({ status }) => status !== 200)).toEqual([]);
    return parts.flatMap((part) => locationsOf(part.text)).toSorted();
  });
  const issue = Effect.gen(function* issue() {
    yield* requestRefresh(publication, target);
    const result = yield* workerRun(publication, target, builders, { owners });
    expect(result, yield* lastFailureReason(publication, target)).toMatchObject({ outcome: 'ISSUED' });
    return yield* listed;
  });
  return {
    audience,
    builders,
    caller,
    disable,
    download,
    grantAgain,
    inventory,
    issue,
    owners,
    productId,
    profile,
    publication,
    reserveCategory,
    shop,
    target,
    translate,
  };
});

const page = Effect.fn('Sitemap.page')(function* page(shop: World, bearer: string, path: string) {
  const answer = yield* shop.storefrontCall({
    bearer,
    path: `products/${encodeURIComponent(path)}?host=${host}`,
  });
  expect(answer.status, answer.text).toBe(200);
  return (yield* Schema.decodeUnknownEffect(Schema.fromJsonString(LocalizedProductResponseSchema))(answer.text)).page;
});

type Fixture = Effect.Success<ReturnType<typeof prepare>>;
const scenario = <E>(
  check: (fixture: Fixture) => Effect.Effect<void, E, Digest.Digest | Scope.Scope | SecureRandom.SecureRandom>,
) =>
  withAccessAdminCase((accessCase) =>
    Effect.scoped(
      Effect.gen(function* run() {
        const fixture = yield* prepare(accessCase);
        yield* check(fixture).pipe(Effect.provideService(OwnerReadAuthority, Option.some(fixture.caller)));
      }).pipe(Effect.provide(Layer.merge(NodeServices.layer, acceptanceServices)), Effect.orDie),
    ),
  );

const germanDisabled = {
  revision: 2,
  routing: {
    languages: [
      { enabled: true, language: 'cs' },
      { enabled: false, language: 'de' },
    ],
  },
};

const issuedCount = ({ publication, target }: Fixture) =>
  publication.admin`select revision_id from channel_publication.issuance where target_id = ${target.targetId}`.pipe(
    Effect.map((rows) => rows.length),
  );

/** An issued bilingual sitemap, then its next build held after it finished, then only the German route disabled. */
const heldAcrossDisable = Effect.fn('Sitemap.heldAcrossDisable')(function* heldAcrossDisable({
  audience,
  builders,
  disable,
  download,
  inventory,
  issue,
  owners,
  profile,
  publication,
  target,
  translate,
}: Fixture) {
  yield* translate('de-DE');
  expect(yield* issue).toEqual([urlOf('cs'), urlOf('de')]);
  const path = documentPath(target);
  const issued = yield* download(path);
  const conditional = { 'if-none-match': issued.headers['etag'] ?? '' };
  expect([issued.status, (yield* download(path, conditional)).status]).toEqual([200, 304]);
  const reserved = yield* inventory;
  expect(yield* profile).toMatchObject({ profileRevision: 2, revision: 2 });
  expect(Predicate.isTagged(yield* audience, 'Usable')).toBe(true);
  yield* requestRefresh(publication, target);
  const held = yield* heldBuild(publication, target, builders, { owners });
  expect(held.built).toMatchObject({ listedAddresses: [urlOf('cs'), urlOf('de')] });
  const changed = yield* disable;
  expect(changed.status, changed.text).toBe(200);
  // No address moved: the address revision and the inventory are the ones the build read.
  expect(yield* profile).toMatchObject({ ...germanDisabled, profileRevision: 3 });
  expect(yield* inventory).toEqual(reserved);
  return Effect.gen(function* releaseAndCheckServing() {
    const result = yield* held.release;
    for (const response of [yield* download(path), yield* download(path, conditional)]) {
      expect([response.status, response.headers['cache-control']]).toEqual([503, 'no-store']);
      expect(response.text).not.toContain('<sitemapindex');
    }
    return result;
  });
});

it.layer(templateDatabaseLayer, { excludeTestServices: true, timeout: '300 seconds' })(
  '#2385: Registry, Storefront API and Channel Publication',
  (suite) => {
    suite.effect(
      'lists a reserved Product URL whose translation the Storefront API returns',
      () =>
        scenario(({ inventory, issue, productId, shop, translate }) =>
          Effect.gen(function* translation() {
            const reserved = yield* inventory;
            expect(Predicate.isTagged(reserved, 'COMPLETE')).toBe(true);
            expect(reserved).toMatchObject({
              addresses: languages.map(({ language }) => ({
                disposition: 'CANONICAL',
                host,
                language,
                path: pathOf(language),
                target: { productRef: { resourceId: productId } },
              })),
            });
            const bearer = yield* shop.accessToken(shop.storefront);
            const detail = yield* productRequests(shop, bearer).detail(productId, 'locale=de-DE');
            expect(detail.status, detail.text).toBe(200);
            expect(Schema.decodeUnknownSync(ProductDetailSchema)(detail.text)).toMatchObject({
              notices: [{ code: 'PRODUCT_TRANSLATION_MISSING' }],
              productId,
            });
            expect(yield* page(shop, bearer, pathOf('cs'))).toMatchObject({ canonicalUrl: urlOf('cs') });
            expect(Predicate.isTagged(yield* page(shop, bearer, pathOf('de')), 'UNKNOWN')).toBe(true);
            // Today's list, not an accepted one: the German URL is the open defect the next case expects to fail on. This
            // case proves that the setup, the build and the parts of that case succeed and only its list is wrong.
            expect(yield* issue).toEqual([urlOf('cs'), urlOf('de')]);
            yield* translate('de-DE');
            expect(yield* inventory).toEqual(reserved);
            expect(yield* page(shop, bearer, pathOf('de'))).toMatchObject({ canonicalUrl: urlOf('de') });
            expect(yield* issue).toEqual([urlOf('cs'), urlOf('de')]);
          }),
        ),
      600_000,
    );

    // Open defect, expected to fail: no Catalog Read that admits Channel Publication states whether a whole Product has a
    // name in one locale (docs/architecture/CHANNEL_PUBLICATION_GAPS.md). The case above pins the list issued from the
    // same setup. Once the defect is fixed both report it: make this case an ordinary one and drop German above.
    suite.effect.fails(
      'omits a reserved Product URL until the Storefront API can return the translation',
      () => scenario(({ issue }) => issue.pipe(Effect.map((listed) => expect(listed).toEqual([urlOf('cs')])))),
      600_000,
    );

    suite.effect(
      'open defect: lists a disclosed Category whose reserved address the Storefront API answers UNKNOWN',
      () =>
        scenario(({ issue, reserveCategory, shop, translate }) =>
          Effect.gen(function* category() {
            yield* translate('de-DE');
            yield* reserveCategory;
            const bearer = yield* shop.accessToken(shop.storefront);
            expect(yield* page(shop, bearer, pathOf('cs'))).toMatchObject({ canonicalUrl: urlOf('cs') });
            expect(Predicate.isTagged(yield* page(shop, bearer, categoryPath), 'UNKNOWN')).toBe(true);
            // Records what happens today, not an accepted outcome (docs/architecture/CHANNEL_PUBLICATION_GAPS.md).
            expect(yield* issue).toEqual([`https://${host}${categoryPath}`, urlOf('cs'), urlOf('de')]);
          }),
        ),
      600_000,
    );

    suite.effect(
      'does not switch a held bilingual build after the language Action disabled German',
      () =>
        scenario((fixture) =>
          Effect.gen(function* disableLanguage() {
            const release = yield* heldAcrossDisable(fixture);
            // The site is still public, so only the changed profile can keep the build from being switched.
            expect(Predicate.isTagged(yield* fixture.audience, 'Usable')).toBe(true);
            const { outcome } = yield* release;
            expect(['CANDIDATE_KEPT', 'NOT_STAGED']).toContain(outcome);
            expect(yield* issuedCount(fixture)).toBe(1);
          }),
        ),
      600_000,
    );

    suite.effect(
      'does not switch a held bilingual build after German is disabled while the site keeps its public grant',
      () =>
        scenario((fixture) =>
          Effect.gen(function* disableLanguageOnly() {
            const { audience, grantAgain, inventory, issue, profile } = fixture;
            const reserved = yield* inventory;
            const release = yield* heldAcrossDisable(fixture);
            yield* grantAgain;
            expect(yield* profile).toMatchObject({ ...germanDisabled, profileRevision: 4 });
            expect(yield* inventory).toEqual(reserved);
            expect(Predicate.isTagged(yield* audience, 'Usable')).toBe(true);
            const { outcome } = yield* release;
            expect(['CANDIDATE_KEPT', 'NOT_STAGED']).toContain(outcome);
            expect(yield* issuedCount(fixture)).toBe(1);
            // Control: a build that starts now is issued and leaves German out.
            expect(yield* issue).toEqual([urlOf('cs')]);
          }),
        ),
      600_000,
    );

    suite.effect(
      'keeps the public grant, and so the Czech sitemap, when the language Action disables only German',
      () =>
        scenario((fixture) =>
          Effect.gen(function* keepGrant() {
            const { audience, disable, grantAgain, issue, translate } = fixture;
            yield* translate('de-DE');
            expect(yield* issue).toEqual([urlOf('cs'), urlOf('de')]);
            const changed = yield* disable;
            expect(changed.status, changed.text).toBe(200);
            expect(yield* audience).toMatchObject({ value: { verifiedValue: 'PUBLIC' } });
            // Read the XML of the language Action's issue before a second revision can replace it.
            expect(yield* issue).toEqual([urlOf('cs')]);
            // Control: the grant alone, stated again, is enough to issue the Czech sitemap.
            yield* grantAgain;
            expect(Predicate.isTagged(yield* audience, 'Usable')).toBe(true);
            expect(yield* issue).toEqual([urlOf('cs')]);
          }),
        ),
      600_000,
    );
  },
);
