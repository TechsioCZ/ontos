import { randomUUID } from 'node:crypto';

import { ReadRuntime } from '@app/core-runtime';
import { readVerifiedGatewayWorkload } from '@app/core-runtime/auth/system-principal-context-provenance';
import { staffAuthenticationNamespaceRegistryLayer } from '@app/core-runtime/auth/staff-authentication-namespace';
import { defineOutboxWorkerEntry, extractOutboxWorkerSubscriptions } from '@app/core-runtime/outbox/worker';
import type { GatewayTrustedPrincipalContext } from '@app/shared-contracts';
import {
  ConfigProvider,
  DateTime,
  Deferred,
  Effect,
  Layer,
  Match,
  Option,
  Predicate,
  Ref,
  Schedule,
  Schema,
} from 'effect';
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpServerResponse } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';

import { issueGatewayContextAssertion } from '../../apps/shell-super-app/api/auth/gateway-issuer.ts';
import { PUBLICATION_INTEGRATION_ADDRESS_WORKLOAD } from '../../packages/core-runtime/src/access/workloads/storefront-client-enrollment.ts';
import { ultramodernApiMarker } from '../../verticals/channel-publication/shared/ultramodern-build.ts';
import { StorefrontContextPort } from '../../verticals/channel-publication/src/ports/storefront-context.ts';
import { CatalogCategoryConfirmationPort } from '../../verticals/channel-publication/src/operations/category-confirmation.ts';
import { CatalogPublicationSourceResponseSchema } from '../../packages/catalog-selection-contracts/src/apis/catalog-publication-source.ts';
import {
  StorefrontAddressesRequestSchema,
  StorefrontAddressesResponseSchema,
} from '../../packages/storefront-url-contracts/src/apis/storefront-addresses.ts';
import { executeStorefrontAddressesWithAuthorization } from '../../packages/storefront-url-contracts/src/api/storefront-addresses-client.ts';
import { storefrontAddressesRead } from '../../verticals/storefront-registry/src/api/storefront-addresses.read.ts';
import { registrySiteScopesPortWith } from '../../verticals/channel-publication/src/owners/storefront/storefront-context.ts';
import { SiteScopesPort } from '../../verticals/channel-publication/src/ports/site-scopes.ts';
import { RefreshSystemActions } from '../../verticals/channel-publication/src/refresh/system-actions.ts';
import { withReadScope } from '../../verticals/channel-publication/src/owners/read-memos.ts';
import {
  ActivationEpochSchema,
  ConfigurationVersionSchema,
  GenerationAttemptIdSchema,
  InvalidationSequenceSchema,
  LanguageTagSchema,
  PublicationTargetIdSchema,
  PublicationTenantIdSchema,
} from '../../verticals/channel-publication/src/domain/identifiers.ts';
import { executeCreateTargetWithAuthorization } from '../../verticals/channel-publication/src/api/create-target-action-client.ts';
import { channelPublicationWorkerLayer } from '../../verticals/channel-publication/src/worker-host/entry.ts';
import { outboxWorkers } from '../../verticals/channel-publication/src/workers/index.ts';
import { channelPublicationRegistration } from '../../verticals/channel-publication/vertical.registration.ts';
import { OfferSelectionSchema, RouteTargetSchema } from '../../verticals/channel-publication/src/domain/items.ts';
import { ChangeSignalsPort } from '../../verticals/channel-publication/src/ports/change-signals.ts';
import type { ChangeRead } from '../../verticals/channel-publication/src/ports/change-signals.ts';
import { ContentSelectionPort } from '../../verticals/channel-publication/src/ports/content-selection.ts';
import { SitemapContentReadPort } from '../../verticals/channel-publication/src/sitemap/content-read.ts';
import {
  ApplicationRefSchema,
  sellingScopeOf,
  validatePublicationContext,
} from '../../verticals/channel-publication/src/domain/context.ts';
import type { ApplicationRef } from '../../verticals/channel-publication/src/domain/context.ts';
import { minimumQuantityPortWith } from '../../verticals/channel-publication/src/owners/customer-context/minimum-quantity.ts';
import { DisclosurePort } from '../../verticals/channel-publication/src/ports/disclosure.ts';
import { MinimumQuantityPort } from '../../verticals/channel-publication/src/ports/minimum-quantity.ts';
import { publicPricePortWith } from '../../verticals/channel-publication/src/owners/pricing/public-price.ts';
import { PublicPricePort } from '../../verticals/channel-publication/src/ports/public-price.ts';
import {
  contentScopeOfCategory,
  RECORD_CATEGORIES,
} from '../../verticals/channel-publication/src/lifecycle/evidence.ts';
import { OutputBuilders } from '../../verticals/channel-publication/src/ports/output-builder.ts';
import type { BuildOutcome } from '../../verticals/channel-publication/src/ports/output-builder.ts';
import { RetentionEvaluatedBuildersLive } from '../../verticals/channel-publication/src/refresh/retention-evaluation.ts';
import { retentionRulesPortWith } from '../../verticals/channel-publication/src/owners/privacy/retention-rules.ts';
import { RetentionRulesPort } from '../../verticals/channel-publication/src/ports/retention-rules.ts';
import { AvailabilityPort } from '../../verticals/channel-publication/src/ports/availability.ts';
import { availabilityPortWith } from '../../verticals/channel-publication/src/owners/availability/availability.ts';
import {
  PUBLICATION_APP,
  AVAILABILITY_APP,
  PUBLICATION_API_PREFIX,
  STARTS_AT,
  REGISTRY_APP,
  MARKET_APP,
  CATALOG_APP,
  CONTENT_APP,
  ASSORTMENT_APP,
  CUSTOMER_APP,
  PRICING_APP,
  TAX_APP,
  PRIVACY_APP,
  STOREFRONT_APP_ID,
  INTEGRATION_API_KEY,
  platform,
  json,
  world,
  PERSONAL_CATEGORIES,
  approveTestRules,
  servePeers,
  Rows,
  forkDeliveries,
  stubDeploymentEnvironment,
  signedInOperator,
} from './support/channel-publication-deployment.spec.mts';
import type { World, Asked } from './support/channel-publication-deployment.spec.mts';

