import { Effect, Match, Option, Predicate, Result } from 'effect';

import type { SitemapContext } from '../domain/context.ts';
import type { LanguageTag } from '../domain/identifiers.ts';
import { itemIdentityKey } from '../domain/items.ts';
import type { RouteTarget } from '../domain/items.ts';
import { publicLinkVerdict } from '../eligibility/public-links.ts';
import { ContentSelectionPort } from '../ports/content-selection.ts';
import { DisclosurePort, DisclosurePrefetch } from '../ports/disclosure.ts';
import type { OwnerEvidence } from '../ports/outcomes.ts';
import { SiteScopesPort } from '../ports/site-scopes.ts';
import { SitemapContentReadPort } from './content-read.ts';
import type { IneligibleCandidate, MissingCandidate, ResolvedCandidate, StopDiagnostics } from './judgement.ts';
import { contentScopeApplies, isWithinSiteArea } from './scope.ts';
import { SitemapStopped } from './stopped.ts';
import { traverse, uniqueEvidence } from './traversal.ts';

/*
 * Which canonical addresses a sitemap lists (#1726). D27 never builds, normalizes or repairs an address: the owner of the
 * Storefront Application states it, and D27 only decides whether it may be listed. Three things are kept apart for every
 * candidate and never turned into one another:
 *   - resolved: the owner's current, safe address for this route target in this language;
 *   - confirmed ineligible: the owner (or the approved scope) says there is nothing to list, and that is a fact;
 *   - missing evidence: nobody could say. This is no confirmed removal and no empty set, and it stops a complete claim.
 * The owner's inventory only proves which assignments exist. It is not the public use of one of them, and having read
 * its last page is not its statement that it is complete: that is the separate completeness evidence of the final page.
 */

type AddressService = typeof SiteScopesPort.Service;
type InventoryPage = Effect.Success<ReturnType<AddressService['addressInventory']>>;
type InventoryAddress = Extract<InventoryPage, { readonly _tag: 'FinalPage' }>['items'][number];
type SiteScope = Omit<Parameters<AddressService['addressInventory']>[1], 'channel'>;
type AddressOutcome = Effect.Success<ReturnType<AddressService['canonicalAddress']>>;
type PublicUrl = Extract<AddressOutcome, { readonly _tag: 'Usable' }>['value']['url'];
type AddressRevision = Extract<AddressOutcome, { readonly _tag: 'Usable' }>['value']['revision'];

/**
 * The most candidates one build holds. The build keeps every candidate, resolved item, rendered entry and the bytes it
 * re-reads at once, so the bound is memory, not the protocol: the test world measured about 360 MB of resident memory
 * at 50,000 addresses and about 660 MB at 120,000, the largest size measured, which is the bound. A set above it stops
 * the build; it is never cut short. Larger sets need parts that are streamed, which is a later design, not a bigger number.
 */
export const MAX_CANDIDATES = 120_000;

/** One route target in one actual language: the identity of a sitemap item. */
export interface SitemapCandidate {
  readonly key: string;
  readonly language: LanguageTag;
  readonly route: RouteTarget;
}

type Judgement = IneligibleCandidate | MissingCandidate | ResolvedCandidate;

export interface CandidateSelection {
  /** Whether every candidate and the owners' sets are proven. Anything else is not a complete eligible set. */
  readonly completeness: Option.Option<OwnerEvidence>;
  readonly evidence: readonly OwnerEvidence[];
  readonly ineligible: readonly IneligibleCandidate[];
  readonly languages: readonly LanguageTag[];
  readonly missing: readonly MissingCandidate[];
  /** The addresses that may be listed, ordered by address so the same facts always give the same file. */
  readonly resolved: readonly ResolvedCandidate[];
  /** What keeps the eligible set from being proven; empty exactly when `completeness` is present. */
  readonly shortfalls: readonly string[];
}

const candidateOf = (route: RouteTarget, language: LanguageTag): SitemapCandidate => ({
  key: itemIdentityKey({ _tag: 'RouteItem', language, route }),
  language,
  route,
});

const stop = (code: SitemapStopped['code'], reason: SitemapStopped['reason'], detail: string) =>
  new SitemapStopped({ code, detail, reason });

