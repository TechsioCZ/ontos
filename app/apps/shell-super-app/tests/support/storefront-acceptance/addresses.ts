import { DateTime, Effect, Record, Schema } from 'effect';
import { STOREFRONT_ORIGINS } from '../commerce-storefront-customer.ts';
import { registry } from '../commerce-storefront-world.ts';
import { DeploymentStartupFailure, childOutputBuffer } from './deployments.ts';
import { staffRequest, contentUseKeys } from './world.ts';
import { deploymentOf } from './fixtures.ts';
import type { DeploymentFixture } from './fixtures.ts';
import type { DeploymentEntry } from './deployments.ts';
import { DEPLOYMENT_CHANNEL, routesOf } from './profiles.ts';

import type { AcceptanceWorld, ContentKey, WorldClient } from './world.ts';

const reason = 'D25 composed acceptance';
const PRODUCT_PAGE_PATH = {
  HIDDEN: 'skryty-produkt',
  LISTED: 'vypsany-produkt',
  NARROWED: 'produkt-s-vyrazenou-variantou',
  RACED: 'zavodni-produkt',
  RECALLABLE: 'stazitelny-produkt',
  RETIRED: 'stazeny-produkt',
  REVOCABLE: 'odvolatelny-produkt',
  SHOWN: 'verejny-produkt',
} as const;

export type PublishedState = keyof typeof PRODUCT_PAGE_PATH;

/** The slugs the moved Product was published under before its current one, oldest first. */
const FORMER_SLUGS = ['puvodni-nazev', 'prechodny-nazev'] as const;

/** One Product address a deployment was given. */
export interface PublishedPage {
  /** The paths the Product was published at before `path`, oldest first; the operator moved it from each. */
  readonly formerPaths: readonly string[];
  readonly host: string;
  readonly language: 'cs' | 'en' | 'sk';
  readonly path: string;
  readonly productId: string;
  readonly state: PublishedState;
}

/** The slug each text of the world is addressed under, and the languages an address is published in. */
const CONTENT_ADDRESSES = {
  article: { languages: ['cs'], slug: 'jak-vybrat' },
  changing: { languages: ['cs'], slug: 'menici-se-text' },
  draft: { languages: ['cs'], slug: 'rozpracovano' },
  hostile: { languages: ['cs'], slug: 'nebezpecny-text' },
  // An address in a language the text does not have: the page must answer that there is none.
  missingLanguage: { languages: ['cs', 'sk'], slug: 'jen-cesky' },
  published: { languages: ['cs', 'sk'], slug: 'o-nas' },
  story: { languages: ['cs', 'sk'], slug: 'pribeh' },
  withdrawn: { languages: ['cs'], slug: 'stazeny-text' },
} as const satisfies Record<ContentKey, { readonly languages: readonly ('cs' | 'sk')[]; readonly slug: string }>;

/** One Content or homepage address a deployment was given. */
export interface PublishedTextPage {
  readonly host: string;
  readonly key: ContentKey | 'homepage';
  readonly language: 'cs' | 'sk';
  readonly path: string;
}

export interface DeploymentAddresses {
  readonly pages: readonly PublishedPage[];
  readonly textPages: readonly PublishedTextPage[];
}

const pathsHomepagesOf = (fixture: DeploymentFixture): readonly PublishedTextPage[] =>
  fixture.id === deploymentOf['dep-paths'].id
    ? fixture.languages.flatMap(({ language, preferredHost }) =>
        language === 'cs' ? [{ host: preferredHost, key: 'homepage' as const, language, path: '/cs' }] : [],
      )
    : [];

/**
 * The deployment with a host per language is given the addresses of the texts and of its homepage, and the one with a
 * path per language the address of its Czech homepage, whose language its texts are selected in.
 */
const textPagesOf = ({ fixture }: DeploymentEntry): readonly PublishedTextPage[] =>
  fixture.id === deploymentOf['dep-multi'].id
    ? fixture.languages.flatMap(({ language, preferredHost }) => {
        if (language === 'en') {
          return [];
        }
        const homepage = { host: preferredHost, key: 'homepage' as const, language, path: `/${language}` };
        const texts = Record.toEntries(CONTENT_ADDRESSES).flatMap(([key, { languages, slug }]) => {
          const addressed: readonly string[] = languages;
          return addressed.includes(language)
            ? [{ host: preferredHost, key, language, path: `/${language}/${language}-content/${slug}` }]
            : [];
        });
        return [homepage, ...texts];
      })
    : pathsHomepagesOf(fixture);

