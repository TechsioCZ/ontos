import { Schema } from 'effect';

import type { OwnerKey } from '../domain/context.ts';
import type { PublicationOutput } from '../domain/outputs.ts';

/*
 * The owner contract matrix (#1722, DEV-01): for every input Channel Publication reads, which owner operation exists
 * today, in which version, who may call it, how it states completeness and invalidation, what is still missing and which
 * owner issue carries it. It records what the code declares, never what a runtime proved. A row names Channel
 * Publication as a caller only where the owner's own declaration does; every other row stays `BLOCKED_UPSTREAM` for
 * Channel Publication until the owner delivers. D27 maintains the table in `docs/architecture/CHANNEL_PUBLICATION_GAPS.md` by hand.
 * The declaration tests do not compare the Markdown.
 */

/**
 * Whether a Channel Publication adapter exists. `GOVERNED_ADAPTER_BOUND` is an adapter production binds because the
 * owner admits Channel Publication.
 */
const AdapterStateSchema = Schema.Literals(['GOVERNED_ADAPTER_BOUND', 'UNAVAILABLE_NAMING_OWNER']);
type AdapterState = typeof AdapterStateSchema.Type;

export interface ContractRow {
  readonly adapter: AdapterState;
  /** Who may call the operation on `main`, and whether Channel Publication is among them. */
  readonly caller: string;
  /** The completeness the owner can state, or none. */
  readonly completeness: string;
  /**
   * Present only where the owner's published contract forbids a held copy after any failure of its read until a read
   * confirms it (D23 Content). `src/eligibility/continuity.ts` reads the rule from here, so there is one source.
   */
  readonly heldCopyAfterFailure?: true;
  /** The input in business words. */
  readonly input: string;
  /** What tells Channel Publication to read again, or none. */
  readonly invalidation: string;
  /** Stable key of the row; the rendered table and the tests name it. */
  readonly key: string;
  /** What the owner still has to deliver; never a Channel Publication substitute. */
  readonly missingContract: string;
  /** Entrypoint of the owner operation on `main`, or the statement that there is none. */
  readonly operation: string;
  readonly outputsBlocked: readonly PublicationOutput[];
  /** `PRIVACY` states rules about this module's own records and is never evidence of an item. */
  readonly owner: OwnerKey | 'PRIVACY';
  readonly ownerIssue: string;
  /** The Channel Publication ports that ask this owner. */
  readonly ports: readonly [string, ...string[]];
  readonly version: string;
}