/** The approved scope of the target, as its owner states it now. A scope the owner does not list is not approved. */
const approvedScope = Effect.fn('Sitemap.approvedScope')(function* approvedScope(context: SitemapContext) {
  const addresses = yield* SiteScopesPort;
  const outcome = yield* addresses.siteScopes(context.application, context.channel);
  const { siteArea } = context;
  if (Predicate.isTagged(outcome, 'Usable')) {
    if (outcome.evidence.owner !== 'STOREFRONT_ADDRESSES') {
      return yield* stop(
        'OWNER_CONFLICT',
        'MANDATORY_FACT_UNVERIFIABLE',
        'the site scopes carry the evidence of another owner',
      );
    }
    const scope = outcome.value.find(
      ({ host, pathPrefix }) => host === siteArea.host && pathPrefix === siteArea.pathPrefix,
    );
    if (scope === undefined) {
      return yield* stop(
        'SCOPE_NOT_APPROVED',
        'CONTEXT_NOT_VERIFIED',
        'the owner does not list this site scope as approved',
      );
    }
    // A sitemap of some of the languages served there would drop the others' addresses as removals (#1726).
    return scope.ungrantedLanguages === undefined
      ? { evidence: outcome.evidence, scope }
      : yield* stop(
          'EVIDENCE_MISSING',
          'MANDATORY_FACT_UNVERIFIABLE',
          `the owner does not tell every language of the site scope (${scope.ungrantedLanguages.join(', ')})`,
        );
  }
  return yield* Match.value(outcome).pipe(
    Match.tag('Absent', ({ reason }) =>
      stop(
        'SCOPE_NOT_APPROVED',
        'CONTEXT_NOT_VERIFIED',
        `the owner has no site scopes for the application (${reason})`,
      ),
    ),
    Match.tag('OwnerRefused', ({ reason }) =>
      stop('OWNER_REFUSED', 'OWNER_REFUSED_CONTEXT', `the owner refused the site scopes (${reason})`),
    ),
    Match.tag('Unverifiable', ({ reason }) =>
      stop('EVIDENCE_MISSING', 'MANDATORY_FACT_UNVERIFIABLE', `the site scopes are unverifiable (${reason})`),
    ),
    Match.exhaustive,
  );
});

/** What the owner's inventory says about one candidate. A second statement at the same revision that differs is a conflict. */
interface InventoryClaim {
  readonly problem?: string;
  readonly revision: AddressRevision;
  readonly url: PublicUrl;
}

interface Entry {
  readonly candidate: SitemapCandidate;
  readonly claim?: InventoryClaim;
  /** The owners contradicted themselves or the request about this candidate. It is never listed and never dropped. */
  readonly problem?: string;
}

const claimOf = (item: InventoryAddress, siteArea: SitemapContext['siteArea'], earlier?: InventoryClaim) => {
  const claim: InventoryClaim = isWithinSiteArea(item.url, siteArea)
    ? { revision: item.revision, url: item.url }
    : {
        problem: 'the inventory lists an address outside the approved site scope',
        revision: item.revision,
        url: item.url,
      };
  if (earlier === undefined || item.revision > earlier.revision) {
    return claim;
  }
  if (item.revision === earlier.revision && (item.url !== earlier.url || earlier.problem !== undefined)) {
    return { ...earlier, problem: earlier.problem ?? 'the inventory lists two addresses at one revision' };
  }
  return earlier;
};

interface Basis {
  readonly completeness: Option.Option<OwnerEvidence>;
  readonly entries: readonly Entry[];
  readonly evidence: readonly OwnerEvidence[];
  readonly inventoryEstablished: boolean;
  readonly publishedEstablished: boolean;
  readonly publishedKeys: ReadonlySet<string>;
  readonly shortfalls: readonly string[];
}