/** The Products a deployment addresses: one it shows, and for Tenant A one an owner hides and one that is retired. */
const productsOf = (acceptance: AcceptanceWorld, client: WorldClient) => {
  if (client.tenantId === acceptance.otherTenant.tenantId) {
    return [['SHOWN', acceptance.otherTenant.product.productId]] as const;
  }
  const [shown, retired] = acceptance.shown;
  return [
    ['SHOWN', shown.productId],
    ['LISTED', acceptance.listed.product.productId],
    ['NARROWED', acceptance.narrowed.product.productId],
    ['HIDDEN', acceptance.hidden.productId],
    ['RACED', acceptance.raced.productId],
    ['RETIRED', retired.productId],
    ['RECALLABLE', acceptance.recallable.product.productId],
    ['REVOCABLE', acceptance.revocable.product.productId],
  ] as const;
};

const pagesOf = (acceptance: AcceptanceWorld, { client, fixture }: DeploymentEntry): readonly PublishedPage[] =>
  fixture.languages.flatMap(({ language, preferredHost, urlSegment }) =>
    productsOf(acceptance, client).map(([state, productId]) => {
      const at = (slug: string) =>
        [...(urlSegment === undefined ? [''] : ['', urlSegment]), `${language}-product`, slug].join('/');
      // One address of the run has a history: the shown Product of the paths deployment in English.
      const moved = fixture.id === deploymentOf['dep-paths'].id && language === 'en' && state === 'SHOWN';
      return {
        formerPaths: moved ? FORMER_SLUGS.map(at) : [],
        host: preferredHost,
        language,
        path: at(PRODUCT_PAGE_PATH[state]),
        productId,
        state,
      };
    }),
  );

/** What every operator command of a deployment states of who asks, for which application and profile. */
export const commandScopeOf = ({ client, fixture }: Pick<DeploymentEntry, 'client' | 'fixture'>) => ({
  actor: client.urlManager.principalId,
  application: {
    storefrontAppId: fixture.appId,
    storefrontApplicationId: client.applicationUuid,
    tenantId: client.tenantId,
  },
  profileVersion: 1,
});

export const productTarget = (tenantId: string, productId: string) => ({
  kind: 'PRODUCT' as const,
  productRef: {
    moduleId: 'commerce.catalog' as const,
    resourceId: productId,
    resourceType: 'commerce.catalog.product' as const,
    tenantId,
  },
});

/** The published address target of a text in its Tenant-wide use. */
export const contentTarget = (tenantId: string, contentId: string, useKey: string) => ({
  contentRef: {
    moduleId: 'commerce.content' as const,
    resourceId: contentId,
    resourceType: 'commerce.content.content' as const,
    tenantId,
  },
  kind: 'CONTENT' as const,
  pageUse: { useKey },
  scope: { kind: 'TENANT' as const },
});

/** The operator's assignment of each text and homepage address. */
const textCommandsOf = (acceptance: AcceptanceWorld, entry: DeploymentEntry, pages: readonly PublishedTextPage[]) =>
  pages.map(({ host, key, language, path }) => ({
    ...commandScopeOf(entry),
    host,
    idempotencyKey: `assign:${key}:${language}`,
    kind: 'ASSIGN' as const,
    language,
    path,
    target:
      key === 'homepage'
        ? { kind: 'HOMEPAGE' as const }
        : contentTarget(entry.client.tenantId, acceptance.contents[key], contentUseKeys[key]),
  }));

/** The operator's commands for the pages: each assigned, and the retired one then retired as its owner states. */
const commandsOf = (entry: DeploymentEntry, pages: readonly PublishedPage[]) =>
  pages.flatMap(({ formerPaths, host, language, path, productId, state }) => {
    const common = {
      ...commandScopeOf(entry),
      language,
      target: productTarget(entry.client.tenantId, productId),
    };
    const first = formerPaths.at(0) ?? path;
    const later = [...formerPaths, path].slice(1);
    const assigned = { ...common, host, idempotencyKey: `assign:${state}:${language}`, kind: 'ASSIGN', path: first };
    const moves = later.map((destination, index) => ({
      ...common,
      expectedRevision: index + 1,
      host,
      idempotencyKey: `move:${index}:${language}`,
      kind: 'MOVE',
      path: destination,
    }));
    const retired = {
      ...common,
      disclosureSafeAttestation: true,
      expectedRevision: 1,
      host,
      idempotencyKey: `retire:${language}`,
      kind: 'RETIRE',
      noReplacementAttestation: true,
      path,
    };
    return state === 'RETIRED' ? [assigned, retired] : [assigned, ...moves];
  });