/*
 * #1722: the revision builder of Channel Publication asks the Storefront Registry, the Commerce Market Catalog, the
 * Catalog and Content, from a refresh the Tenant's integration admitted, to the answers its adapters read, and asks
 * Assortment and Customer Context what they state about one publication.
 *
 * REAL: the contracts derived from the owners' manifests, the production worker entry of Channel Publication (scheduler,
 * outbox delivery, owner admission, owner adapters) and its production Action API, the Shell's delegated issuance
 * (module credential, registered call, operation requirement, claim and originator evidence, signing), each receiver's
 * assertion verification, Content's own call to the Storefront Registry about the publication it is read for, Core's
 * access decisions over PostgreSQL and SpiceDB, the Shell's company selection of the integration's API key request, the
 * operator's write of the integration's binding and the owners' Reads. LABELLED TEST SETUP: the Principals and the system
 * Principals' bindings, the owners' data (one taxed Product, its Price and the seller's standard rate written by their
 * owners' persistence), the publication target, the Catalog's Unit facts of one offer, and one category
 * question and the Content, disclosure and smallest-quantity questions put to their ports inside the delivery, because
 * this build stops before it would read them. Content and Assortment hold nothing for this Tenant, so their answers are
 * the empty or unprovable ones, and Customer Context permits no quantity. The Registry's address Read answers only while
 * the delivery asks for site scopes (#2388), so nothing else here has an address owner. NOT RUN: the Shell's and the owners' HTTP
 * servers (one loopback peer runs the real issuance and Reads), and Better Auth's API key check.
 */

type Answers = Ref.Ref<readonly (readonly [string, string])[]>;

/** Records which outcome a port answered a question with. */
const recordedIn =
  (answers: Answers) =>
  <A extends { readonly _tag: string }, E, R>(method: string, answer: Effect.Effect<A, E, R>) =>
    answer.pipe(Effect.tap(({ _tag }) => Ref.update(answers, (all) => [...all, [method, _tag] as const])));

interface ContentQuestions {
  readonly answers: Answers;
  readonly pageRoute: (typeof RouteTargetSchema.members)[3]['Type'];
  readonly tenantId: ChangeRead['tenantId'];
}

type PublishedSet = (typeof ContentSelectionPort)['Service']['publishedContent'];

/** The pages of the published set, followed until the port offers no further one. */
const everyPage = (
  ask: (cursor?: Parameters<PublishedSet>[2]) => ReturnType<PublishedSet>,
  cursor?: Parameters<PublishedSet>[2],
): Effect.Effect<void> =>
  ask(cursor).pipe(
    Effect.flatMap((page) =>
      Match.value(page).pipe(
        Match.tag('MorePages', ({ next }) => everyPage(ask, next)),
        Match.orElse(() => Effect.void),
      ),
    ),
  );

/** Every Content port of Channel Publication, asked about one publication. */
const contentQuestions = ({ answers, pageRoute, tenantId }: ContentQuestions) =>
  Effect.gen(function* contentPorts() {
    const selection = yield* ContentSelectionPort;
    const signals = yield* ChangeSignalsPort;
    const pages = yield* SitemapContentReadPort;
    const answered = recordedIn(answers);
    return Effect.fnUntraced(function* askContent(
      application: Parameters<typeof selection.publishedContent>[0],
      channel: Parameters<typeof selection.publishedContent>[1],
    ) {
      // every exact scope of the set, one page after another
      yield* everyPage((cursor) =>
        answered('publishedContent', selection.publishedContent(application, channel, cursor)),
      );
      for (const scope of ['TENANT', 'STOREFRONT'] as const) {
        yield* answered(
          `changesSince ${scope}`,
          signals.changesSince({ application, channel, owner: 'CONTENT', scope, tenantId }),
        );
      }
      yield* answered(
        'publishedRead',
        pages.publishedRead(application, channel, pageRoute, LanguageTagSchema.make('cs')),
      );
    });
  });

interface PublicationQuestions {
  readonly answers: Answers;
  readonly applicationId: string;
  readonly marketId: string;
  readonly offered: { readonly productId: string; readonly unitId: string; readonly variantId: string };
  readonly prices: Ref.Ref<readonly unknown[]>;
  readonly sellerId: string;
  readonly tenantId: ChangeRead['tenantId'];
}

/**
 * The disclosure, minimum-quantity and public-price ports, asked about one publication. The Catalog's Unit facts are
 * LABELLED TEST SETUP; Customer Context, Pricing, Tax and the Catalog's tax category are asked through the Shell.
 */