/** The candidates of the target: every approved language of the homepage, the inventory's addresses and the published Content. */
const gatherCandidates = Effect.fn('Sitemap.gatherCandidates')(function* gatherCandidates(
  context: SitemapContext,
  scope: SiteScope,
  scopeEvidence: OwnerEvidence,
) {
  const addresses = yield* SiteScopesPort;
  const content = yield* ContentSelectionPort;
  const [inventory, published] = yield* Effect.all(
    [
      traverse('the address inventory', 'STOREFRONT_ADDRESSES', MAX_CANDIDATES, (cursor) =>
        addresses.addressInventory(context.application, { ...scope, channel: context.channel }, cursor),
      ),
      traverse('the published Content', 'CONTENT', MAX_CANDIDATES, (cursor) =>
        content.publishedContent(context.application, context.channel, cursor),
      ),
    ],
    { concurrency: 2 },
  );
  const entries = new Map<string, Entry>();
  const add = (entry: Entry) => entries.set(entry.candidate.key, { ...entries.get(entry.candidate.key), ...entry });
  for (const language of scope.languages) {
    add({ candidate: candidateOf({ _tag: 'HomepageRoute' }, language) });
  }
  const claims = new Map<string, InventoryClaim>();
  for (const item of inventory.items) {
    const candidate = candidateOf(item.route, item.language);
    const claim = claimOf(item, context.siteArea, claims.get(candidate.key));
    claims.set(candidate.key, claim);
    add({ candidate, claim });
  }
  const publishedKeys = new Set<string>();
  for (const page of published.items) {
    const candidate = candidateOf(page.route, page.language);
    if (Predicate.isTagged(page.route, 'ContentRoute')) {
      publishedKeys.add(candidate.key);
      add({ candidate });
    } else {
      add({ candidate, problem: 'the Content owner listed a route that is not Content' });
    }
  }
  const shortfalls = [inventory.shortfall, published.shortfall].flatMap((shortfall) =>
    Option.isSome(shortfall) ? [shortfall.value] : [],
  );
  const basis: Basis = {
    completeness: Option.isSome(published.completeness) ? inventory.completeness : Option.none(),
    entries: [...entries.values()],
    evidence: uniqueEvidence([scopeEvidence, ...inventory.evidence, ...published.evidence]),
    inventoryEstablished: Option.isSome(inventory.completeness),
    publishedEstablished: Option.isSome(published.completeness),
    publishedKeys,
    shortfalls,
  };
  return basis;
});

const ineligibleOf = (
  candidate: SitemapCandidate,
  reason: IneligibleCandidate['reason'],
  evidence: readonly OwnerEvidence[],
): IneligibleCandidate => ({ ...candidate, _tag: 'ConfirmedIneligible', evidence, reason });

const missingOf = (
  candidate: SitemapCandidate,
  reason: MissingCandidate['reason'],
  detail: string,
): MissingCandidate => ({
  ...candidate,
  _tag: 'MissingEvidence',
  detail,
  reason,
});

const refused = (what: string, reason: string) =>
  stop('OWNER_REFUSED', 'OWNER_REFUSED_CONTEXT', `${what}: the owner refused the context (${reason})`);

/** The owner's current address, taken exactly as stated and only after it proved to be the answer to this question. */
const resolveAddress = Effect.fn('Sitemap.resolveAddress')(function* resolveAddress(
  context: SitemapContext,
  entry: Entry,
  carried: readonly OwnerEvidence[],
  inventoryEstablished: boolean,
) {
  const addresses = yield* SiteScopesPort;
  const { candidate, claim } = entry;
  const outcome = yield* addresses.canonicalAddress(
    context.application,
    candidate.route,
    candidate.language,
    context.channel,
  );
  if (Predicate.isTagged(outcome, 'OwnerRefused')) {
    return yield* refused('the canonical address', outcome.reason);
  }
  if (Predicate.isTagged(outcome, 'Unverifiable')) {
    return missingOf(candidate, outcome.reason, 'the address is unverifiable');
  }
  if (Predicate.isTagged(outcome, 'Absent')) {
    // A confirmed absence is a fact only from the owner of addresses: another owner's "not public" proves nothing here.
    return outcome.evidence.owner === 'STOREFRONT_ADDRESSES'
      ? ineligibleOf(candidate, `ADDRESS_${outcome.reason}`, [...carried, outcome.evidence])
      : missingOf(candidate, 'OWNER_CONFLICT', 'the owner of addresses is not the owner that confirmed the absence');
  }
  const { evidence, value } = outcome;
  const answeredAsAsked =
    evidence.owner === 'STOREFRONT_ADDRESSES' && candidateOf(value.route, value.language).key === candidate.key;
  if (!answeredAsAsked) {
    return missingOf(candidate, 'OWNER_CONFLICT', 'the owner answered for another route target, language or owner');
  }
  if (!isWithinSiteArea(value.url, context.siteArea)) {
    // The route target lives under another preferred host or path: that is another target's item, not an error here.
    return ineligibleOf(candidate, 'OUTSIDE_SITE_SCOPE', [...carried, evidence]);
  }
  const link = publicLinkVerdict(value.url);
  if (Result.isFailure(link)) {
    // A fact about this address only: it is left out, and the other addresses of the site are not held back by it.
    return { ...ineligibleOf(candidate, 'ADDRESS_REFUSED', [...carried, evidence]), detail: link.failure };
  }
  // The homepage is the approved application root, not an assignment, so a complete inventory need not list it
  // (#1726: "homepage as the approved presentation root"). If it does list it, the claim is judged like any other.
  if (claim === undefined && inventoryEstablished && !Predicate.isTagged(candidate.route, 'HomepageRoute')) {
    return missingOf(
      candidate,
      'INVENTORY_DOES_NOT_COVER',
      'the owner states an address its complete inventory does not list',
    );
  }
  if (claim !== undefined && value.revision < claim.revision) {
    return missingOf(candidate, 'RESOLUTION_OLDER_THAN_INVENTORY', 'the resolution is older than the inventory entry');
  }
  if (claim !== undefined && value.revision === claim.revision && value.url !== claim.url) {
    return missingOf(
      candidate,
      'ADDRESS_CONFLICT',
      'the resolution and the inventory give two addresses at one revision',
    );
  }
  return {
    ...candidate,
    _tag: 'Resolved',
    addressRevision: value.revision,
    evidence: [...carried, evidence],
    url: value.url,
  } satisfies ResolvedCandidate;
});

