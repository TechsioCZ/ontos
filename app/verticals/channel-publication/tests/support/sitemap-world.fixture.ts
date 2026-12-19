import type { DateTime } from 'effect';
import { Effect, Layer, Match, Predicate, Schema } from 'effect';

import { LanguageTagSchema, PublicHttpsUrlSchema } from '../../src/domain/identifiers.ts';
import { RouteTargetSchema, itemIdentityKey } from '../../src/domain/items.ts';
import type { RouteTarget } from '../../src/domain/items.ts';
import type { ContentSelectionPort } from '../../src/ports/content-selection.ts';
import type { DisclosurePort } from '../../src/ports/disclosure.ts';
import { OpaqueCursorSchema } from '../../src/ports/outcomes.ts';
import type { CompletenessEvidenceSchema, OwnerEvidence, pageOutcome } from '../../src/ports/outcomes.ts';
import type { SiteScopesPort } from '../../src/ports/site-scopes.ts';
import { SitemapChangePort } from '../../src/sitemap/change-evidence.ts';
import { SitemapContentReadPort } from '../../src/sitemap/content-read.ts';
import { SitemapLocationPort } from '../../src/sitemap/location.ts';
import { testEvidence, testOwnerPorts } from './owner-ports.fixture.ts';

/*
 * The test owners of a sitemap (#1726 to #1728): one in-memory world that answers the Storefront Addresses, Content and
 * disclosure ports the way their owners would, so a scenario states facts and the build reads them. Nothing here is a
 * production owner; every result obtained from it is a D27-layer proof and never an integrated PASS.
 */

/** A value the owner schema would otherwise brand; the fixture states facts, the ports under test check them. */
const unbranded = Schema.decodeUnknownSync(Schema.Any);

export const language = (tag: string) => LanguageTagSchema.make(tag);

export const uuid = (n: number) => `aaaaaaaa-aaaa-4aaa-8aaa-${n.toString(16).padStart(12, '0')}`;

export const homepage = Schema.decodeUnknownSync(RouteTargetSchema)({ _tag: 'HomepageRoute' });
export const product = (n: number): RouteTarget =>
  Schema.decodeUnknownSync(RouteTargetSchema)({ _tag: 'ProductRoute', productId: uuid(n) });
export const category = (n: number): RouteTarget =>
  Schema.decodeUnknownSync(RouteTargetSchema)({ _tag: 'ProductCategoryRoute', categoryId: uuid(n) });
type ContentScopeInput = Extract<typeof RouteTargetSchema.Encoded, { readonly _tag: 'ContentRoute' }>['scope'];

export const contentPage = (n: number, pageUse = 'terms', scope?: ContentScopeInput): RouteTarget =>
  Schema.decodeUnknownSync(RouteTargetSchema)({
    _tag: 'ContentRoute',
    contentId: uuid(n),
    pageUse,
    scope: scope ?? { _tag: 'TenantContentScope' },
  });

/** The kind of a route target, for a test that states what it expects. */
export const routeKind = (route: RouteTarget): string =>
  Match.value(route).pipe(
    Match.tag('HomepageRoute', () => 'homepage'),
    Match.tag('ProductRoute', () => 'product'),
    Match.tag('ProductCategoryRoute', () => 'category'),
    Match.tag('ContentRoute', () => 'content'),
    Match.exhaustive,
  );

export const keyOf = (route: RouteTarget, tag: string): string =>
  itemIdentityKey({ _tag: 'RouteItem', language: language(tag), route });

export interface WorldAddress {
  readonly language: string;
  readonly revision?: number;
  readonly route: RouteTarget;
  readonly url: string;
}