const publicationQuestions = ({
  answers,
  applicationId,
  marketId,
  offered,
  prices,
  sellerId,
  tenantId,
}: PublicationQuestions) =>
  Effect.gen(function* publicationPorts() {
    const disclosure = yield* DisclosurePort;
    const signals = yield* ChangeSignalsPort;
    const answered = recordedIn(answers);
    const application = { storefrontAppId: STOREFRONT_APP_ID, storefrontApplicationId: applicationId };
    const [sitemap, feed] = yield* Effect.all(
      [
        validatePublicationContext({
          _tag: 'SitemapContext',
          application,
          audience: 'PUBLIC',
          channel: 'B2C',
          siteArea: { host: 'obchod.cz', pathPrefix: '/' },
        }),
        validatePublicationContext({
          _tag: 'FeedContext',
          application,
          audience: 'PUBLIC',
          channel: 'B2C',
          commercial: { currency: 'CZK', marketId, sellingLegalEntityId: sellerId },
          language: 'cs',
          output: 'GOOGLE_MERCHANT',
        }),
      ],
      { concurrency: 1 },
    ).pipe(Effect.orDie);
    const selection = yield* Schema.decodeUnknownEffect(OfferSelectionSchema)({
      productId: randomUUID(),
      quantity: { amount: '1', unit: 'ks' },
      variantId: randomUUID(),
    }).pipe(Effect.orDie);
    const productRoute = yield* Schema.decodeUnknownEffect(RouteTargetSchema.members[1])({
      _tag: 'ProductRoute',
      productId: selection.productId,
    }).pipe(Effect.orDie);
    const unitFacts = yield* Schema.decodeUnknownEffect(CatalogPublicationSourceResponseSchema)({
      basis: { discoveryEpoch: '1', discoveryIncarnation: randomUUID(), publicationEpoch: '1', tenantId },
      kind: 'quantified',
      observedAt: DateTime.formatIso(yield* DateTime.now).replace('Z', '000Z'),
      quantityBasis: { divisible: false, step: '1', unitId: randomUUID(), unitRuleRevision: 1 },
      selection,
    }).pipe(Effect.orDie);
    const minimum = yield* MinimumQuantityPort.pipe(
      Effect.provide(minimumQuantityPortWith(() => Effect.succeed(unitFacts))),
    );
    const offeredSelection = yield* Schema.decodeUnknownEffect(OfferSelectionSchema)({
      productId: offered.productId,
      quantity: { amount: '3', unit: 'ks' },
      variantId: offered.variantId,
    }).pipe(Effect.orDie);
    const offeredFacts = yield* Schema.decodeUnknownEffect(CatalogPublicationSourceResponseSchema)({
      ...(yield* Schema.encodeEffect(CatalogPublicationSourceResponseSchema)(unitFacts).pipe(Effect.orDie)),
      quantityBasis: { divisible: false, step: '1', unitId: offered.unitId, unitRuleRevision: 1 },
      selection: offeredSelection,
    }).pipe(Effect.orDie);
    const price = yield* PublicPricePort.pipe(Effect.provide(publicPricePortWith(() => Effect.succeed(offeredFacts))));
    const retention = yield* RetentionRulesPort.pipe(Effect.provide(retentionRulesPortWith()));
    if (!Predicate.isTagged(sitemap, 'SitemapContext') || !Predicate.isTagged(feed, 'FeedContext')) {
      return yield* Effect.die('The declared contexts decode to their own kinds');
    }
    return Effect.gen(function* askPublicationOwners() {
      yield* answered('discloseRoute', disclosure.discloseRoute(sitemap, LanguageTagSchema.make('cs'), productRoute));
      yield* answered('discloseSelection', disclosure.discloseSelection(feed, selection));
      yield* answered(
        'changesSince ASSORTMENT',
        signals.changesSince({
          application: feed.application,
          channel: 'B2C',
          owner: 'ASSORTMENT',
          scope: 'TENANT',
          tenantId,
        }),
      );
      yield* answered('minimumQuantity', minimum.minimumQuantity({ scope: sellingScopeOf(feed), selection }));
      const priced = yield* price.publicPrice({ scope: sellingScopeOf(feed), selection: offeredSelection });
      yield* answered('publicPrice', Effect.succeed(priced));
      yield* Ref.set(prices, [priced]);
      yield* answered('retentionRules', retention.statuses(sellerId, RECORD_CATEGORIES.map(contentScopeOfCategory)));
    });
  });

/** A sitemap some builder would have produced; only what the retention evaluation makes of it is tested here. */
const BUILT_SITEMAP: Extract<BuildOutcome, { readonly _tag: 'Built' }> = {
  _tag: 'Built',
  artifacts: [
    {
      bytes: new Uint8Array(),
      contentType: 'application/xml; charset=utf-8',
      kind: 'SITEMAP_INDEX',
      name: 'sitemap.xml',
      sha256: '0'.repeat(64),
    },
  ],
  completeness: { _tag: 'SetNotEstablished' },
  evidence: [],
  itemCount: 0,
  listedAddresses: [],
};

/**
 * The production retention evaluation of a sitemap over Privacy's port, as the delivery in flight runs it: the
 * Controller comes from the deployment's variable and Privacy is asked through the Shell.
 */
const sitemapRetention = Effect.fn('E2E.sitemapRetention')(function* sitemapRetention(w: World) {
  const context = yield* validatePublicationContext({
    _tag: 'SitemapContext',
    application: { storefrontAppId: STOREFRONT_APP_ID, storefrontApplicationId: w.applicationId },
    audience: 'PUBLIC',
    channel: 'B2C',
    siteArea: { host: 'obchod.cz', pathPrefix: '/' },
  }).pipe(Effect.orDie);
  const stubbed = Layer.merge(
    Layer.succeed(OutputBuilders, { build: () => Effect.succeed(BUILT_SITEMAP) }),
    retentionRulesPortWith(),
  );
  // local: the worker already built this layer over the production builders, which would otherwise be reused
  const builders = yield* OutputBuilders.pipe(
    Effect.provide(RetentionEvaluatedBuildersLive.pipe(Layer.provide(stubbed)), { local: true }),
  );
  const id = randomUUID();
  return yield* builders.build({
    activationEpoch: ActivationEpochSchema.make(1),
    attemptId: GenerationAttemptIdSchema.make(id),
    configurationVersion: ConfigurationVersionSchema.make(1),
    context,
    invalidationSequenceSeen: InvalidationSequenceSchema.make(0),
    targetId: PublicationTargetIdSchema.make(id),
    tenantId: PublicationTenantIdSchema.make(w.tenantId),
  });
});

/** Runs the sitemap evaluation inside the delivery in flight once the test asks for it, and keeps what it built. */
const sitemapRetentionWhenAsked = Effect.fnUntraced(function* sitemapRetentionWhenAsked(
  w: World,
  asking: Ref.Ref<boolean>,
  builds: Ref.Ref<readonly BuildOutcome[]>,
) {
  if (yield* Ref.get(asking)) {
    const built = yield* sitemapRetention(w);
    yield* Ref.update(builds, (all) => [...all, built]);
  }
});

/** The availability port, asked about the stocked Variant once the seller sells it to anyone. */
const availabilityQuestions = (w: World, answers: Ref.Ref<readonly string[]>) =>
  Effect.gen(function* availabilityPorts() {
    const availability = yield* AvailabilityPort.pipe(Effect.provide(availabilityPortWith()));
    const feed = yield* validatePublicationContext({
      _tag: 'FeedContext',
      application: { storefrontAppId: STOREFRONT_APP_ID, storefrontApplicationId: w.applicationId },
      audience: 'PUBLIC',
      channel: 'B2C',
      commercial: { currency: 'CZK', marketId: w.marketId, sellingLegalEntityId: w.sellerId },
      language: 'cs',
      output: 'GOOGLE_MERCHANT',
    }).pipe(Effect.orDie);
    if (!Predicate.isTagged(feed, 'FeedContext')) {
      return yield* Effect.die('The declared context decodes to its own kind');
    }
    const ask = Effect.fnUntraced(function* askAvailability(amount: string) {
      const selection = yield* Schema.decodeUnknownEffect(OfferSelectionSchema)({
        productId: w.stocked.productId,
        quantity: { amount, unit: w.stocked.unit },
        variantId: w.stocked.variantId,
      }).pipe(Effect.orDie);
      const answer = yield* availability.availability({ scope: sellingScopeOf(feed), selection });
      const stated = Predicate.isTagged(answer, 'Usable')
        ? `${answer.value.fact.state} ${answer.evidence.reference}`
        : answer._tag;
      yield* Ref.update(answers, (all) => [...all, `${amount}: ${stated}`]);
    });
    return w.sellToAnyone.pipe(Effect.andThen(ask('3')), Effect.andThen(ask('4')));
  });