/** A Content page the inventory calls published is listed only after the owner's own successful published Read of it. */
const readPublishedContent = Effect.fn('Sitemap.readPublishedContent')(function* readPublishedContent(
  context: SitemapContext,
  entry: Entry,
  basis: Basis,
) {
  const { candidate } = entry;
  const { route } = candidate;
  if (!Predicate.isTagged(route, 'ContentRoute')) {
    return missingOf(candidate, 'OWNER_CONFLICT', 'a Content read was asked for a route that is not Content');
  }
  const reads = yield* SitemapContentReadPort;
  const outcome = yield* reads.publishedRead(context.application, context.channel, route, candidate.language);
  if (Predicate.isTagged(outcome, 'OwnerRefused')) {
    return yield* refused('the published Content read', outcome.reason);
  }
  if (Predicate.isTagged(outcome, 'Unverifiable')) {
    return missingOf(candidate, outcome.reason, 'the published Content read is unverifiable');
  }
  if (outcome.evidence.owner !== 'CONTENT') {
    return missingOf(candidate, 'OWNER_CONFLICT', 'the published Content read carries the evidence of another owner');
  }
  if (!Predicate.isTagged(outcome, 'Usable')) {
    return ineligibleOf(candidate, 'CONTENT_NOT_PUBLISHED', [outcome.evidence]);
  }
  return yield* resolveAddress(context, entry, [outcome.evidence], basis.inventoryEstablished);
});

/** One candidate, from its approved language and its public use to its address. */
const judge = Effect.fn('Sitemap.judge')(function* judge(
  context: SitemapContext,
  basis: Basis,
  languages: readonly LanguageTag[],
  scopeEvidence: OwnerEvidence,
  entry: Entry,
) {
  const { candidate } = entry;
  const { route } = candidate;
  if (entry.problem !== undefined) {
    return missingOf(candidate, 'OWNER_CONFLICT', entry.problem);
  }
  if (entry.claim?.problem !== undefined) {
    return missingOf(candidate, 'OWNER_CONFLICT', entry.claim.problem);
  }
  if (!languages.includes(candidate.language)) {
    return ineligibleOf(candidate, 'LANGUAGE_NOT_APPROVED', [scopeEvidence]);
  }
  if (Predicate.isTagged(route, 'ContentRoute')) {
    if (!contentScopeApplies(route.scope, context.application, context.channel)) {
      return ineligibleOf(candidate, 'CONTENT_SCOPE_MISMATCH', []);
    }
    if (!basis.publishedEstablished) {
      return missingOf(
        candidate,
        'CONTENT_SET_NOT_ESTABLISHED',
        'the Content owner did not state its published set complete',
      );
    }
    if (!basis.publishedKeys.has(candidate.key)) {
      return ineligibleOf(candidate, 'CONTENT_NOT_PUBLISHED', []);
    }
    return yield* readPublishedContent(context, entry, basis);
  }
  if (Predicate.isTagged(route, 'ProductRoute') || Predicate.isTagged(route, 'ProductCategoryRoute')) {
    const disclosure = yield* DisclosurePort;
    const outcome = yield* disclosure.discloseRoute(context, candidate.language, route);
    if (Predicate.isTagged(outcome, 'OwnerRefused')) {
      return yield* refused('the disclosure', outcome.reason);
    }
    if (Predicate.isTagged(outcome, 'Unverifiable')) {
      return missingOf(candidate, outcome.reason, 'the disclosure is unverifiable');
    }
    // Only Assortment can disclose a Product or a Category; the word of another owner is neither disclosure nor refusal.
    if (outcome.evidence.owner !== 'ASSORTMENT') {
      return missingOf(candidate, 'OWNER_CONFLICT', 'the disclosure carries the evidence of another owner');
    }
    // A target that is not disclosed is not listed, and nothing of its address is kept: its existence is not exposed.
    if (!Predicate.isTagged(outcome, 'Usable')) {
      return ineligibleOf(candidate, 'NOT_DISCLOSED', [outcome.evidence]);
    }
    return yield* resolveAddress(context, entry, [outcome.evidence], basis.inventoryEstablished);
  }
  return yield* resolveAddress(context, entry, [], basis.inventoryEstablished);
});