const FEEDS = ['GOOGLE_MERCHANT', 'HEUREKA', 'ZBOZI'] as const;
const ALL = ['SITEMAP', ...FEEDS] as const;
export const OWNER_CONTRACT_MATRIX: readonly ContractRow[] = [
  {
    adapter: 'GOVERNED_ADAPTER_BOUND',
    caller:
      'channel-publication under the registered commerce.storefront-registry.address-reader workload and a live PUBLICATION grant for the exact Tenant and application; an operator relay retains the operator rights',
    completeness:
      'INVENTORY COMPLETE, including confirmed zero, only at stable address and profile revisions; reservations are candidates and never public-disclosure evidence',
    input: 'Site scopes, language confirmation, canonical address and address inventory',
    invalidation:
      'A bounded PROFILE poll compares application-scoped address and profile revisions and claimed hosts; any difference invalidates the whole application. Every build rereads current facts; no event silence proves eligibility',
    key: 'SITE_SCOPES_ADDRESSES',
    missingContract:
      'Real joint publication, withdrawal and restore evidence remains unverified. The profile-poll position is not an owner change journal or inventory completeness proof',
    operation:
      'commerce.storefront-registry.api.storefront-addresses (POST /reads/storefront-addresses; PROFILE, TARGET and INVENTORY)',
    outputsBlocked: ALL,
    owner: 'STOREFRONT_ADDRESSES',
    ownerIssue: 'D25 and D27, issue 2244 sections 3.F and 6',
    ports: ['SiteScopesPort'],
    version: '1',
  },
  {
    adapter: 'UNAVAILABLE_NAMING_OWNER',
    caller:
      'No admitted caller for an exact offer URL; the current Registry Read exposes reservations and Variant links, not the complete offer intent',
    completeness: 'No exact offer URL attestation for quantity, Unit, package, Market and seller',
    input: 'Exact offer link and anonymous page agreement',
    invalidation: 'No exact offer URL contract or corresponding currentness evidence',
    key: 'EXACT_OFFER_ADDRESS',
    missingContract:
      'The reference Storefront takes an anonymous Variant quantity from a header or defaults to one. Neither establishes the full selection from the URL. Registry, D24, D27 and the product owner must agree on supported offers and exact navigation.',
    operation: 'No exact offer URL operation in the current Registry contract',
    outputsBlocked: FEEDS,
    owner: 'STOREFRONT_ADDRESSES',
    ownerIssue: 'D25 and D27, issue 2244 section 3.I; issue 1745',
    ports: ['SiteScopesPort'],
    version: 'none',
  },
  {
    adapter: 'GOVERNED_ADAPTER_BOUND',
    caller:
      'commerce.storefront-registry.api.current-storefront-application: assortment, commerce-market-catalog, commerce-customer-context, commerce-storefront-api, content (storefront client workload), channel-publication (workload commerce.channel-publication.owner-reads)',
    completeness: 'A point read of one application and Channel; no list for workloads',
    input: 'Application, Channel and public audience',
    invalidation: 'None: no change signal',
    key: 'STOREFRONT_REGISTRY',
    missingContract: 'A change signal for application or Channel changes',
    operation:
      'commerce.storefront-registry.api.current-storefront-application (POST /reads/current-storefront-application)',
    outputsBlocked: ALL,
    owner: 'STOREFRONT_REGISTRY',
    ownerIssue: 'Storefront Registry (no dedicated open issue); D25 issue 1568 for host and language',
    ports: ['StorefrontContextPort'],
    version: '1',
  },
  {
    adapter: 'GOVERNED_ADAPTER_BOUND',
    caller:
      'commerce.market-catalog.api.resolve-commerce-market: assortment, commerce-customer-context, channel-publication (workload commerce.channel-publication.owner-reads, also for which seller and Market pairs a Storefront and Channel serve to anyone); commerce.market-catalog.api.current-market-catalog: pricing, assortment (workload commerce.market-catalog.source-read, not reused)',
    completeness: 'The resolve read states its own completeness evidence; the catalog read lists Markets',
    input: 'Commerce Market and selling legal entity of the commercial scope',
    invalidation:
      'Outbox topics for Market and storefront-association changes exist; none is delivered to Channel Publication',
    key: 'MARKET_CATALOG',
    missingContract:
      'An owner statement of the offering currency of a Market; delivery of the Market change topics to Channel Publication',
    operation:
      'commerce.market-catalog.api.resolve-commerce-market, commerce.market-catalog.api.current-market-catalog',
    outputsBlocked: FEEDS,
    owner: 'COMMERCE_MARKET_CATALOG',
    ownerIssue: 'Market Catalog (no open issue found); issue 895 for the public context',
    ports: ['StorefrontContextPort', 'DisclosurePort'],
    version: '1',
  },
  {
    adapter: 'GOVERNED_ADAPTER_BOUND',
    caller:
      'commerce.catalog.api.catalog-publication-source: channel-publication (workload commerce.channel-publication.owner-reads, or the person who configures a feed under that person’s own rights); the other Catalog reads are not open to it',
    completeness:
      'A list traversal at one unchanged basis holds every Selection the Catalog confirms sellable and names the candidates it could not judge; a configured Selection is described when named and never enumerated; the `quantity` kind states the Unit facts of one named Selection',
    input: 'Sellable Catalog Selections of a Product, identifiers, parameters',
    invalidation:
      'The `changes` kind states whether anything it answers from moved since a kept position; it is taken in for the Tenant inside a claimed delivery, and a move revalidates the whole application',
    key: 'CATALOG_OFFERS',
    missingContract:
      'Stability across Unit code changes is open. Catalog supplies unitId and unitRuleRevision. D27 keys quantity by amount and Unit code. A label change alone preserves identity.',
    operation: 'commerce.catalog.api.catalog-publication-source (POST /reads/catalog-publication-source)',
    outputsBlocked: FEEDS,
    owner: 'CATALOG',
    ownerIssue: 'Catalog issue 398, issue 451, issue 475 (closed, read-only); issue 874 for the meaning of a Selection',
    ports: ['CatalogOffersPort', 'ChangeSignalsPort', 'MinimumQuantityPort'],
    version: '1',
  },
  {
    adapter: 'GOVERNED_ADAPTER_BOUND',
    caller:
      'commerce.content.api.published-content, published-content-set and content-changes: commerce-storefront-api (storefront client workload, Tenant context), channel-publication (workload commerce.channel-publication.owner-reads, for the build of one publication); staff otherwise',
    completeness:
      '`published-content-set`: `completeness` on the last page of an unchanged, uncut traversal, only for the declared Content scope; for a Storefront context bounded by `nextApplicabilityBoundary`',
    heldCopyAfterFailure: true,
    input:
      'Published Content by use, scope and language, including `product-feed-description` for a standalone Variant in a Storefront. Wording approval remains open under #2368.',
    invalidation:
      '`content-changes` feed after a kept position (selection, publication, reference-binding, external-domain changes), taken in per scope inside a claimed delivery; four outbox topics exist and none is delivered to Channel Publication',
    key: 'CONTENT',
    missingContract:
      'A statement of the last significant public change of a page (lastmod); delivery of the Content change topics to Channel Publication',
    operation:
      'commerce.content.api.published-content, commerce.content.api.published-content-set, commerce.content.api.content-changes',
    outputsBlocked: ALL,
    owner: 'CONTENT',
    ownerIssue: 'D23 issue 1460, issue 2230, issue 2231 (open)',
    ports: ['ContentSelectionPort', 'OfferTextPort', 'ChangeSignalsPort'],
    version: '1',
  },
  {
    adapter: 'GOVERNED_ADAPTER_BOUND',
    caller:
      'commerce.assortment.api.publication-disclosure: channel-publication (workload commerce.channel-publication.owner-reads, Tenant context); the storefront visibility and listing reads are not open to it',
    completeness:
      'Every asked Product or category is answered over the SHARED rules of every named selling company; there is no list of the visible set, so each candidate is asked',
    input: 'Public disclosure of a Product or category, B2C and public B2B',
    invalidation:
      'The `changes` kind states whether a rule was written, started or ended since a kept position; it is taken in for the Tenant inside a claimed delivery, and a move revalidates the whole application',
    key: 'DISCLOSURE',
    missingContract:
      'Public B2B scope and joint acceptance remain open. D27 deduplicates Products in batches of up to 50 and falls back to individual reads. It asks for one Category at a time.',
    operation: 'commerce.assortment.api.publication-disclosure (POST /reads/publication-disclosure)',
    outputsBlocked: ALL,
    owner: 'ASSORTMENT',
    ownerIssue: 'Assortment issue 700, issue 701 (closed, read-only); issue 1722, issue 1745',
    ports: ['DisclosurePort', 'ChangeSignalsPort'],
    version: '1',
  },
  {
    adapter: 'GOVERNED_ADAPTER_BOUND',
    caller:
      'commerce.catalog.api.catalog-publication-source (kind media): channel-publication; Catalog asks core.media.api.asset-public-use in-process',
    completeness:
      'A point answer: the assigned media of one Selection and which of them a current public-use grant names for the offer’s Storefront Application (its own grant, or one for every application)',
    input: 'Public image address',
    invalidation:
      'A grant or revocation moves Core Media’s public-use revision, which the Catalog carries in its `changes` answer; a revoked address answers not found at once',
    key: 'PUBLIC_MEDIA',
    missingContract: 'None',
    operation:
      'core.media.api.asset-public-use (in-process), GET /core/media/public/:publicId (anonymous, the image bytes)',
    outputsBlocked: FEEDS,
    owner: 'CORE_MEDIA',
    ownerIssue: 'issue 1722, issue 1730 (Catalog and Core Media parts delivered by D27)',
    ports: ['PublicMediaPort'],
    version: '1',
  },
  {
    adapter: 'GOVERNED_ADAPTER_BOUND',
    caller:
      'commerce.customer-context.api.public-minimum-quantity: channel-publication (workload commerce.channel-publication.owner-reads, within the selling company); the commerce-quantity-resolution read stays with staff',
    completeness:
      'A point answer for one Selection, Unit and selling scope under the SHARED quantity rules alone; a rule for an assigned profile never answers',
    input: 'Smallest permitted Quantity of a Selection and Unit in a public context',
    invalidation:
      'Outbox topics for quantity rule and assignment changes; none is delivered to Channel Publication, so a change reaches a feed at its next build',
    key: 'MINIMUM_QUANTITY',
    missingContract: 'A change signal for quantity rule changes',
    operation: 'commerce.customer-context.api.public-minimum-quantity (POST /reads/public-minimum-quantity)',
    outputsBlocked: FEEDS,
    owner: 'COMMERCE_CUSTOMER_CONTEXT',
    ownerIssue: 'Customer Context issue 333 (closed, read-only); issue 1722, issue 1731',
    ports: ['MinimumQuantityPort'],
    version: '1',
  },
  {
    adapter: 'GOVERNED_ADAPTER_BOUND',
    caller:
      'all three: channel-publication (workload commerce.channel-publication.owner-reads; price and gross amount within the selling company, the category for the Tenant) and commerce-storefront-api; commerce.pricing.api.current-pricing-decision stays the price of a buyer',
    completeness:
      'A point answer for one Variant sold on its own, or one whole pack of it at one content revision, with Unit, Quantity and selling scope: the ungrouped Price, the reached Quantity Tier and fixed fees per line, in CZK, for an ordinary Czech domestic sale',
    input: 'VAT-inclusive public price of an offer without a purchase',
    invalidation:
      'None: Pricing and Tax publish no events, so a change reaches a feed at its next build; owner boundaries bound an answer',
    key: 'PUBLIC_PRICE',
    missingContract:
      'A price of a set, a configuration or a pack the Catalog states no meaning for, a nonzero fee per unit, a reduction of a Quantity Tier or fee (only a Price Revision is declared), the reference price where history of the price, tax category, VAT regime or Tax Rule does not cover the 30 days before the start, the legal reading of the 30-day rule (not verified), another currency or jurisdiction, and price and tax change signals',
    operation:
      'commerce.pricing.api.public-offer-price (POST /reads/public-offer-price), commerce.tax.api.public-gross-price (POST /reads/public-gross-price), commerce.catalog.api.catalog-tax-category (POST /reads/catalog-tax-category)',
    outputsBlocked: FEEDS,
    owner: 'PRICING',
    ownerIssue:
      'Pricing issue 895, issue 2232 (open); Tax issue 907 (closed, read-only); issue 1722, issue 1730, issue 1731',
    ports: ['PublicPricePort'],
    version: '1',
  },
  {
    adapter: 'GOVERNED_ADAPTER_BOUND',
    caller:
      'commerce.availability.api.publication-availability: channel-publication (workload commerce.channel-publication.owner-reads, within the selling company)',
    completeness: 'Per exact Selection, Quantity and publication context; no set',
    input: 'Current availability of the exact Selection',
    invalidation:
      'None: no availability or stock change events; a change reaches a feed at its next build, and owner clock boundaries bound an answer',
    key: 'AVAILABILITY',
    missingContract:
      'A selection meaning for a set or configured Selection (they stay INDETERMINATE), and a stock change signal. INDETERMINATE is never mapped to in or out of stock',
    operation: 'commerce.availability.api.publication-availability (POST /reads/publication-availability)',
    outputsBlocked: FEEDS,
    owner: 'AVAILABILITY',
    ownerIssue: 'Availability issue 874 (open); issue 1722, issue 1731',
    ports: ['AvailabilityPort'],
    version: '1',
  },
  {
    adapter: 'GOVERNED_ADAPTER_BOUND',
    caller:
      'commerce.storefront-registry.api.storefront-dispatch-time: channel-publication (workload commerce.channel-publication.owner-reads, Tenant context, or the person who configures a feed under that person’s own rights)',
    completeness: 'A point read of one application, and of one Variant over it; no list',
    input: 'Public dispatch time and shipping offer',
    invalidation: 'None: no change signal, so a new statement reaches a feed at its next build',
    key: 'DISPATCH',
    missingContract:
      'A shipping offer (carrier, price, free-shipping limit) and a change signal; issue 343 resolves a delivery destination and is not a feed source',
    operation: 'commerce.storefront-registry.api.storefront-dispatch-time (POST /reads/storefront-dispatch-time)',
    outputsBlocked: FEEDS,
    owner: 'DISPATCH',
    ownerIssue: 'Dispatch time: issue 1731; shipping offer: E30 issue 2001 (planning only)',
    ports: ['DispatchPort'],
    version: '1',
  },
  {
    adapter: 'GOVERNED_ADAPTER_BOUND',
    caller:
      'privacy.core.api.retention-classification: channel-publication (workload privacy.core.retention-classification-check, held by the revision builder and by the publication integration); staff under their own rights',
    completeness: 'One answer per asked record category of one Legal Entity; no list',
    input: 'Approved Retention Rule of each record category this module keeps',
    invalidation: 'None: no change signal, so a new or ended rule shows at the next build',
    key: 'RETENTION_RULES',
    missingContract:
      'Identify the Controller and approved rule versions per category for the Tenant and output. Missing coverage of a POSSIBLE_REFERENCE category blocks an otherwise built output. Withdrawal remains possible.',
    operation: 'privacy.core.api.retention-classification (POST /reads/retention-classification)',
    outputsBlocked: ALL,
    owner: 'PRIVACY',
    ownerIssue: 'Rules: issues 586, 587 and 595',
    ports: ['RetentionRulesPort'],
    version: '1',
  },
];

/** The owners whose published contract forbids a held copy after a failure, read from the rows above and nowhere else. */
export const heldCopyOwners: ReadonlySet<OwnerKey> = new Set(
  OWNER_CONTRACT_MATRIX.flatMap((row) =>
    row.heldCopyAfterFailure === true && row.owner !== 'PRIVACY' ? [row.owner] : [],
  ),
);