const commandSchema = Schema.Struct({
  application: Schema.JsonObject,
  host: Schema.String,
  idempotencyKey: Schema.String.pipe(Schema.brand('AcceptanceAddressIdempotencyKey')),
  journalRevision: Schema.optionalKey(Schema.Int),
  kind: Schema.Literals(['ASSIGN', 'MOVE', 'RETIRE', 'TEMPORARY', 'RESERVED']),
  language: Schema.String,
  path: Schema.String,
  target: Schema.JsonObject,
});
const revisionSchema = Schema.fromJsonString(Schema.Struct({ revision: Schema.Int }));
export const write = (
  acceptance: Pick<AcceptanceWorld, 'world'>,
  entry: Pick<DeploymentEntry, 'client'>,
  action: string,
  body: Schema.JsonObject,
  idempotencyKey?: string,
) =>
  staffRequest(
    { secret: entry.client.urlManager.secret, world: acceptance.world },
    { action, body, idempotencyKey, module: registry },
  ).pipe(Effect.mapError((failure) => new DeploymentStartupFailure({ reason: failure.reason })));

// Each test deployment starts with an empty Registry journal. All writes, including the fixture setup,
// use the staff credential of that Tenant through the real gateway and the Registry's Action endpoints.
export const publishCommands = Effect.fn('AcceptanceAddresses.publish')(function* publishCommands(
  acceptance: Pick<AcceptanceWorld, 'world'>,
  entry: DeploymentEntry,
  revisions: Map<string, number>,
  commands: readonly object[],
) {
  const output = childOutputBuffer();
  for (const input of commands) {
    const command = yield* Schema.decodeUnknownEffect(commandSchema)(input).pipe(
      Effect.mapError(
        () => new DeploymentStartupFailure({ reason: 'Invalid address command in the acceptance fixture' }),
      ),
    );
    const { idempotencyKey, journalRevision, kind, ...fields } = command;
    const expectedRevision = journalRevision ?? revisions.get(entry.fixture.id) ?? 0;
    const response = yield* write(
      acceptance,
      entry,
      'change-storefront-address',
      {
        ...fields,
        disposition: {
          ASSIGN: 'CANONICAL',
          MOVE: 'CANONICAL',
          RESERVED: 'RESERVED',
          RETIRE: 'GONE',
          TEMPORARY: 'TEMPORARY',
        }[kind],
        expectedRevision,
        reason,
      },
      `${entry.client.applicationUuid}:${idempotencyKey}`,
    );
    output.append(response.text);
    if (response.status !== 200) {
      return { code: response.status, output };
    }
    const { revision } = yield* Schema.decodeUnknownEffect(revisionSchema)(response.text).pipe(
      Effect.mapError(() => new DeploymentStartupFailure({ reason: 'Registry returned no address revision' })),
    );
    revisions.set(entry.fixture.id, Math.max(revision, revisions.get(entry.fixture.id) ?? 0));
  }
  return { code: 0, output };
});

const applicationRef = (client: WorldClient) => ({
  moduleId: 'commerce.storefront-registry',
  resourceId: client.applicationUuid,
  resourceType: 'commerce.storefront-registry.storefront-application',
  tenantId: client.tenantId,
});

// Registration, two transitions per language, then one publication-settings revision.
export const provisionedRevision = (fixture: DeploymentFixture) => 2 + 2 * fixture.languages.length;

export const changeLanguage = Effect.fn('AcceptanceAddresses.changeLanguage')(function* changeLanguage(
  acceptance: Pick<AcceptanceWorld, 'world'>,
  entry: Pick<DeploymentEntry, 'client' | 'fixture'>,
  expectedRevision: number,
  operation: 'CREATE' | 'PREPARE' | 'ENABLE' | 'DISABLE',
  language: string,
  preferredHost?: string,
) {
  const { client, fixture } = entry;
  const [first] = fixture.languages;
  if (first === undefined) {
    return yield* new DeploymentStartupFailure({ reason: 'The fixture has no language' });
  }
  const languages = routesOf(fixture).map((route) => ({
    ...route,
    enabled: route.language !== language || (operation !== 'DISABLE' && operation !== 'CREATE'),
    preferredHost: route.language === language && preferredHost !== undefined ? preferredHost : route.preferredHost,
  }));
  const response = yield* write(acceptance, entry, 'change-storefront-language', {
    defaultLanguage: first.language,
    expectedRevision,
    language,
    languages,
    operation,
    reason,
    storefrontApplicationRef: applicationRef(client),
  });
  if (response.status !== 200) {
    return yield* new DeploymentStartupFailure({
      reason: `Registry ${operation} ${language} returned ${response.status} at revision ${expectedRevision}`,
    });
  }
  const { revision } = yield* Schema.decodeUnknownEffect(revisionSchema)(response.text).pipe(
    Effect.mapError(() => new DeploymentStartupFailure({ reason: 'Registry returned no language revision' })),
  );
  return revision;
});

