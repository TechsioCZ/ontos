import { Effect, Schema } from 'effect';

import { GatewayContextResponseSchema } from '../../../../../packages/shared-contracts/src/gateway-context.ts';
import {
  ChangeExternalDomainResultSchema,
  ChangeSelectionResultSchema,
  CreateContentResultSchema,
  CreateVariantResultSchema,
  PublishRevisionResultSchema,
  SaveRevisionResultSchema,
  WithdrawPublicationResultSchema,
} from '../../../../../verticals/content/shared/action-contracts.ts';
import { shellAuthenticationApiContract } from '../../../shared/browser-api.ts';
import type { AccessAdminCase } from '../access-admin-real-gate-fixture.ts';
import { grantPortalCapabilities } from '../commerce-storefront-customer.ts';
import { seedDisplayPrices, unitOfVariant } from '../commerce-storefront-price.ts';
import { assortmentPolicyOf, nameCatalogProducts, seedCatalogProducts } from '../commerce-storefront-products.ts';
import {
  ComposedFixtureFailure,
  content,
  edge,
  seedMarket,
  seedStorefront,
  send,
  storefrontCorrelationId,
  uuid,
  withRouteDeadline,
} from '../commerce-storefront-world.ts';
import type { World, WorldOptions } from '../commerce-storefront-world.ts';
import {
  articleDocument,
  articleTexts,
  collectionDocument,
  externalGuide,
  hostileDocument,
  noticeDocument,
  plainDocument,
} from './content-documents.ts';
import { deploymentOf } from './fixtures.ts';
import type { DeploymentFixture, DeploymentFixtureId } from './fixtures.ts';
import { COLLECTION_USE_KEY, SCOPED_NOTICE_USE_KEY } from './profiles.ts';

/*
 * The composed world of the D25 acceptance (#1577): the production Shell, the real Storefront API edge and the owners as
 * processes over one case database. Catalog's own producer makes the Products and their Variants and Categories,
 * Assortment's own persistence writes the policy, and Content is written and published through its own Actions under a
 * staff Principal. Storefront Registry and Market Catalog are seeded by the D24 world's SQL helpers, which write their
 * tables directly, and a few facts are read back by SQL because no owner publishes them: these are SUBSTITUTED, named
 * in `substitutedSeeds` (`fixtures.ts`) with their tables and the reason, and a report row that rests on one says so.
 * No route exists for the test.
 */

const { apiPrefix } = shellAuthenticationApiContract;
const TokenSchema = Schema.fromJsonString(GatewayContextResponseSchema);
const SELECT_ONE_COMPANY = 'select legal_entity_id from core.legal_entities where tenant_id = ';

/** Every Content capability the staff writer uses. */
const writerCapabilities = [
  'commerce.content.content.create',
  'commerce.content.external-domain.change',
  'commerce.content.publication.publish',
  'commerce.content.publication.withdraw',
  'commerce.content.revision.save',
  'commerce.content.selection.change',
  'commerce.content.variant.create',
  // One row claims a host, as the operator of a Storefront would.
  'commerce.storefront-registry.storefront-host.claim',
  'commerce.storefront-registry.storefront-application.revise',
  'commerce.storefront-registry.storefront-address.change',
  'commerce.storefront-registry.storefront-language.change',
  'commerce.storefront-registry.storefront-reader.manage',
];

/** The page use each text of the world is selected for. */
export const contentUseKeys = {
  article: 'article-page',
  changing: 'changing-page',
  draft: 'draft-page',
  hostile: 'hostile-page',
  missingLanguage: 'cs-only-page',
  published: 'about-us',
  story: 'story-page',
  withdrawn: 'withdrawn-page',
} as const;
export type ContentKey = keyof typeof contentUseKeys;

/** A second use of the story, selected in a language its page use is not: what a footer or an embed would read. */
export const STORY_FOOTER_USE_KEY = 'story-footer';