export interface SitemapWorld {
  /** Candidates whose address the owner confirms is not public, with the reason. */
  readonly absent?: ReadonlyMap<string, 'NOT_ELIGIBLE' | 'NOT_FOUND' | 'NOT_PUBLIC'>;
  /** Candidates (by key) whose address is confirmed absent by an owner that is not the owner of addresses. */
  readonly absentBy?: ReadonlyMap<string, OwnerEvidence['owner']>;
  /** What the owner answers for one candidate when it is asked for its current address. Defaults to the inventory. */
  readonly addresses?: readonly WorldAddress[];
  /** What the owner's published Content set says, and whether it states that set complete. */
  readonly content?: readonly { readonly language: string; readonly route: RouteTarget }[];
  readonly contentCompleteness?: 'complete' | 'not-established';
  /** The owner whose evidence the Content set's completeness statement carries, when it is not Content. */
  readonly contentCompletenessBy?: OwnerEvidence['owner'];
  /**
   * What the owner's published Read of a Content page (by key) answers when it is not a success: the page is not
   * published, the Read could not be done, the context is refused, or another owner answered.
   */
  readonly contentRead?: ReadonlyMap<string, 'absent' | 'another-owner' | 'down' | 'refused'>;
  /** Route targets (by key) whose disclosure is not given; a missing key is `Absent`, `down` is an outage. */
  readonly disclosed?: ReadonlySet<string>;
  /** Route targets (by key) whose disclosure answer, given or refused, carries the evidence of another owner. */
  readonly disclosureBy?: ReadonlyMap<string, OwnerEvidence['owner']>;
  readonly disclosureDown?: ReadonlySet<string>;
  /** The address inventory the owner lists. */
  readonly inventory?: readonly WorldAddress[];
  readonly inventoryCompleteness?: 'complete' | 'not-established';
  /** The owner whose evidence the inventory's completeness statement carries, when it is not Storefront Addresses. */
  readonly inventoryCompletenessBy?: OwnerEvidence['owner'];
  /** How the inventory traversal ends when it cannot be finished. */
  readonly inventoryTraversal?: 'down' | 'incomplete-after-first' | 'refused';
  /** An owner that answers the address question wrongly: for another route target, another language, or as another owner. */
  readonly lies?: ReadonlyMap<
    string,
    { readonly language?: string; readonly owner?: OwnerEvidence['owner']; readonly route?: RouteTarget }
  >;
  readonly pageSize?: number;
  readonly scopes?:
    | 'down'
    | 'refused'
    | readonly {
        readonly host: string;
        readonly languages: readonly string[];
        readonly pathPrefix: string;
        readonly ungrantedLanguages?: readonly [string, ...string[]];
      }[];
}

export const evidenceOf = (owner: OwnerEvidence['owner'], reference?: string): OwnerEvidence =>
  reference === undefined ? testEvidence(owner) : { ...testEvidence(owner), reference };

const cursorOf = (n: number) => OpaqueCursorSchema.make(`page-${String(n)}`);

const addressValue = (item: WorldAddress) => ({
  language: language(item.language),
  revision: unbranded(item.revision ?? 1),
  route: item.route,
  url: PublicHttpsUrlSchema.make(item.url),
});

const DEFAULT_SCOPES = [{ host: 'obchod.cz', languages: ['cs'], pathPrefix: '/' }] as const;

type Page<A> = Schema.Schema.Type<ReturnType<typeof pageOutcome<Schema.Schema<A>>>>;

const completenessOf = (
  completeness: 'complete' | 'not-established',
  owner: OwnerEvidence['owner'],
  tag: string,
): typeof CompletenessEvidenceSchema.Type =>
  completeness === 'complete'
    ? { _tag: 'SetComplete', evidence: evidenceOf(owner, `${tag}-complete`) }
    : { _tag: 'SetNotEstablished' };

/** A traversal whose completeness statement is the evidence of another owner than the one listing. */
const completenessBy = <A>(claimedBy: OwnerEvidence['owner'] | undefined, page: Page<A>, tag: string): Page<A> =>
  claimedBy !== undefined &&
  Predicate.isTagged(page, 'FinalPage') &&
  Predicate.isTagged(page.completeness, 'SetComplete')
    ? { ...page, completeness: { _tag: 'SetComplete', evidence: evidenceOf(claimedBy, `${tag}-complete`) } }
    : page;

/** A page of a list: `MorePages` until the last, which says what the owner says about completeness. */
const pageOf = <A>(
  items: readonly A[],
  cursor: string | undefined,
  pageSize: number | undefined,
  owner: OwnerEvidence['owner'],
  completeness: 'complete' | 'not-established',
  tag: string,
): Page<A> => {
  const from = cursor === undefined ? 0 : Number(cursor.slice('page-'.length));
  const size = pageSize ?? Math.max(items.length, 1);
  const slice = items.slice(from, from + size);
  const evidence = evidenceOf(owner, `${tag}-${String(from)}`);
  if (from + size < items.length) {
    return { _tag: 'MorePages', evidence, items: slice, next: cursorOf(from + size) };
  }
  return { _tag: 'FinalPage', completeness: completenessOf(completeness, owner, tag), evidence, items: slice };
};

/**
 * The owner's published Read of Content pages: a page succeeds unless the world says otherwise. The Read is asked only for
 * pages the Content set lists, so a world that states no failure is a Content owner whose every published page reads.
 */