/** The person's right to read the Registry's addresses, which stands in for neither half of the machine's access. */
const ADDRESS_READ = 'commerce.storefront-registry.storefront-addresses.read';

/** What the Registry answered one address question: who asked it, for which workload, and its answer or its refusal. */
interface AddressAnswer {
  readonly answer: string;
  readonly caller: string | undefined;
  readonly principalId: string;
}

const DELEGATION_FORBIDDEN = 'delegation forbidden';
type AddressEvent = 'arrived' | typeof DELEGATION_FORBIDDEN | AddressAnswer;
type AddressState = readonly [string, string, readonly AddressEvent[]];

/** The refusal of an address question as the Registry's API states it. */
const addressForbidden = (reason: string) =>
  HttpServerResponse.json(
    {
      _tag: 'StorefrontAddressesForbiddenProblem',
      detail: reason,
      status: 403,
      title: 'Forbidden',
      type: 'about:blank',
    },
    { contentType: 'application/problem+json', status: 403 },
  );

const recordAnswer = (
  answers: Ref.Ref<readonly AddressEvent[]>,
  principal: GatewayTrustedPrincipalContext,
  answer: string,
) =>
  Ref.update(answers, (all) => [
    ...all,
    { answer, caller: readVerifiedGatewayWorkload(principal)?.sourceAppId, principalId: principal.principalId },
  ]);

/** The Registry's production address Read behind the loopback peer, which has no such route while `open` is off. */
const addressRoute =
  (
    w: World,
    open: Ref.Ref<boolean>,
    answers: Ref.Ref<readonly AddressEvent[]>,
  ): NonNullable<Parameters<typeof servePeers>[2]> =>
  ({ authorization, incoming, pathname }) =>
    Effect.gen(function* answerAddresses() {
      if (pathname !== `/${REGISTRY_APP}-api/reads/storefront-addresses` || !(yield* Ref.get(open))) {
        return Option.none();
      }
      yield* Ref.update(answers, (all) => [...all, 'arrived'] as const);
      const principal = yield* w.received(REGISTRY_APP, authorization);
      const input = yield* incoming.json;
      return yield* ReadRuntime.pipe(
        Effect.flatMap((reads) =>
          reads.runRead({
            input,
            principal,
            registration: storefrontAddressesRead,
            transport: { correlationId: randomUUID(), targetModuleKey: 'commerce.storefront-registry' },
          }),
        ),
        Effect.provide(w.registryReads),
        Effect.provide(staffAuthenticationNamespaceRegistryLayer([REGISTRY_APP])),
        Effect.tap(({ _tag }) => recordAnswer(answers, principal, _tag)),
        Effect.flatMap(Schema.encodeEffect(StorefrontAddressesResponseSchema)),
        Effect.flatMap((body) => HttpServerResponse.json(body)),
        Effect.catchTag('ReadPermissionDenied', ({ _tag, reason }) =>
          Effect.andThen(recordAnswer(answers, principal, _tag), addressForbidden(reason)),
        ),
        Effect.map(Option.some),
      );
    });

/** What the two routines below answer about the reader's grant or the registered application. */
const RegistryWritten = Schema.Struct({
  payload: Schema.Struct({
    changed: Schema.optionalKey(Schema.Boolean),
    storefrontApplicationId: Schema.optionalKey(ApplicationRefSchema.fields.storefrontApplicationId),
  }),
});

/** One write of the Registry's own routines, as its Action persistence makes it. */
const registryWrite = (
  w: World,
  routine: 'manage_storefront_reader' | 'register_storefront_application',
  payload: Readonly<Record<string, Schema.Json>>,
) =>
  w.runtime
    .withTransaction(
      Effect.gen(function* writeRegistry() {
        yield* w.runtime.unsafe("select set_config('ontos.tenant_id', $1, true)", [w.tenantId]);
        const [row] = yield* w.runtime.unsafe(
          `select payload from storefront_registry.${routine}($1::uuid, $2::jsonb)`,
          [
            w.tenantId,
            json({ actionInvocationId: randomUUID(), principalId: w.integration, recordedAt: STARTS_AT, ...payload }),
          ],
        );
        return (yield* Schema.decodeUnknownEffect(RegistryWritten)(row)).payload;
      }),
    )
    .pipe(Effect.orDie);

const applicationOf = (storefrontAppId: string, storefrontApplicationId: string) =>
  Schema.decodeUnknownEffect(ApplicationRefSchema)({ storefrontAppId, storefrontApplicationId }).pipe(Effect.orDie);

/** Ends or renews the one binding of a machine Principal with which it reads addresses; its others stay as they are. */
const endAddressBinding = (w: World, principalId: string) =>
  w.admin`update core.access_workload_bindings set status = 'revoked', revoked_at = now()
    where tenant_id = ${w.tenantId}::uuid and principal_id = ${principalId}::uuid and status = 'active'
      and workload_key = ${PUBLICATION_INTEGRATION_ADDRESS_WORKLOAD} returning workload_key`.pipe(
    Effect.tap((ended) => Effect.sync(() => expect(ended).toHaveLength(1))),
    Effect.orDie,
  );
const renewAddressBinding = (w: World, principalId: string) =>
  w.admin`insert into core.access_workload_bindings (binding_id, tenant_id, principal_id, workload_key, incarnation, status)
    values (${randomUUID()}::uuid, ${w.tenantId}::uuid, ${principalId}::uuid,
      ${PUBLICATION_INTEGRATION_ADDRESS_WORKLOAD}, ${randomUUID()}::uuid, 'active')`.pipe(Effect.orDie);

/**
 * #2388: the machine reads the Registry's addresses only with both its address-reader binding and the live PUBLICATION
 * grant of that application. The site scopes port is asked from the claimed delivery in every state of the two, and
 * each entry is what the port made of it and what the Registry answered. Everything is left as it was found.
 */