/** One storefront client of the world: the Principal and the secret a deployment is started with, and what the world seeded for it. */
export interface WorldClient {
  readonly appId: string;
  /** The Registry's id of the deployment's application. */
  readonly applicationUuid: string;
  readonly deployment: DeploymentFixtureId;
  readonly marketId: string;
  readonly principalId: string;
  readonly publication?: { readonly principalId: string; readonly secret: string };
  readonly search?: { readonly principalId: string; readonly secret: string };
  readonly secret: string;
  readonly sellingLegalEntityId: string;
  readonly tenantId: string;
  /** The staff principal authorized to change addresses for this tenant. */
  readonly urlManager: { readonly principalId: string; readonly secret: string };
}

export interface WorldProduct {
  readonly categoryId: string;
  readonly productId: string;
  /** The ACTIVE Variants of the Product, in id order. */
  readonly variantIds: readonly string[];
}

/** The first language of a text of the world, with the head its next draft is written over. */
export interface WorldText {
  readonly contentId: string;
  readonly revisionId: string;
  readonly variantId: string;
}

/** What the acceptance runs read of the world: ids, never a decision of an owner. */
export interface AcceptanceWorld {
  /** The published text a runner changes during the run; no other row reads it. */
  readonly changing: WorldText;
  readonly clients: readonly WorldClient[];
  /** The Content of each text, by what the world did with it. */
  readonly contents: Readonly<Record<ContentKey, string>>;
  readonly hidden: WorldProduct;
  /** A Product the storefronts list until the listing row revokes its VISIBILITY; no other row reads it. */
  readonly listed: { readonly product: WorldProduct; readonly revoke: Effect.Effect<void> };
  /** A Product of the path-language storefront alone, one of whose Variants is retired. */
  readonly narrowed: { readonly product: WorldProduct; readonly retiredVariantId: string };
  /** Tenant B: a Market, an Assortment policy that allows its one Product, and that Product. */
  readonly otherTenant: { readonly marketId: string; readonly product: WorldProduct; readonly tenantId: string };
  /** The one Variant Pricing holds a price for, which a signed-in customer may read. */
  readonly priced: { readonly productId: string; readonly unitId: string; readonly variantId: string };
  /** The published "about us" text, the homepage's use: a runner only saves a draft of it. */
  readonly published: WorldText;
  /**
   * A Product the path-language storefront alone shows, whose address there one row moves for good, so that no other row
   * reads it.
   */
  readonly raced: WorldProduct;
  /** As `revocable`, for a second row that revokes a Product of its own. */
  readonly recallable: { readonly product: WorldProduct; readonly revoke: Effect.Effect<void> };
  /** A Product shown until a runner revokes its VISIBILITY; no other row reads it. */
  readonly revocable: { readonly product: WorldProduct; readonly revoke: Effect.Effect<void> };
  /** The notice of each scope the homepages' scoped use is selected for; one row withdraws the path storefront's. */
  readonly scopedNotices: Readonly<Record<keyof typeof scopedNoticeTitles, WorldText>>;
  readonly shown: readonly [WorldProduct, WorldProduct];
  /** The staff API key secret of Tenant A the Content writer used: a canary no recorded surface may hold. */
  readonly staffSecret: string;
  readonly world: World;
}

export interface Writer {
  readonly act: <Value, Encoded>(
    action: string,
    body: Schema.JsonObject,
    result: Schema.Codec<Value, Encoded>,
  ) => Effect.Effect<Value, ComposedFixtureFailure>;
}

const refused = (action: string, status: number, text: string) =>
  new ComposedFixtureFailure({ reason: `Content ${action} answered ${status}: ${text.slice(0, 300)}` });