export const sitemapContentReadPort = (world: SitemapWorld) =>
  Layer.succeed(SitemapContentReadPort, {
    publishedRead: (_application, _channel, route, tag) => {
      const key = keyOf(route, tag);
      const failure = world.contentRead?.get(key);
      const evidence = evidenceOf(failure === 'another-owner' ? 'PRICING' : 'CONTENT', `read-${key}`);
      return Effect.succeed(
        Match.value(failure).pipe(
          Match.when('absent', () => ({ _tag: 'Absent', evidence, reason: 'NOT_PUBLIC' }) as const),
          Match.when('down', () => ({ _tag: 'Unverifiable', reason: 'OWNER_UNAVAILABLE' }) as const),
          Match.when('refused', () => ({ _tag: 'OwnerRefused', evidence, reason: 'NOT_PERMITTED' }) as const),
          Match.orElse(() => ({ _tag: 'Usable', evidence, value: 'READABLE' }) as const),
        ),
      );
    },
  });

const neverRead = () => Effect.die('a sitemap never reads the Catalog sellable list');
const neverSignalled = () => Effect.die('a change signal is a reason to read again, never a date');

/** The owner ports of one world. Every port the world does not describe answers an outage, as an owner that is down would. */
export const sitemapWorldPorts = (
  world: SitemapWorld = {},
): Layer.Layer<SiteScopesPort | ContentSelectionPort | DisclosurePort | SitemapContentReadPort> => {
  const inventory = world.inventory ?? [];
  const addresses = world.addresses ?? inventory;
  const lookup = new Map(addresses.map((item) => [keyOf(item.route, item.language), item]));
  const down = { _tag: 'Unverifiable', reason: 'OWNER_UNAVAILABLE' } as const;
  return Layer.merge(
    sitemapContentReadPort(world),
    testOwnerPorts({
      // Neither a Product list, an offer nor a change signal is a sitemap input: addresses, Content, disclosure and owner dates only.
      catalog: { describeSelection: neverRead, sellableSelections: neverRead },
      changes: { changesSince: neverSignalled },
      content: {
        publishedContent: (_application, _channel, cursor) =>
          Effect.succeed(
            completenessBy(
              world.contentCompletenessBy,
              pageOf(
                (world.content ?? []).map((page) => ({ language: language(page.language), route: page.route })),
                cursor,
                world.pageSize,
                'CONTENT',
                world.contentCompleteness ?? 'complete',
                'content',
              ),
              'content',
            ),
          ),
      },
      disclosure: {
        discloseRoute: (_context, tag, route) => {
          const key = keyOf(route, tag);
          if (world.disclosureDown?.has(key) === true) {
            return Effect.succeed(down);
          }
          const owner = world.disclosureBy?.get(key) ?? 'ASSORTMENT';
          return Effect.succeed(
            world.disclosed?.has(key) === true
              ? ({ _tag: 'Usable', evidence: evidenceOf(owner, `disclosure-${key}`), value: 'DISCLOSED' } as const)
              : ({ _tag: 'Absent', evidence: evidenceOf(owner, `disclosure-${key}`), reason: 'NOT_PUBLIC' } as const),
          );
        },
      },
      siteScopes: {
        addressInventory: (_application, _scope, cursor) => {
          if (world.inventoryTraversal === 'down') {
            return Effect.succeed(down);
          }
          if (world.inventoryTraversal === 'refused') {
            return Effect.succeed({
              _tag: 'OwnerRefused',
              evidence: evidenceOf('STOREFRONT_ADDRESSES'),
              reason: 'NOT_PERMITTED',
            } as const);
          }
          if (world.inventoryTraversal === 'incomplete-after-first' && cursor !== undefined) {
            return Effect.succeed({
              _tag: 'IncompleteTraversal',
              evidence: evidenceOf('STOREFRONT_ADDRESSES'),
              reason: 'CURSOR_EXPIRED',
            } as const);
          }
          return Effect.succeed(
            completenessBy(
              world.inventoryCompletenessBy,
              pageOf(
                inventory.map(addressValue),
                cursor,
                world.pageSize,
                'STOREFRONT_ADDRESSES',
                world.inventoryCompleteness ?? 'complete',
                'inventory',
              ),
              'inventory',
            ),
          );
        },
        canonicalAddress: (_application, route, tag) => {
          const key = keyOf(route, tag);
          const reason = world.absent?.get(key);
          if (reason !== undefined) {
            return Effect.succeed({
              _tag: 'Absent',
              evidence: evidenceOf(world.absentBy?.get(key) ?? 'STOREFRONT_ADDRESSES', `absent-${key}`),
              reason,
            } as const);
          }
          const found = lookup.get(key);
          const lie = world.lies?.get(key);
          return Effect.succeed(
            found === undefined
              ? ({
                  _tag: 'Absent',
                  evidence: evidenceOf('STOREFRONT_ADDRESSES', `absent-${key}`),
                  reason: 'NOT_FOUND',
                } as const)
              : ({
                  _tag: 'Usable',
                  evidence: evidenceOf(lie?.owner ?? 'STOREFRONT_ADDRESSES', `resolve-${key}`),
                  value: addressValue({ ...found, ...lie }),
                } as const),
          );
        },
        siteScopes: () => {
          if (world.scopes === 'down') {
            return Effect.succeed(down);
          }
          if (world.scopes === 'refused') {
            return Effect.succeed({
              _tag: 'OwnerRefused',
              evidence: evidenceOf('STOREFRONT_ADDRESSES'),
              reason: 'APPLICATION_RETIRED',
            } as const);
          }
          const scopes = world.scopes ?? DEFAULT_SCOPES;
          return Effect.succeed({
            _tag: 'Usable',
            evidence: evidenceOf('STOREFRONT_ADDRESSES', 'scopes'),
            value: scopes.map((scope) => ({
              ...scope,
              host: unbranded(scope.host),
              languages: unbranded(scope.languages),
              pathPrefix: unbranded(scope.pathPrefix),
            })),
          } as const);
        },
      },
    }),
  );
};