const addressAccess = Effect.fn('E2E.addressAccess')(function* addressAccess(
  w: World,
  open: Ref.Ref<boolean>,
  answers: Ref.Ref<readonly AddressEvent[]>,
  states: Ref.Ref<readonly AddressState[]>,
) {
  const port = yield* SiteScopesPort.pipe(Effect.provide(registrySiteScopesPortWith()));
  const application = yield* applicationOf(STOREFRONT_APP_ID, w.applicationId);
  const registered = yield* registryWrite(w, 'register_storefront_application', {
    allowedChannels: [w.channel],
    allowedOrigins: [],
    effectiveInterval: { effectiveFrom: STARTS_AT },
    lifecycle: 'ACTIVE',
    publicPublicationChannels: [w.channel],
    reason: 'Approve another storefront application.',
    storefrontAppId: 'other-shop-cz',
  });
  const another = yield* applicationOf('other-shop-cz', registered.storefrontApplicationId ?? '');
  const grant = (operation: 'GRANT' | 'REVOKE', expectedRevision: number) =>
    registryWrite(w, 'manage_storefront_reader', {
      application: { ...application, tenantId: w.tenantId },
      expectedRevision,
      operation,
      purpose: 'PUBLICATION',
      readerPrincipalId: w.builder,
      reason: 'The publication reader of this application.',
    }).pipe(Effect.tap((answer) => Effect.sync(() => expect(answer).toMatchObject({ changed: true }))));
  const ask = Effect.fnUntraced(function* askSiteScopes(state: string, asked: ApplicationRef = application) {
    yield* Ref.set(answers, []);
    const { _tag } = yield* withReadScope(port.siteScopes(asked, 'B2C'));
    const answered = yield* Ref.get(answers);
    yield* Ref.update(states, (all) => [...all, [state, _tag, answered] as const]);
  });

  yield* Ref.set(open, true);
  yield* ask('binding, no grant');
  yield* grant('GRANT', 0);
  yield* ask('binding and grant');
  yield* ask('another application', another);
  yield* endAddressBinding(w, w.builder);
  yield* ask('grant, builder binding ended');
  yield* renewAddressBinding(w, w.builder);
  yield* ask('builder binding renewed');
  yield* endAddressBinding(w, w.integration);
  yield* ask('grant, integration binding ended');
  yield* renewAddressBinding(w, w.integration);
  yield* ask('bindings renewed');
  yield* grant('REVOKE', 1);
  yield* ask('grant revoked');
  yield* Ref.set(open, false);
});

/** A person of the Tenant who holds the address Read reads the same application under their own right. */
const personReadsAddresses = Effect.fn('E2E.personReadsAddresses')(function* personReadsAddresses(
  w: World,
  origin: string,
  open: Ref.Ref<boolean>,
  principal: GatewayTrustedPrincipalContext,
) {
  const issued = yield* issueGatewayContextAssertion({
    audience: REGISTRY_APP,
    compositionRevision: w.revision,
    principal,
  }).pipe(Effect.provide(w.signer));
  const request = yield* Schema.decodeUnknownEffect(StorefrontAddressesRequestSchema)({
    application: {
      storefrontAppId: STOREFRONT_APP_ID,
      storefrontApplicationId: w.applicationId,
      tenantId: w.tenantId,
    },
    query: { _tag: 'PROFILE' },
  });
  yield* Ref.set(open, true);
  const answer = yield* executeStorefrontAddressesWithAuthorization(request, `Bearer ${issued.token}`, randomUUID(), {
    baseUrl: `${origin}/${REGISTRY_APP}-api`,
  }).pipe(Effect.provide(FetchHttpClient.layer));
  yield* Ref.set(open, false);
  return Predicate.isTagged(answer, 'PROFILE');
});

/** What declaring a feed needs of the person: the create Action and the two owners' own Reads. */
const DECLARING_CAPABILITIES = [
  'commerce.channel-publication.target.create',
  'commerce.market-catalog.market.resolve',
  'commerce.storefront-registry.storefront-application.read-current',
] as const;

/**
 * The operator who declares a feed, asked of the same deployment: a process reads its configuration once, so a second
 * test with a deployment of its own would not be heard.
 */
const operatorDeclaresFeed = Effect.fn('E2E.operatorDeclaresFeed')(function* operatorDeclaresFeed(
  w: World,
  origin: string,
  asked: Ref.Ref<readonly Asked[]>,
) {
  yield* Ref.set(asked, []);
  const context = yield* validatePublicationContext({
    _tag: 'FeedContext',
    application: { storefrontAppId: STOREFRONT_APP_ID, storefrontApplicationId: w.applicationId },
    audience: 'PUBLIC',
    channel: 'B2C',
    commercial: { currency: 'CZK', marketId: w.marketId, sellingLegalEntityId: w.sellerId },
    language: 'cs',
    output: 'HEUREKA',
  });
  /** The person declares the feed through the production Action API, as their own assertion. */
  const declareAs = Effect.fn('E2E.declare')(function* declareAs(principal: GatewayTrustedPrincipalContext) {
    const issued = yield* issueGatewayContextAssertion({
      audience: PUBLICATION_APP,
      compositionRevision: w.revision,
      principal,
    }).pipe(Effect.provide(w.signer));
    return yield* executeCreateTargetWithAuthorization({ context }, `Bearer ${issued.token}`, randomUUID(), {
      baseUrl: `${origin}${PUBLICATION_API_PREFIX}`,
      compositionRevision: w.revision,
      idempotencyKey: `e2e.operator:${principal.principalId}`,
    }).pipe(Effect.exit, Effect.provide(FetchHttpClient.layer));
  });

  // a person who may declare a feed but may not resolve Markets gets no answer from the Market: the module's own
  // right does not stand in for the person's. Every member of a Tenant holds the Registry's basic Read.
  const stranger = yield* signedInOperator(w, ['commerce.channel-publication.target.create']);
  yield* declareAs(stranger);
  expect((yield* Ref.get(asked)).filter(({ owner }) => owner === MARKET_APP)).toEqual([]);

  const operator = yield* signedInOperator(w, DECLARING_CAPABILITIES);
  const outcome = yield* declareAs(operator);
  // no address owner is configured here, so the feed's language stays unconfirmed and nothing is created
  expect(String(outcome)).toContain('context_verification_unavailable');

  // every owner was asked as the person, never as a workload, and each answered under that person's permission
  const owners = yield* Ref.get(asked);
  const asTheOperator = owners.filter(({ principalId }) => principalId === operator.principalId);
  const answers = asTheOperator.map(({ answer, owner }) => {
    if ('outcome' in answer) {
      return `${owner}:${answer.outcome}`;
    }
    const decision = 'kind' in answer ? answer.kind : answer.items[0]?.outcome;
    return `${owner}:${decision}`;
  });
  expect(answers).toContain(`${REGISTRY_APP}:CURRENT`);
  expect(answers).toContain(`${MARKET_APP}:MARKET_RESOLVED`);
  expect(owners.filter(({ caller }) => caller !== undefined)).toEqual([]);
});