/** One Action of an owner as a staff member of the Tenant, under its own gateway context: an assertion is redeemed once. */
export const staffRequest = Effect.fn('AcceptanceWorld.staffRequest')(function* staffRequest(
  { secret, world }: { readonly secret: string; readonly world: World },
  {
    action,
    body,
    idempotencyKey,
    module,
  }: {
    readonly action: string;
    readonly body: Schema.JsonObject;
    readonly idempotencyKey?: string | undefined;
    readonly module: string;
  },
) {
  const context = yield* send(`${world.shellOrigin}${apiPrefix}/auth/api-key/gateway-context`, {
    body: JSON.stringify({ audience: module, compositionRevision: world.compositionRevision }),
    headers: { 'content-type': 'application/json', 'x-api-key': secret },
    method: 'POST',
  });
  if (context.status !== 200) {
    return yield* refused('gateway context', context.status, context.text);
  }
  const { apiBaseUrl, token } = yield* Schema.decodeUnknownEffect(TokenSchema)(context.text).pipe(Effect.orDie);
  return yield* send(`${world.shellOrigin}${apiBaseUrl}/${module}/actions/${action}`, {
    body: JSON.stringify(body),
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'idempotency-key': idempotencyKey ?? (yield* uuid),
      'x-correlation-id': storefrontCorrelationId,
      'x-ontos-composition-revision': world.compositionRevision,
    },
    method: 'POST',
  });
});

/** Content's Actions as that staff member. */
export const staffWriter = (world: World, secret: string): Writer => ({
  act: Effect.fn('AcceptanceWorld.contentAction')(function* act<Value, Encoded>(
    action: string,
    body: Schema.JsonObject,
    result: Schema.Codec<Value, Encoded>,
  ) {
    const answer = yield* staffRequest({ secret, world }, { action, body, module: content });
    if (answer.status !== 200) {
      return yield* refused(action, answer.status, answer.text);
    }
    return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(result))(answer.text).pipe(Effect.orDie);
  }),
});

const tenantScope = { kind: 'TENANT' } as const;

/** The notice of each scope that use is selected for, by the words a page would show. */
export const scopedNoticeTitles = {
  channel: 'Oznámení kanálu B2C',
  multi: 'Oznámení obchodu CZ',
  paths: 'Oznámení obchodu EN',
  tenant: 'Oznámení celé firmy',
} as const;

/** The use a text is selected for, in the languages it is selected in, and for whom: the Tenant unless stated. */
interface SelectionPlan {
  readonly languages: readonly string[];
  readonly target?: Schema.JsonObject;
  readonly useKey: string;
}

interface TextPlan {
  readonly document: (language: string) => Schema.JsonObject;
  readonly kind: 'ARTICLE' | 'COLLECTION' | 'NAMED_BLOCK' | 'PAGE';
  readonly languages: readonly string[];
  readonly name: string;
  readonly selections: readonly SelectionPlan[];
  /** How far the text goes: saved only, published, or published and then withdrawn. */
  readonly until: 'DRAFT' | 'PUBLISHED' | 'WITHDRAWN';
}

/** One text in the languages the plan names, taken as far as the plan says through Content's own Actions. */
const writeText = Effect.fn('AcceptanceWorld.writeText')(function* writeText({ act }: Writer, plan: TextPlan) {
  const { contentId } = yield* act(
    'create-content',
    { internalName: `D25 ${plan.name} ${yield* uuid}`, kind: plan.kind },
    CreateContentResultSchema,
  );
  const variants = new Map<string, { readonly revisionId: string; readonly variantId: string }>();
  for (const language of plan.languages) {
    const { variantId } = yield* act(
      'create-variant',
      { contentId, language, scope: tenantScope },
      CreateVariantResultSchema,
    );
    const { revisionId } = yield* act(
      'save-revision',
      { contentId, document: plan.document(language), variantId },
      SaveRevisionResultSchema,
    );
    variants.set(language, { revisionId, variantId });
    if (plan.until !== 'DRAFT') {
      yield* act(
        'publish-revision',
        { contentId, expectedPublicationVersion: 0, revisionId, variantId },
        PublishRevisionResultSchema,
      );
      for (const { languages, target = tenantScope, useKey } of plan.selections) {
        if (languages.includes(language)) {
          yield* act(
            'change-selection',
            { choice: 'VARIANT', expectedVersion: 0, language, target, use: { useKey }, variantId },
            ChangeSelectionResultSchema,
          );
        }
      }
    }
    if (plan.until === 'WITHDRAWN') {
      yield* act(
        'withdraw-publication',
        { contentId, expectedPublicationVersion: 1, variantId },
        WithdrawPublicationResultSchema,
      );
    }
  }
  const first = variants.get(plan.languages[0] ?? 'cs');
  return { contentId, revisionId: first?.revisionId ?? '', variantId: first?.variantId ?? '' };
});