/** What an owner states about the last significant change of one representation. Mistakes are on purpose. */
export interface WorldChange {
  readonly kind?: string;
  readonly language?: string;
  readonly modifiedAt: DateTime.Utc;
  readonly observedAt?: DateTime.Utc;
  readonly precision?: 'DATE' | 'DATETIME';
  readonly route?: RouteTarget;
  /** The bound the owner gives for how long its statement holds. */
  readonly validUntil?: DateTime.Utc;
}

/** The owner of the page change dates: a statement per representation key, silence for the others, or an outage. */
export const sitemapChangePort = (changes: ReadonlyMap<string, WorldChange> | 'down' | 'refused' = new Map()) =>
  Layer.succeed(SitemapChangePort, {
    lastSignificantChange: (_application, route, tag) => {
      if (changes === 'down') {
        return Effect.succeed({ _tag: 'Unverifiable', reason: 'OWNER_UNAVAILABLE' } as const);
      }
      if (changes === 'refused') {
        return Effect.succeed({
          _tag: 'OwnerRefused',
          evidence: evidenceOf('STOREFRONT_ADDRESSES', 'change-refused'),
          reason: 'NOT_PERMITTED',
        } as const);
      }
      const key = keyOf(route, tag);
      const stated = changes.get(key);
      const base = evidenceOf('STOREFRONT_ADDRESSES', `change-${key}`);
      const evidence = { ...base, observedAt: stated?.observedAt ?? base.observedAt };
      if (stated?.validUntil !== undefined) {
        evidence.validUntil = stated.validUntil;
      }
      return Effect.succeed(
        stated === undefined
          ? ({ _tag: 'Absent', evidence, reason: 'NOT_FOUND' } as const)
          : ({
              _tag: 'Usable',
              evidence,
              value: unbranded({
                kind: stated.kind ?? 'PUBLIC_TEXT',
                language: stated.language ?? tag,
                modifiedAt: stated.modifiedAt,
                precision: stated.precision ?? 'DATETIME',
                route: stated.route ?? route,
              }),
            } as const),
      );
    },
  });

const locationOf = (outcome: Effect.Success<ReturnType<(typeof SitemapLocationPort)['Service']['publicPartBase']>>) =>
  Layer.succeed(SitemapLocationPort, { publicPartBase: () => Effect.succeed(outcome) });

/**
 * The owner of the public location of the parts: the directory they are served from. The default is the root of the test
 * host, where a part `p1.xml` is served at `https://obchod.cz/p1.xml`.
 */
export const sitemapLocationPort = (
  partBase = 'https://obchod.cz/',
  owner: OwnerEvidence['owner'] = 'STOREFRONT_ADDRESSES',
) =>
  locationOf({
    _tag: 'Usable',
    evidence: evidenceOf(owner, 'part-location'),
    value: unbranded(partBase),
  });

/** The owner of the part location is down. */
export const sitemapLocationDown = locationOf({ _tag: 'Unverifiable', reason: 'OWNER_UNAVAILABLE' });

/** The owner of the part location refuses the context. */
export const sitemapLocationRefused = locationOf({
  _tag: 'OwnerRefused',
  evidence: evidenceOf('STOREFRONT_ADDRESSES', 'part-location'),
  reason: 'NOT_PERMITTED',
});