export const provisionLanguages = Effect.fn('AcceptanceAddresses.provisionLanguages')(function* provisionLanguages(
  acceptance: Pick<AcceptanceWorld, 'world'>,
  entry: DeploymentEntry,
) {
  const { client, fixture } = entry;
  const [first] = fixture.languages;
  if (first === undefined) {
    return yield* new DeploymentStartupFailure({ reason: 'The fixture has no language' });
  }
  let expectedRevision = 1;
  for (const [index, { language }] of fixture.languages.entries()) {
    const partial = { client, fixture: { ...fixture, languages: fixture.languages.slice(0, index + 1) } };
    const created = yield* changeLanguage(acceptance, partial, expectedRevision, 'CREATE', language);
    expectedRevision = yield* changeLanguage(acceptance, partial, created, 'ENABLE', language);
  }
  const routing = {
    defaultLanguage: first.language,
    indexable: true,
    languages: routesOf(fixture).map((route) => ({ ...route, enabled: true })),
    siteScopes: fixture.hosts.map((host) => ({ host, pathPrefix: '/' })),
    variantParameter: 'variant',
  };
  const revised = yield* write(acceptance, entry, 'revise-storefront-application', {
    allowedChannels: [DEPLOYMENT_CHANNEL],
    allowedOrigins: STOREFRONT_ORIGINS,
    effectiveInterval: { effectiveFrom: DateTime.formatIso(yield* DateTime.now) },
    expectedRevision,
    lifecycle: 'ACTIVE',
    reason,
    routing: fixture.languages.length > 1 ? { ...routing, xDefaultLanguage: first.language } : routing,
    storefrontApplicationRef: applicationRef(client),
  });
  if (revised.status !== 200) {
    return yield* new DeploymentStartupFailure({
      reason: `Registry routing revision returned ${revised.status}`,
    });
  }
  return yield* Effect.void;
});

export const provisionAddresses = Effect.fn('AcceptanceAddresses.provision')(function* provisionAddresses(
  acceptance: AcceptanceWorld,
  entry: DeploymentEntry,
  revisions: Map<string, number>,
) {
  const { fixture, identity } = entry;
  for (const host of fixture.hosts) {
    const claimed = yield* write(acceptance, entry, 'claim-storefront-host', {
      host,
      reason,
      storefrontAppId: fixture.appId,
      storefrontApplicationId: identity.applicationUuid,
    });
    if (claimed.status !== 200) {
      return yield* new DeploymentStartupFailure({ reason: `Registry host claim returned ${claimed.status}` });
    }
  }
  yield* provisionLanguages(acceptance, entry);
  for (const [purpose, reader] of [
    ['SEARCH', entry.client.search],
    ['PUBLICATION', entry.client.publication],
  ] as const) {
    if (reader !== undefined) {
      const granted = yield* write(acceptance, entry, 'manage-storefront-reader', {
        application: commandScopeOf(entry).application,
        expectedRevision: 0,
        operation: 'GRANT',
        purpose,
        readerPrincipalId: reader.principalId,
        reason,
      });
      if (granted.status !== 200) {
        return yield* new DeploymentStartupFailure({ reason: `Registry reader grant returned ${granted.status}` });
      }
    }
  }
  const pages = pagesOf(acceptance, entry);
  const textPages = textPagesOf(entry);
  const published = yield* publishCommands(acceptance, entry, revisions, [
    ...commandsOf(entry, pages),
    ...textCommandsOf(acceptance, entry, textPages),
  ]);
  if (published.code !== 0) {
    return yield* new DeploymentStartupFailure({
      reason: `Registry address setup failed for ${fixture.id}: ${published.output.tail()}`,
    });
  }
  return { pages, textPages } satisfies DeploymentAddresses;
});