/** A page of one paragraph, selected for its own use in every language it is written in. */
const writePage = (
  writer: Writer,
  key: ContentKey,
  title: string,
  languages: readonly string[],
  until: TextPlan['until'],
) =>
  writeText(writer, {
    document: (language) => plainDocument(title, language),
    kind: 'PAGE',
    languages,
    name: contentUseKeys[key],
    selections: [{ languages, useKey: contentUseKeys[key] }],
    until,
  });

/** The named blocks an article places: one published, one only saved. */
const writeNotices = Effect.fn('AcceptanceWorld.writeNotices')(function* writeNotices(writer: Writer) {
  const notice = (value: string, until: TextPlan['until']) =>
    writeText(writer, {
      document: () => noticeDocument(value),
      kind: 'NAMED_BLOCK',
      languages: ['cs'],
      name: 'notice',
      selections: [],
      until,
    });
  return {
    placed: yield* notice(articleTexts.placed, 'PUBLISHED'),
    unplaced: yield* notice(articleTexts.unplaced, 'DRAFT'),
  };
});

const storefrontScope = (storefrontAppId: string) => ({ channel: 'B2C', kind: 'STOREFRONT', storefrontAppId });

/**
 * One use key selected apart for the Tenant, the Channel and each of two storefront applications, so that a read of one
 * scope can only ever answer its own notice.
 */
const writeScopedNotices = Effect.fn('AcceptanceWorld.writeScopedNotices')(function* writeScoped(writer: Writer) {
  const notice = (title: string, languages: readonly string[], target: Schema.JsonObject) =>
    writeText(writer, {
      document: (language) => plainDocument(title, language),
      kind: 'PAGE',
      languages,
      name: SCOPED_NOTICE_USE_KEY,
      selections: [{ languages, target, useKey: SCOPED_NOTICE_USE_KEY }],
      until: 'PUBLISHED',
    });
  return {
    channel: yield* notice(scopedNoticeTitles.channel, ['cs', 'sk'], { channel: 'B2C', kind: 'CHANNEL' }),
    multi: yield* notice(scopedNoticeTitles.multi, ['cs', 'sk'], storefrontScope(deploymentOf['dep-multi'].appId)),
    paths: yield* notice(scopedNoticeTitles.paths, ['cs'], storefrontScope(deploymentOf['dep-paths'].appId)),
    tenant: yield* notice(scopedNoticeTitles.tenant, ['cs', 'sk'], tenantScope),
  };
});

export const collectionTitle = 'Kolekce k výběru';