const ADDRESS_ORDER = (left: ResolvedCandidate, right: ResolvedCandidate): number => {
  if (left.url === right.url) {
    return 0;
  }
  return left.url < right.url ? -1 : 1;
};

/** Two candidates that resolve to one address are two owner statements that disagree; neither is chosen. */
const withoutSharedAddresses = (judged: readonly Judgement[]): readonly Judgement[] => {
  const holders = new Map<string, number>();
  for (const item of judged) {
    if (Predicate.isTagged(item, 'Resolved')) {
      holders.set(item.url, (holders.get(item.url) ?? 0) + 1);
    }
  }
  return judged.map((item) =>
    Predicate.isTagged(item, 'Resolved') && (holders.get(item.url) ?? 0) > 1
      ? missingOf(item, 'ADDRESS_CONFLICT', 'two route targets or languages have the same canonical address')
      : item,
  );
};

/** Concurrent calls to the owners. A bound, not a limit on the set. */
const OWNER_CONCURRENCY = 8;

/**
 * The eligible canonical addresses of one sitemap target, and for everything else why not. Complete only when both
 * owner sets are proven and every candidate has an answer: one candidate nobody could judge is a missing fact, never an
 * omission that a recipient would read as a removal.
 */
export const selectCandidates = Effect.fn('Sitemap.selectCandidates')(function* selectCandidates(
  context: SitemapContext,
) {
  const { evidence: scopeEvidence, scope } = yield* approvedScope(context);
  const basis = yield* gatherCandidates(context, scope, scopeEvidence);
  if (basis.entries.length > MAX_CANDIDATES) {
    return yield* stop(
      'LIMIT_EXCEEDED',
      'ARTIFACT_LIMIT_EXCEEDED',
      'the owners list more candidates than one sitemap can hold',
    );
  }
  // The Products to be judged are asked about by the batch, so the judgement of each finds its answer already.
  const approvedLanguages = new Set(scope.languages);
  yield* (yield* DisclosurePrefetch)(
    context,
    basis.entries.flatMap(({ candidate: { language, route } }) =>
      Predicate.isTagged(route, 'ProductRoute') && approvedLanguages.has(language) ? [route.productId] : [],
    ),
  );
  const judged = withoutSharedAddresses(
    yield* Effect.forEach(basis.entries, (entry) => judge(context, basis, scope.languages, scopeEvidence, entry), {
      concurrency: OWNER_CONCURRENCY,
    }),
  );
  const resolved = judged.filter((item) => Predicate.isTagged(item, 'Resolved')).toSorted(ADDRESS_ORDER);
  const missing = judged.filter((item) => Predicate.isTagged(item, 'MissingEvidence'));
  const ineligible = judged.filter((item) => Predicate.isTagged(item, 'ConfirmedIneligible'));
  const shortfalls = [
    ...basis.shortfalls,
    ...(missing.length === 0 ? [] : [`${String(missing.length)} candidate(s) have no usable owner answer`]),
  ];
  return {
    completeness: shortfalls.length === 0 ? basis.completeness : Option.none(),
    evidence: uniqueEvidence([...basis.evidence, ...resolved.flatMap((item) => item.evidence)]),
    ineligible,
    languages: scope.languages,
    missing,
    resolved,
    shortfalls,
  } satisfies CandidateSelection;
});

/** What an operator is told about a selection that did not lead to a file. Every missing candidate keeps its reason. */
export const diagnosticsOf = ({ ineligible, languages, missing, shortfalls }: CandidateSelection): StopDiagnostics => ({
  ineligible,
  languages,
  missing,
  shortfalls,
});