describe('The owner admission of Channel Publication (#1722)', () => {
  it.live(
    'builds what the integration admitted, and asks the Storefront Registry, Market Catalog, Catalog and Content as that builder',
    () =>
      Effect.gen(function* ownerAdmission() {
        const w = yield* world;
        const { admin, target, tenantId } = w;
        const asked = yield* Ref.make<readonly Asked[]>([]);
        const confirmations = yield* Ref.make<readonly (readonly [string, string])[]>([]);
        const contentAnswers = yield* Ref.make<readonly (readonly [string, string])[]>([]);
        const pageRoute = yield* Schema.decodeUnknownEffect(RouteTargetSchema.members[3])({
          _tag: 'ContentRoute',
          contentId: randomUUID(),
          pageUse: 'about-us',
          scope: { _tag: 'TenantContentScope' },
        });
        const changesTenant = yield* Schema.decodeUnknownEffect(PublicationTenantIdSchema)(tenantId);
        const publicationAnswers = yield* Ref.make<readonly (readonly [string, string])[]>([]);
        const availabilityAnswers = yield* Ref.make<readonly string[]>([]);
        const publicationPrices = yield* Ref.make<readonly unknown[]>([]);
        const sitemapAsked = yield* Ref.make(false);
        const sitemapBuilds = yield* Ref.make<readonly BuildOutcome[]>([]);

        // the environment of the deployment, as its processes read it
        const addressesOpen = yield* Ref.make(false);
        const addressAnswers = yield* Ref.make<readonly AddressEvent[]>([]);
        const addressStates = yield* Ref.make<readonly AddressState[]>([]);
        const origin = yield* servePeers(
          w,
          asked,
          addressRoute(w, addressesOpen, addressAnswers),
          ({ audience, subject }) =>
            audience === REGISTRY_APP &&
            Predicate.isTagged(subject, 'RegisteredWorkload') &&
            subject.declarationKey === ADDRESS_READ
              ? Ref.update(addressAnswers, (all) => [...all, DELEGATION_FORBIDDEN] as const)
              : Effect.void,
        );
        yield* stubDeploymentEnvironment(w, origin);
        const environment = ConfigProvider.fromEnv();
        // before the machine holds a grant, a person of its Tenant already reads the same addresses by their own Role
        const addressPerson = yield* signedInOperator(w, [ADDRESS_READ]);
        expect(yield* personReadsAddresses(w, origin, addressesOpen, addressPerson)).toBe(true);

        // the production worker layer; the storefront port is observed and the Catalog port asked beside it
        const systemActions = yield* Deferred.make<(typeof RefreshSystemActions)['Service']>();
        const observed = recordedIn(confirmations);
        const registryAsks = Ref.get(asked).pipe(
          Effect.map(
            (owners) =>
              owners.filter(({ caller, owner }) => owner === REGISTRY_APP && caller === PUBLICATION_APP).length,
          ),
        );
        const revocation = yield* Ref.make<{ readonly asked: number; readonly outcome: string }[]>([]);
        const observedWithoutBinding = <A extends { readonly _tag: string }, E, R>(
          method: string,
          answer: Effect.Effect<A, E, R>,
        ) =>
          Effect.gen(function* withoutBinding() {
            const before = yield* registryAsks;
            yield* w.enrolIntegration({ action: 'revoke' });
            // A new confirmation must acquire admission again rather than reuse this build's Registry fact.
            const { _tag } = yield* withReadScope(answer).pipe(
              Effect.ensuring(w.enrolIntegration({ action: 'register', rebindRevoked: true })),
            );
            const reached = (yield* registryAsks) - before;
            yield* Ref.update(revocation, (all) => [...all, { asked: reached, outcome: `${method}:${_tag}` }]);
          });
        const sitemapProbe = sitemapRetentionWhenAsked(w, sitemapAsked, sitemapBuilds);
        const observingLayer = Layer.merge(
          Layer.effect(
            StorefrontContextPort,
            Effect.map(
              Effect.all([
                StorefrontContextPort,
                CatalogCategoryConfirmationPort,
                contentQuestions({ answers: contentAnswers, pageRoute, tenantId: changesTenant }),
                availabilityQuestions(w, availabilityAnswers),
                publicationQuestions({
                  answers: publicationAnswers,
                  applicationId: w.applicationId,
                  marketId: w.marketId,
                  offered: w.offered,
                  prices: publicationPrices,
                  sellerId: w.sellerId,
                  tenantId: changesTenant,
                }),
              ]),
              ([port, categories, askContent, askAvailability, askPublication]) => ({
                confirmApplication: (application) =>
                  observed('confirmApplication', port.confirmApplication(application)).pipe(Effect.tap(sitemapProbe)),
                confirmAudience: (application, channel) =>
                  observed('confirmAudience', port.confirmAudience(application, channel)),
                confirmChannel: (application, channel) =>
                  observed('confirmChannel', port.confirmChannel(application, channel)),
                confirmCommercialScope: (application, channel, commercial) =>
                  observed('confirmCategory', categories.confirmCategory(randomUUID())).pipe(
                    Effect.andThen(askContent(application, channel)),
                    Effect.andThen(
                      observed('confirmCommercialScope', port.confirmCommercialScope(application, channel, commercial)),
                    ),
                    Effect.tap(() => askPublication),
                    Effect.tap(() => askAvailability),
                    Effect.tap(addressAccess(w, addressesOpen, addressAnswers, addressStates)),
                    // the same delivery, still claimed, once the integration has lost the binding it admitted the work with
                    Effect.tap(observedWithoutBinding('confirmChannel', port.confirmChannel(application, channel))),
                  ),
              }),
            ),
          ),
          Layer.effectDiscard(
            RefreshSystemActions.pipe(Effect.flatMap((actions) => Deferred.succeed(systemActions, actions))),
          ),
        ).pipe(Layer.provideMerge(channelPublicationWorkerLayer), Layer.provide(ConfigProvider.layer(environment)));
        const entry = defineOutboxWorkerEntry({
          claimOwnerPrefix: 'e2e.channel-publication',
          expectedDeployment: ultramodernApiMarker,
          layer: observingLayer,
          ownerRegistration: channelPublicationRegistration,
          registrations: outboxWorkers,
          subscriptions: extractOutboxWorkerSubscriptions(outboxWorkers),
        });
        yield* forkDeliveries(
          w,
          entry
            .runLoop({ config: { claimOwner: 'e2e.channel-publication', maxDeliveries: 1, pollIntervalMs: 100 } })
            .pipe(Effect.provideService(ConfigProvider.ConfigProvider, environment)),
        );

        const rows = (statement: string) =>
          admin.unsafe(statement, [tenantId]).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Rows)), Effect.orDie);
        const until = (statement: string, count: number) =>
          rows(statement).pipe(
            Effect.filterOrFail((found) => found.length >= count),
            Effect.retry(Schedule.spaced('500 millis')),
            Effect.timeout('90 seconds'),
          );

        // a request the module's own system Principal announced is not built: its worker has the integration admit it at
        // once, without waiting for the scheduler's tick, and only that delivery is delegated to the owners
        const actions = yield* Deferred.await(systemActions).pipe(Effect.timeout('60 seconds'));
        yield* actions.admitScheduledRefresh(
          { idempotencyKey: `e2e.system:${target.targetId}`, tenantId },
          { targetId: yield* Schema.decodeUnknownEffect(PublicationTargetIdSchema)(target.targetId) },
        );
        const attempts = yield* until(
          `select state, failure_reason, failure_detail from channel_publication.generation_attempt
            where tenant_id = $1 and finished_at is not null`,
          1,
        );
        expect(
          yield* rows(`select principal_id::text, legal_entity_id::text, status from core.action_invocations
            where tenant_id = $1 and action_key = 'commerce.channel-publication.admit-owner-refresh'
              and idempotency_key like 'channel-publication.requested:%'`),
        ).toEqual([{ legal_entity_id: w.sellerId, principal_id: w.integration, status: 'succeeded' }]);
        // Availability, asked by the builder, answers from its real owners: three pieces are there and a fourth is not
        expect(yield* Ref.get(availabilityAnswers)).toEqual([
          '3: AVAILABLE commerce.availability.api.publication-availability:AVAILABLE:STOCK_COVERS_QUANTITY',
          '4: UNAVAILABLE commerce.availability.api.publication-availability:UNAVAILABLE:STOCK_INSUFFICIENT',
        ]);
        // what Availability relayed in the builder's name is not what the builder asked itself
        const owners = (yield* Ref.get(asked)).filter(({ caller }) => caller !== AVAILABILITY_APP);
        const registry = owners.find(({ caller, owner }) => owner === REGISTRY_APP && caller === PUBLICATION_APP);
        const market = owners.find(({ owner }) => owner === MARKET_APP);
        expect(registry).toMatchObject({
          answer: { outcome: 'CURRENT', publicPublicationChannels: ['B2C'] },
          caller: PUBLICATION_APP,
          principalId: w.builder,
        });
        expect(registry?.legalEntityId).toBeUndefined();
        expect(market).toMatchObject({
          answer: { outcome: 'MARKET_RESOLVED' },
          caller: PUBLICATION_APP,
          legalEntityId: w.sellerId,
          principalId: w.builder,
        });
        // the Catalog is the Tenant's, so it is asked in no company
        const catalog = owners.find(
          ({ answer, owner }) => owner === CATALOG_APP && 'kind' in answer && answer.kind === 'not_found',
        );
        expect(catalog).toMatchObject({ caller: PUBLICATION_APP, principalId: w.builder });
        expect(catalog?.legalEntityId).toBeUndefined();
        // Content admits the builder for that publication, after asking the Storefront Registry about it as the builder
        expect(yield* Ref.get(contentAnswers)).toEqual([
          // one page per exact scope: Tenant, Channel, Storefront
          ['publishedContent', 'MorePages'],
          ['publishedContent', 'MorePages'],
          ['publishedContent', 'FinalPage'],
          ['changesSince TENANT', 'Usable'],
          ['changesSince STOREFRONT', 'Usable'],
          // Content holds no such page, which it does not tell apart from one it no longer confirms
          ['publishedRead', 'Unverifiable'],
        ]);
        // the integration also admitted a signal check, whose delivery takes in what Content and the Catalog changed
        yield* until(
          `select distinct owner from channel_publication.owner_position
            where tenant_id = $1 and owner in ('CONTENT', 'CATALOG')`,
          2,
        );
        expect(owners).toContainEqual(
          expect.objectContaining({ caller: CONTENT_APP, owner: REGISTRY_APP, principalId: w.builder }),
        );
        // Assortment and Customer Context admit the builder through the Shell: for the Tenant, and within the seller
        yield* Effect.logInfo('The publication owners answered').pipe(
          Effect.annotateLogs({ answers: json(yield* Ref.get(publicationAnswers)) }),
        );
        // this Tenant has written no rule, so Assortment can prove nothing about one and no quantity is permitted
        expect(yield* Ref.get(publicationAnswers)).toEqual([
          ['discloseRoute', 'Unverifiable'],
          ['discloseSelection', 'Unverifiable'],
          ['changesSince ASSORTMENT', 'Unverifiable'],
          ['minimumQuantity', 'Absent'],
          ['publicPrice', 'Usable'],
          ['retentionRules', 'Answered'],
        ]);
        // Privacy admits the builder under its own workload, within the seller, and no Controller has approved a rule
        expect(owners.filter(({ owner }) => owner === PRIVACY_APP)).toMatchObject([
          {
            answer: {
              outcome: 'ANSWERED',
              scopes: RECORD_CATEGORIES.map((category) => ({
                contentScopeRef: contentScopeOfCategory(category),
                status: 'NO_APPROVED_RULE',
              })),
            },
            caller: PUBLICATION_APP,
            legalEntityId: w.sellerId,
            principalId: w.builder,
          },
        ]);
        // Pricing's amount for three units before Tax is 30.02, and Tax adds the seller's standard rate to it
        expect(yield* Ref.get(publicationPrices)).toMatchObject([
          { value: { fact: { currency: 'CZK', grossAmount: '36.32', vatRatePercent: '21' } } },
        ]);
        expect(
          owners
            .filter(({ owner }) => owner === PRICING_APP || owner === TAX_APP)
            .map(({ answer, legalEntityId, owner, principalId }) => ({ answer, legalEntityId, owner, principalId })),
        ).toMatchObject([
          {
            answer: { items: [{ netAmount: '30.02', outcome: 'PRICED' }] },
            legalEntityId: w.sellerId,
            owner: PRICING_APP,
            principalId: w.builder,
          },
          {
            answer: { items: [{ outcome: 'GROSS' }] },
            legalEntityId: w.sellerId,
            owner: TAX_APP,
            principalId: w.builder,
          },
        ]);
        const disclosures = owners.filter(({ owner }) => owner === ASSORTMENT_APP);
        expect(disclosures.length).toBeGreaterThanOrEqual(3);
        for (const disclosure of disclosures) {
          expect(disclosure).toMatchObject({
            answer: { kind: 'indeterminate' },
            caller: PUBLICATION_APP,
            principalId: w.builder,
          });
          expect(disclosure.legalEntityId).toBeUndefined();
        }
        expect(owners.filter(({ owner }) => owner === CUSTOMER_APP)).toMatchObject([
          {
            answer: { outcome: 'NOT_PERMITTED', reason: 'NO_QUANTITY_POLICY' },
            caller: PUBLICATION_APP,
            legalEntityId: w.sellerId,
            principalId: w.builder,
          },
        ]);
        const outcomes = yield* Ref.get(confirmations);
        expect(outcomes).toContainEqual(['confirmCategory', 'Absent']);
        for (const method of ['confirmApplication', 'confirmAudience', 'confirmChannel', 'confirmCommercialScope']) {
          expect(outcomes).toContainEqual([method, 'Usable']);
        }
        expect(outcomes.filter(([method, outcome]) => method !== 'confirmCategory' && outcome !== 'Usable')).toEqual(
          [],
        );
        // a binding revoked during the work refuses the next call before the owner is reached
        expect(yield* Ref.get(revocation)).toContainEqual({ asked: 0, outcome: 'confirmChannel:Unverifiable' });
        // #2388: the Registry answers the builder only with both its bindings and the application's own grant. The
        // person's Role above stood in for neither, and a missing binding never reaches the Registry at all.
        const asBuilder = (answer: string): AddressAnswer => ({
          answer,
          caller: PUBLICATION_APP,
          principalId: w.builder,
        });
        const refusedByRegistry = ['arrived', asBuilder('ReadPermissionDenied')];
        const answeredByRegistry = ['arrived', asBuilder('PROFILE')];
        expect(yield* Ref.get(addressStates)).toEqual([
          ['binding, no grant', 'Unverifiable', refusedByRegistry],
          ['binding and grant', 'Usable', answeredByRegistry],
          ['another application', 'Unverifiable', refusedByRegistry],
          ['grant, builder binding ended', 'Unverifiable', [DELEGATION_FORBIDDEN]],
          ['builder binding renewed', 'Usable', answeredByRegistry],
          ['grant, integration binding ended', 'Unverifiable', [DELEGATION_FORBIDDEN]],
          ['bindings renewed', 'Usable', answeredByRegistry],
          ['grant revoked', 'Unverifiable', refusedByRegistry],
        ]);
        // the Publication Context still has a dimension no owner answers, so nothing was built inside it
        expect(attempts).toHaveLength(1);
        yield* Effect.logInfo('The build attempt').pipe(Effect.annotateLogs({ attempt: json(attempts[0]) }));
        expect(yield* rows(`select 1 from channel_publication.published_revision where tenant_id = $1`)).toEqual([]);

        // a sitemap names no company: its refresh is admitted in the stated record Controller, whose approved rules
        // Privacy then states to that delivery, so the sitemap is covered and can be built
        yield* approveTestRules(w);
        const sitemapTarget = yield* w.seedSitemap;
        yield* Ref.set(sitemapAsked, true);
        yield* actions.admitScheduledRefresh(
          { idempotencyKey: `e2e.system:${sitemapTarget.targetId}`, tenantId },
          { targetId: yield* Schema.decodeUnknownEffect(PublicationTargetIdSchema)(sitemapTarget.targetId) },
        );
        const [covered] = yield* Ref.get(sitemapBuilds).pipe(
          Effect.map((builds) => builds.filter(Predicate.isTagged('Built'))),
          Effect.filterOrFail((found) => found.length > 0),
          Effect.retry(Schedule.spaced('500 millis')),
          Effect.timeout('60 seconds'),
        );
        expect(covered?.report?.retention?.covered).toEqual(
          PERSONAL_CATEGORIES.map((category) => ({
            category,
            dispositionOutcome: 'RETAIN',
            effectiveFrom: DateTime.makeUnsafe(STARTS_AT),
            ruleRef: `e2e-test-rule:${category}`,
            ruleVersion: 1,
          })),
        );
        expect(
          yield* rows(`select distinct legal_entity_id::text, status from core.action_invocations
            where tenant_id = $1 and action_key = 'commerce.channel-publication.admit-owner-refresh'`),
        ).toContainEqual({ legal_entity_id: w.controllerId, status: 'succeeded' });
        expect(yield* Ref.get(asked)).toContainEqual(
          expect.objectContaining({ legalEntityId: w.controllerId, owner: PRIVACY_APP, principalId: w.builder }),
        );

        // the operator ends the integration: its key is named no company any more, so nothing more is admitted
        const companyContext = HttpClient.execute(
          HttpClientRequest.post(`${origin}/shell-super-app-api/auth/api-key/gateway-context`).pipe(
            HttpClientRequest.setHeader('x-api-key', INTEGRATION_API_KEY),
            HttpClientRequest.bodyJsonUnsafe({
              audience: PUBLICATION_APP,
              compositionRevision: w.revision,
              legalEntityId: w.sellerId,
            }),
          ),
        ).pipe(
          Effect.map(({ status }) => status),
          Effect.provide(FetchHttpClient.layer),
        );
        expect(yield* companyContext).toBe(200);
        yield* w.enrolIntegration({ action: 'revoke' });
        expect(yield* companyContext).toBe(403);
        // then what a person, not the integration, is asked under
        yield* operatorDeclaresFeed(w, origin, asked);
        expect(
          yield* rows(`select distinct event_type from core.audit_events
            where tenant_id = $1 and event_type like 'core.identity.channel-publication-integration%' order by 1`),
        ).toEqual([
          { event_type: 'core.identity.channel-publication-integration-workloads.registered' },
          { event_type: 'core.identity.channel-publication-integration-workloads.revoked' },
        ]);
      }).pipe(Effect.scoped, Effect.provide(platform)),
    180_000,
  );
});