/** Every text of Tenant A the acceptance reads, written and published by its staff member. */
const writeContents = Effect.fn('AcceptanceWorld.writeContents')(function* writeContents(
  writer: Writer,
  tenantId: string,
  { hidden: hiddenProductId, linked: linkedProductId }: { readonly hidden: string; readonly linked: string },
) {
  // The article's and the hostile text's external link leads somewhere only once the Tenant allows its host.
  yield* writer.act(
    'change-external-domain',
    { allowed: true, expectedVersion: 0, host: new URL(externalGuide).host },
    ChangeExternalDomainResultSchema,
  );
  // Separate texts have disjoint revision and selection keys. Keep each text's Actions in order, and publish
  // the collection and article only after the page and both named blocks they reference are ready.
  const { changing, draft, hostile, missingLanguage, notices, published, scoped, story, withdrawn } = yield* Effect.all(
    {
      changing: writePage(writer, 'changing', 'Měnící se text', ['cs'], 'PUBLISHED'),
      draft: writePage(writer, 'draft', 'Rozpracováno', ['cs'], 'DRAFT'),
      hostile: writeText(writer, {
        document: hostileDocument,
        kind: 'ARTICLE',
        languages: ['cs'],
        name: contentUseKeys.hostile,
        selections: [{ languages: ['cs'], useKey: contentUseKeys.hostile }],
        until: 'PUBLISHED',
      }),
      missingLanguage: writePage(writer, 'missingLanguage', 'Jen česky', ['cs'], 'PUBLISHED'),
      notices: writeNotices(writer),
      published: writePage(writer, 'published', 'O nás', ['cs', 'sk'], 'PUBLISHED'),
      scoped: writeScopedNotices(writer),
      withdrawn: writePage(writer, 'withdrawn', 'Stažený text', ['cs'], 'WITHDRAWN'),
      // One text with two uses that select different languages: its page is Czech only, its footer is Czech and Slovak.
      story: writeText(writer, {
        document: (language) => plainDocument('Náš příběh', language),
        kind: 'PAGE',
        languages: ['cs', 'sk'],
        name: contentUseKeys.story,
        selections: [
          { languages: ['cs'], useKey: contentUseKeys.story },
          { languages: ['cs', 'sk'], useKey: STORY_FOOTER_USE_KEY },
        ],
        until: 'PUBLISHED',
      }),
    },
    { concurrency: 3 },
  );
  const { article } = yield* Effect.all(
    {
      article: writeText(writer, {
        document: () =>
          articleDocument({
            contentLink: { resourceId: published.contentId, tenantId, useKey: contentUseKeys.published },
            placedVariantId: notices.placed.variantId,
            productId: linkedProductId,
            tenantId,
            unplacedVariantId: notices.unplaced.variantId,
          }),
        kind: 'ARTICLE',
        languages: ['cs'],
        name: contentUseKeys.article,
        selections: [{ languages: ['cs'], useKey: contentUseKeys.article }],
        until: 'PUBLISHED',
      }),
      collection: writeText(writer, {
        document: () =>
          collectionDocument({
            contentLink: { resourceId: published.contentId, tenantId, useKey: contentUseKeys.published },
            hiddenProductId,
            productId: linkedProductId,
            tenantId,
            title: collectionTitle,
          }),
        kind: 'COLLECTION',
        languages: ['cs'],
        name: COLLECTION_USE_KEY,
        selections: [{ languages: ['cs'], useKey: COLLECTION_USE_KEY }],
        until: 'PUBLISHED',
      }),
    },
    { concurrency: 2 },
  );
  return {
    changing,
    contents: {
      article: article.contentId,
      changing: changing.contentId,
      draft: draft.contentId,
      hostile: hostile.contentId,
      missingLanguage: missingLanguage.contentId,
      published: published.contentId,
      story: story.contentId,
      withdrawn: withdrawn.contentId,
    },
    published,
    scoped,
  };
});

const activeVariants = (accessCase: AccessAdminCase, productId: string) =>
  accessCase.admin
    .unsafe<{ readonly variant_id: string }>(
      `select variant_id from catalog.product_variants
       where product_id = '${productId}' and lifecycle_state = 'ACTIVE' and combination_key is not null
       order by variant_id`,
    )
    .pipe(
      Effect.map((rows) => rows.map(({ variant_id: variantId }) => variantId)),
      Effect.orDie,
    );

const worldProduct = Effect.fn('AcceptanceWorld.worldProduct')(function* worldProduct(
  accessCase: AccessAdminCase,
  seeded: { readonly categoryId: string; readonly productId: string },
) {
  return { ...seeded, variantIds: yield* activeVariants(accessCase, seeded.productId) } satisfies WorldProduct;
});

const clientOf = (
  deployment: DeploymentFixture,
  client: { readonly principalId: string; readonly secret: string; readonly tenantId: string },
  seeded: { readonly applicationUuid: string; readonly marketId: string; readonly sellingLegalEntityId: string },
  urlManager: WorldClient['urlManager'],
): WorldClient => ({
  appId: deployment.appId,
  applicationUuid: seeded.applicationUuid,
  deployment: deployment.id,
  marketId: seeded.marketId,
  principalId: client.principalId,
  secret: client.secret,
  sellingLegalEntityId: seeded.sellingLegalEntityId,
  tenantId: client.tenantId,
  urlManager,
});

/** The operator of Tenant B's addresses; Tenant A's is the Principal the Shell already issues a consumer identity for. */
/** The Registry id of an application of a Tenant: a substituted read, because the world returns it only for Tenant A. */
const applicationUuidOf = (accessCase: AccessAdminCase, tenantId: string, appId: string) =>
  accessCase.admin
    .unsafe<{ readonly storefront_application_id: string }>(
      `select storefront_application_id from storefront_registry.storefront_applications
       where tenant_id = '${tenantId}' and storefront_app_id = '${appId}'`,
    )
    .pipe(
      Effect.orDie,
      Effect.flatMap(([row]) =>
        row === undefined
          ? Effect.fail(
              new ComposedFixtureFailure({ reason: `The Registry holds no application ${appId} of its Tenant` }),
            )
          : Effect.succeed(row.storefront_application_id),
      ),
    );

/** The key Customer Context seals a purchasing context with: 32 bytes, of this world alone. */
const PURCHASING_CONTEXT_KEY = Buffer.from('d25-acceptance-purchasing-key!!!').toString('base64');
/** The Current unit price Pricing holds for one Variant of the first shown Product. */
const UNIT_PRICE = '100';

/**
 * The options the acceptance world is made with: Content as a process, a second storefront application and Pricing, so
 * that a signed-in customer has a price a public page must not show.
 */
export const acceptanceWorldOptions = (accessCase: AccessAdminCase): WorldOptions => ({
  additionalStorefronts: [
    { sellingLegalEntityIds: [accessCase.companies[0] ?? ''], storefrontAppId: deploymentOf['dep-paths'].appId },
  ],
  content: true,
  pricing: { purchasingContextKey: PURCHASING_CONTEXT_KEY, relay: true },
  routeDeadlineMillis: 60_000,
  // Exercise the local Product deadline inside the storefront's ten-second fetch (E1-13.guest).
  unitEnvironment: (unit, environment) =>
    unit === edge
      ? {
          ...environment,
          ONTOS_STOREFRONT_ROUTE_LIMITS: withRouteDeadline(
            environment['ONTOS_STOREFRONT_ROUTE_LIMITS'] ?? '',
            ['products.detail'],
            10_000,
          ),
        }
      : environment,
});

/**
 * Seeds a world made with `acceptanceWorldOptions`: two Tenants, three storefront applications, Products with Variants
 * and two Categories under an Assortment policy that hides one Product, and Content in published, draft, withdrawn and
 * missing-language states.
 */
export const seedAcceptanceWorld = Effect.fn('AcceptanceWorld.seed')(function* seedAcceptanceWorld(
  accessCase: AccessAdminCase,
  world: World,
) {
  const { 'dep-multi': multi, 'dep-paths': paths, 'dep-single': single } = deploymentOf;
  const pathsClient = world.additionalStorefronts.at(0);
  if (pathsClient === undefined) {
    return yield* new ComposedFixtureFailure({ reason: 'The world has no second storefront client' });
  }
  const tenantB = world.foreignShop.tenantId;
  const [companyB] = yield* accessCase.admin
    .unsafe<{ readonly legal_entity_id: string }>(`${SELECT_ONE_COMPANY}'${tenantB}' limit 1`)
    .pipe(Effect.orDie);

  // The path-language deployment is a second storefront application of Tenant A, with a Market of its own.
  const pathsApplication = yield* seedStorefront(accessCase, {
    allowedChannels: '["B2C"]',
    appId: paths.appId,
    client: pathsClient,
    tenantId: world.tenantA,
  });
  const pathsMarket = yield* seedMarket(accessCase, {
    appId: paths.appId,
    businessCode: 'D25_EN',
    sellingLegalEntityId: world.companyA,
    tenantId: world.tenantA,
  });
  // Tenant B already has its Current storefront from the world; it gets its Market and a Product of its own.
  const companyBId = companyB?.legal_entity_id ?? '';
  const otherMarket = yield* seedMarket(accessCase, {
    appId: single.appId,
    businessCode: 'D25_SK',
    sellingLegalEntityId: companyBId,
    tenantId: tenantB,
  });
  const singleApplication = yield* applicationUuidOf(accessCase, tenantB, single.appId);

  // One Variant of one Product has no unit, so that nothing can be asked about it; that Product is the sixth here.
  const produced = yield* seedCatalogProducts(accessCase, {
    count: 8,
    tenantId: world.tenantA,
    withOneUnitlessVariant: true,
  });
  const sixth = produced.find(({ unitless }) => unitless === true);
  const [first, second, third, fourth, fifth, seventh, eighth] = produced.filter(({ unitless }) => unitless !== true);
  if (
    first === undefined ||
    second === undefined ||
    third === undefined ||
    fourth === undefined ||
    fifth === undefined ||
    sixth === undefined ||
    seventh === undefined ||
    eighth === undefined
  ) {
    return yield* new ComposedFixtureFailure({ reason: 'Catalog did not produce the Products of the run' });
  }
  const bind = yield* assortmentPolicyOf(accessCase, {
    legalEntityId: world.companyA,
    marketId: world.marketId,
    storefrontApplicationId: world.applicationId,
    tenantId: world.tenantA,
  });
  yield* bind({ effect: 'ALLOW' }).pipe(Effect.orDie);
  yield* bind({ effect: 'DENY', selector: { productId: third.productId } }).pipe(Effect.orDie);
  // Shown in the path-language storefront only, so that the listing of this Market stays its two allowed Products. A
  // policy that names no Market holds for every storefront of the company, so these name the Market they are for.
  for (const { productId } of [sixth, seventh]) {
    yield* bind({ effect: 'DENY', market: world.marketId, selector: { productId } }).pipe(Effect.orDie);
  }
  // One Variant of the seventh Product is retired, so that its link has nothing to show (`catalog-variant-retirement-sql`).
  const [retiredVariant] = yield* accessCase.admin
    .unsafe<{ readonly variant_id: string }>(
      `update catalog.product_variants
       set lifecycle_state = 'RETIRED', combination_key = null, combination_axis_revision = null
       where variant_id = (select variant_id from catalog.product_variants
                           where product_id = '${seventh.productId}' order by variant_id desc limit 1)
       returning variant_id`,
    )
    .pipe(Effect.orDie);

  // Tenant B has its own Product under its own Assortment policy, so its isolation is observed as a read that succeeds
  // with its own Product and shows none of Tenant A's, not as an error answer.
  const [foreignProduct] = yield* seedCatalogProducts(accessCase, { count: 1, tenantId: tenantB });
  if (foreignProduct === undefined) {
    return yield* new ComposedFixtureFailure({ reason: 'Catalog did not produce a Product for the second Tenant' });
  }
  const bindForeign = yield* assortmentPolicyOf(accessCase, {
    legalEntityId: companyBId,
    marketId: otherMarket,
    storefrontApplicationId: singleApplication,
    tenantId: tenantB,
  });
  yield* bindForeign({ effect: 'ALLOW' }).pipe(Effect.orDie);

  // The path-language storefront has its own application and Market, so the company states its policy for them too.
  const bindPaths = yield* assortmentPolicyOf(accessCase, {
    legalEntityId: world.companyA,
    marketId: pathsMarket,
    storefrontApplicationId: pathsApplication,
    tenantId: world.tenantA,
  });
  yield* bindPaths({ effect: 'ALLOW' }).pipe(Effect.orDie);
  yield* bindPaths({ effect: 'DENY', selector: { productId: third.productId } }).pipe(Effect.orDie);

  // The languages of the deployments, as the Catalog locales their profiles state.
  const locales = ['cs-CZ', 'en-US', 'sk-SK'];
  yield* nameCatalogProducts(accessCase, {
    locales,
    productIds: [
      first.productId,
      second.productId,
      third.productId,
      fourth.productId,
      fifth.productId,
      sixth.productId,
      seventh.productId,
      eighth.productId,
    ],
    tenantId: world.tenantA,
  }).pipe(Effect.orDie);
  yield* nameCatalogProducts(accessCase, {
    locales,
    productIds: [foreignProduct.productId],
    tenantId: tenantB,
  }).pipe(Effect.orDie);

  // A signed-in Retail customer of the first company has a price for the Variants of the first shown Product. Both cost
  // the same, so choosing one or the other changes no fact of its page.
  const [pricedVariantId = '', otherVariantId = ''] = (yield* worldProduct(accessCase, first)).variantIds;
  const priced = {
    productId: first.productId,
    unitId: yield* unitOfVariant(accessCase, pricedVariantId),
    variantId: pricedVariantId,
  };
  yield* seedDisplayPrices(accessCase, {
    currencyCode: 'CZK',
    legalEntityId: world.companyA,
    marketId: world.marketId,
    tenantId: world.tenantA,
    variants: [
      { ...priced, amount: UNIT_PRICE },
      {
        amount: UNIT_PRICE,
        productId: first.productId,
        unitId: yield* unitOfVariant(accessCase, otherVariantId),
        variantId: otherVariantId,
      },
    ],
  });
  yield* grantPortalCapabilities(accessCase, {
    capabilityKeys: ['commerce.customer-context.customer-purchasing-context.read', 'commerce.pricing.decision.read'],
    companies: [world.companyA],
    principalId: world.customer.principalId,
    tenantId: world.tenantA,
  });

  const staffPrincipalId = (yield* accessCase.scopeFor('member')).principalId;
  const { secret } = yield* world.bindKey(staffPrincipalId, world.tenantA);
  yield* accessCase.assignRole({ capabilityKeys: writerCapabilities, persona: 'member' });
  const texts = yield* writeContents(staffWriter(world, secret), world.tenantA, {
    hidden: third.productId,
    linked: first.productId,
  });
  const raced = yield* worldProduct(accessCase, sixth);
  const foreignOwner = yield* accessCase.scopeFor('foreignOwner');
  const otherUrlManager = yield* world.bindKey(foreignOwner.principalId, foreignOwner.tenantId);
  return {
    changing: texts.changing,
    clients: [
      clientOf(
        multi,
        world.storefront,
        { applicationUuid: world.applicationId, marketId: world.marketId, sellingLegalEntityId: world.companyA },
        { principalId: staffPrincipalId, secret },
      ),
      clientOf(
        paths,
        pathsClient,
        { applicationUuid: pathsApplication, marketId: pathsMarket, sellingLegalEntityId: world.companyA },
        { principalId: staffPrincipalId, secret },
      ),
      clientOf(
        single,
        world.foreignShop,
        { applicationUuid: singleApplication, marketId: otherMarket, sellingLegalEntityId: companyBId },
        otherUrlManager,
      ),
    ],
    contents: texts.contents,
    hidden: yield* worldProduct(accessCase, third),
    listed: {
      product: yield* worldProduct(accessCase, eighth),
      revoke: bind({ effect: 'DENY', selector: { productId: eighth.productId } }).pipe(Effect.asVoid, Effect.orDie),
    },
    narrowed: {
      product: yield* worldProduct(accessCase, seventh),
      retiredVariantId: retiredVariant?.variant_id ?? '',
    },
    otherTenant: { marketId: otherMarket, product: yield* worldProduct(accessCase, foreignProduct), tenantId: tenantB },
    priced,
    published: texts.published,
    raced,
    recallable: {
      product: yield* worldProduct(accessCase, fifth),
      revoke: bind({ effect: 'DENY', selector: { productId: fifth.productId } }).pipe(Effect.asVoid, Effect.orDie),
    },
    revocable: {
      product: yield* worldProduct(accessCase, fourth),
      revoke: bind({ effect: 'DENY', selector: { productId: fourth.productId } }).pipe(Effect.asVoid, Effect.orDie),
    },
    scopedNotices: texts.scoped,
    shown: [yield* worldProduct(accessCase, first), yield* worldProduct(accessCase, second)],
    staffSecret: secret,
    world,
  } satisfies AcceptanceWorld;
});
