import { Effect, Option, Predicate } from 'effect';
import type { Context } from 'effect';

import type { SitemapContext } from '../domain/context.ts';
import { boundedEntries, notBuiltDetail, omittedOf, reportKey, reportNote } from '../ports/output-builder.ts';
import type {
  BuildOutcome,
  BuildReport,
  BuildRequest,
  BuiltOutcome,
  ItemRecords,
  NotBuilt,
  OutputBuilder,
} from '../ports/output-builder.ts';
import type { OwnerEvidence } from '../ports/outcomes.ts';
import { diagnosticsOf, selectCandidates } from './candidates.ts';
import { withLastmod } from './change-evidence.ts';
import type { DatedCandidate } from './change-evidence.ts';
import {
  digestOf,
  INDEX_CLOSE,
  INDEX_OPEN,
  PROTOCOL_LIMITS,
  renderDocument,
  sitemapEntryXml,
  splitUnits,
  URLSET_CLOSE,
  URLSET_OPEN,
  urlEntryXml,
  utf8,
} from './document.ts';
import type { SitemapLimits } from './document.ts';
import type { IneligibleCandidate, MissingCandidate, StopDiagnostics } from './judgement.ts';
import { SitemapLocationPort } from './location.ts';
import type { PartPublication } from './location.ts';
import { isUnderPartBase, outsidePartBaseDetail, partBaseProblem } from './scope.ts';
import { SitemapStopped } from './stopped.ts';
import { earliestBound, uniqueEvidence } from './traversal.ts';
import { sitemapSetProblems } from './validate.ts';
import { isXmlRepresentable } from './xml-characters.ts';

/*
 * The sitemap builder (#1726 to #1728): the index and the parts of one sitemap target, or the reason there is none. It is
 * the `OutputBuilders` implementation for sitemap contexts and the only place the owner reads, the lastmod statements and
 * the document writer meet. It never writes a row, never publishes and never chooses a fallback:
 *   - the eligible set has to be proven complete, otherwise nothing is built, because a file without an address is a
 *     removal for a crawler and a partial file must not pass as a complete one;
 *   - an address that may never be public leaves only its own item out; when that leaves nothing to list, the set is not
 *     proven empty: the stop is `ALL_OFFERS_WITHHELD` (the interface's one name for "items listed, none publishable"),
 *     which keeps the published revision unless an owner also ended a disclosure or a publication;
 *   - a set with no eligible address is not built either: there is no empty sitemap, and the lifecycle decides what a
 *     confirmed absence means for the revision already published on the same target (`NO_ELIGIBLE_ITEMS`). That reason
 *     rests on the owners' word: an address owner's confirmed `Absent` for a candidate its complete inventory lists is a
 *     fact, so when every candidate answers it, the set is proven empty, and a single transient `Absent` per candidate
 *     can therefore end the published revision (the one consequence of owner-confirmed facts, recorded in the architecture
 *     document);
 *   - an address that breaks a protocol rule (length, character, location) stops the build; it is never dropped,
 *     shortened or repaired, and a limit is reported as `ARTIFACT_LIMIT_EXCEEDED`, never met by cutting the list;
 *   - the produced bytes are read back and judged again before they are offered.
 * The artifacts are one index and at least one part, always, because the lifecycle's primary artifact is the index.
 */

const stop = (
  code: SitemapStopped['code'],
  reason: SitemapStopped['reason'],
  detail: string,
  extra: { readonly diagnostics?: StopDiagnostics; readonly evidence?: readonly OwnerEvidence[] } = {},
) => new SitemapStopped({ ...extra, code, detail, reason });

/** What the operator is told about a build, next to the artifacts. None of it is ever part of a public document. */
export interface SitemapReport {
  readonly ineligible: readonly IneligibleCandidate[];
  readonly languages: readonly string[];
  /** The candidates nobody could judge. Empty for a built sitemap, because one of them stops the build. */
  readonly missing: readonly MissingCandidate[];
  /** The listed addresses that carry no `lastmod`, with the reason. */
  readonly withoutLastmod: readonly DatedCandidate[];
}

/** The part name embeds the attempt: a part name is unique per target for good, so a later revision cannot reuse one. */
export const INDEX_NAME = 'sitemap.xml';
export const partName = (attemptId: string, position: number): string => `sitemap-${attemptId}-${String(position)}.xml`;

const DIGEST_CONCURRENCY = 8;

/** One document with the digest of exactly its bytes. */
const sealed = Effect.fn('Sitemap.sealed')(function* sealed(artifact: {
  readonly bytes: Uint8Array;
  readonly name: string;
}) {
  const sha256 = yield* digestOf(artifact.bytes);
  return { ...artifact, contentType: 'application/xml; charset=utf-8' as const, sha256 };
});

/** The directory the parts are served from, as its owner states it, and the evidence of that statement. */
const publicPartBase = Effect.fn('Sitemap.publicPartBase')(function* publicPartBase(
  context: SitemapContext,
  publication: PartPublication,
) {
  const { application, siteArea } = context;
  const location = yield* SitemapLocationPort;
  const outcome = yield* location.publicPartBase(application, siteArea, publication);
  if (Predicate.isTagged(outcome, 'OwnerRefused')) {
    return yield* stop('OWNER_REFUSED', 'OWNER_REFUSED_CONTEXT', `the part location was refused (${outcome.reason})`);
  }
  if (!Predicate.isTagged(outcome, 'Usable')) {
    return yield* stop(
      'PART_BASE_INVALID',
      'MANDATORY_FACT_UNVERIFIABLE',
      'the public location of the parts is not known',
    );
  }
  if (outcome.evidence.owner !== 'STOREFRONT_ADDRESSES') {
    return yield* stop(
      'OWNER_CONFLICT',
      'MANDATORY_FACT_UNVERIFIABLE',
      'the part location carries the evidence of another owner',
    );
  }
  const problem = partBaseProblem(outcome.value, siteArea);
  if (problem !== undefined) {
    return yield* stop('PART_BASE_INVALID', 'MANDATORY_FACT_UNVERIFIABLE', problem);
  }
  return { evidence: outcome.evidence, partBase: outcome.value };
});

/** The first address that cannot be listed as it is, or none. The build stops on it; it is never skipped. */
const unlistable = (urls: readonly string[], partBase: string, limits: SitemapLimits): SitemapStopped | undefined => {
  const tooLong = urls.find((url) => url.length >= limits.locBelow);
  if (tooLong !== undefined) {
    return stop(
      'LOC_TOO_LONG',
      'ARTIFACT_LIMIT_EXCEEDED',
      `an address has ${String(tooLong.length)} characters, not less than ${String(limits.locBelow)}`,
    );
  }
  const unrepresentable = urls.find((url) => !isXmlRepresentable(url));
  if (unrepresentable !== undefined) {
    return stop(
      'XML_UNREPRESENTABLE',
      'MANDATORY_FACT_UNVERIFIABLE',
      `an address has a character XML 1.0 cannot carry: ${unrepresentable.slice(0, 80)}`,
    );
  }
  const outside = urls.find((url) => !isUnderPartBase(url, partBase));
  return outside === undefined
    ? undefined
    : stop('LOCATION_RULE', 'MANDATORY_FACT_UNVERIFIABLE', outsidePartBaseDetail(outside, partBase));
};

/** One complete sitemap build with the protocol limits `limits`. Tests inject smaller ones; production uses the protocol's. */
export const buildSitemapWith = (limits: SitemapLimits) =>
  Effect.fn('Sitemap.build')(function* build(request: BuildRequest) {
    const { context } = request;
    if (!Predicate.isTagged(context, 'SitemapContext')) {
      return yield* stop('NOT_A_SITEMAP', 'CONTEXT_NOT_SERVED', 'this builder serves sitemap contexts only');
    }
    const selection = yield* selectCandidates(context);
    const diagnostics = diagnosticsOf(selection);
    if (Option.isNone(selection.completeness)) {
      const detail = selection.shortfalls.join('; ');
      return yield* selection.missing.length === 0
        ? stop('INVENTORY_NOT_ESTABLISHED', 'ELIGIBLE_SET_NOT_ESTABLISHED', detail, { diagnostics })
        : stop('EVIDENCE_MISSING', 'MANDATORY_FACT_UNVERIFIABLE', detail, { diagnostics });
    }
    if (selection.resolved.length === 0) {
      if (selection.ineligible.some(({ reason }) => reason === 'ADDRESS_REFUSED')) {
        return yield* stop(
          'ALL_ADDRESSES_WITHHELD',
          'ALL_OFFERS_WITHHELD',
          'every address that could be listed may not be published, so no sitemap is built',
          { diagnostics },
        );
      }
      // The owners proved the set complete and it is empty: a fact, unlike an unproven set, and it carries its evidence.
      return yield* stop(
        'NO_ELIGIBLE_URL',
        'NO_ELIGIBLE_ITEMS',
        'the owners confirmed that no address is eligible, so no sitemap is built',
        // The completeness statement is first: it is the fact that ends a published revision and is always kept.
        { diagnostics, evidence: uniqueEvidence([selection.completeness.value, ...selection.evidence]) },
      );
    }
    const [{ evidence: partEvidence, partBase }, dated] = yield* Effect.all(
      [
        publicPartBase(context, { targetId: request.targetId, tenantId: request.tenantId }),
        withLastmod(context.application, selection.resolved),
      ],
      { concurrency: 2 },
    );
    const urls = dated.map(({ candidate }) => candidate.url);
    const refused = unlistable(urls, partBase, limits);
    if (refused !== undefined) {
      return yield* refused;
    }
    const pieces = splitUnits(
      dated.map(({ candidate, lastmod }) => urlEntryXml({ lastmod, loc: candidate.url })),
      { close: URLSET_CLOSE, open: URLSET_OPEN },
      { maxBytes: limits.maxBytes, maxUnits: limits.maxUrls },
    );
    if (Option.isNone(pieces)) {
      return yield* stop('LIMIT_EXCEEDED', 'ARTIFACT_LIMIT_EXCEEDED', 'one entry is larger than a whole sitemap file');
    }
    if (pieces.value.length > limits.maxSitemaps) {
      return yield* stop(
        'LIMIT_EXCEEDED',
        'ARTIFACT_LIMIT_EXCEEDED',
        `${String(pieces.value.length)} parts are more than one index lists`,
      );
    }
    const parts = pieces.value.map((units, position) => ({
      bytes: renderDocument({ close: URLSET_CLOSE, open: URLSET_OPEN }, units),
      name: partName(request.attemptId, position + 1),
    }));
    const partAddresses = parts.map(({ name }) => `${partBase}${name}`);
    const indexRefused = unlistable(partAddresses, partBase, limits);
    if (indexRefused !== undefined) {
      return yield* indexRefused;
    }
    const index = renderDocument({ close: INDEX_CLOSE, open: INDEX_OPEN }, partAddresses.map(sitemapEntryXml));
    if (index.byteLength > limits.maxBytes) {
      return yield* stop(
        'LIMIT_EXCEEDED',
        'ARTIFACT_LIMIT_EXCEEDED',
        'the index is larger than one sitemap file may be',
      );
    }
    const problems = sitemapSetProblems({ expected: urls, index, limits, partBase, parts, siteArea: context.siteArea });
    if (problems.length > 0) {
      return yield* stop('VALIDATION_FAILED', 'MANDATORY_FACT_UNVERIFIABLE', problems.join('; '));
    }
    const indexArtifact = yield* sealed({ bytes: index, name: INDEX_NAME });
    const partArtifacts = yield* Effect.forEach(parts, sealed, { concurrency: DIGEST_CONCURRENCY });
    const evidence: readonly OwnerEvidence[] = uniqueEvidence([
      ...selection.evidence,
      partEvidence,
      ...dated.flatMap((item) => item.evidence),
    ]);
    const validUntil = earliestBound(evidence);
    // What a crawler gets of one address, so a later build tells a changed item from an unchanged one (#1739).
    const listed = yield* Effect.forEach(
      dated,
      ({ candidate, lastmod }) =>
        digestOf(utf8(urlEntryXml({ lastmod, loc: candidate.url }))).pipe(
          Effect.map((digest) => ({ digest, key: reportKey(candidate.key) })),
        ),
      { concurrency: DIGEST_CONCURRENCY },
    );
    const built = {
      _tag: 'Built',
      artifacts: [
        { ...indexArtifact, kind: 'SITEMAP_INDEX' },
        ...partArtifacts.map((part) => ({ ...part, kind: 'SITEMAP_PART' as const })),
      ],
      completeness: { _tag: 'SetComplete', evidence: selection.completeness.value },
      evidence,
      itemCount: urls.length,
      items: { findings: [], listed },
      listedAddresses: urls,
      partAddresses,
    } satisfies BuiltOutcome;
    const outcome: BuiltOutcome = validUntil === undefined ? built : { ...built, validUntil };
    const report: SitemapReport = {
      ineligible: selection.ineligible,
      languages: selection.languages,
      missing: selection.missing,
      withoutLastmod: dated.filter(({ omitted }) => Option.isSome(omitted)),
    };
    return { outcome, report };
  });

/** The sitemap build with the protocol's own limits. */
export const buildSitemap = buildSitemapWith(PROTOCOL_LIMITS);

export type SitemapBuildRequirements = Effect.Services<ReturnType<typeof buildSitemap>>;

type DraftReport = { -readonly [Key in keyof BuildReport]: BuildReport[Key] };

interface ReportedCandidates {
  readonly ineligible: readonly IneligibleCandidate[];
  readonly missing: readonly MissingCandidate[];
  /** Items an owner took back, when nothing is built: the lifecycle then may not keep a revision that lists them. */
  readonly withdrawn?: readonly IneligibleCandidate[];
  readonly withoutLastmod: readonly DatedCandidate[];
}

/** Every note of one build, list by list and none bounded away. */
const notesOf = ({ ineligible, missing, withdrawn = [], withoutLastmod }: ReportedCandidates) => ({
  ineligible: ineligible.map((item) => reportNote(item.key, item.reason, item.detail)),
  missing: missing.map((item) => reportNote(item.key, item.reason, item.detail)),
  withheld: withdrawn.map((item) => reportNote(item.key, 'OWNER_ABSENT', `DISCLOSURE: ${item.reason}`)),
  withoutLastmod: withoutLastmod.map(({ candidate, omitted }) =>
    reportNote(
      candidate.key,
      Option.getOrElse(omitted, () => 'NO_VERIFIED_CHANGE'),
    ),
  ),
});

/** The notes as the per-item record holds them. */
const findingsOfNotes = (notes: ReturnType<typeof notesOf>): ItemRecords['findings'] => [
  ...notes.ineligible.map((note) => ({ ...note, list: 'ineligible' as const })),
  ...notes.missing.map((note) => ({ ...note, list: 'missing' as const })),
  ...notes.withheld.map((note) => ({ ...note, list: 'withheld' as const })),
  ...notes.withoutLastmod.map((note) => ({ ...note, list: 'withoutLastmod' as const })),
];

/**
 * What the operator is told, in the interface's shape. Every list keeps its first `REPORT_MAX_ENTRIES` notes, each with its
 * key and reason, and counts the rest, so a site whose candidates are mostly ineligible does not grow the report with it.
 */
const reportOf = (notes: ReturnType<typeof notesOf>): BuildReport => {
  const notIneligible = boundedEntries(notes.ineligible, (note) => note);
  const notWithheld = boundedEntries(notes.withheld, (note) => note);
  const notMissing = boundedEntries(notes.missing, (note) => note);
  const notDated = boundedEntries(notes.withoutLastmod, (note) => note);
  const report: DraftReport = {
    ineligible: notIneligible.entries,
    missing: notMissing.entries,
    withoutLastmod: notDated.entries,
  };
  if (notWithheld.entries.length > 0) {
    report.withheld = notWithheld.entries;
  }
  const omitted = omittedOf({
    ineligible: notIneligible.omitted,
    missing: notMissing.omitted,
    withheld: notWithheld.omitted,
    withoutLastmod: notDated.omitted,
  });
  if (omitted !== undefined) {
    report.omitted = omitted;
  }
  return report;
};

/** The reasons that say an owner no longer lets the item be public, not that its address is unfit. */
const WITHDRAWN_BY_OWNER: ReadonlySet<IneligibleCandidate['reason']> = new Set([
  'ADDRESS_NOT_PUBLIC',
  'CONTENT_NOT_PUBLISHED',
  'NOT_DISCLOSED',
]);

/**
 * The one place a stop becomes the lifecycle's answer. `reason` is what the lifecycle decides on (`NO_ELIGIBLE_ITEMS` is
 * the owners' proven empty set and the only reason that may end a published revision); `code`, `detail`, the owner
 * evidence of an empty set and the judged candidates travel with it for the operator.
 *
 * A defect of an owner port is deliberately not caught here: it stays a defect for the one outer seam that turns defects
 * into answers, as the repository's Effect policy has it (no local defect seam).
 */
export const notBuiltOf = ({ code, detail, diagnostics, evidence, reason }: SitemapStopped): NotBuilt => {
  const notBuilt: NotBuilt = {
    _tag: 'NotBuilt',
    code,
    detail: notBuiltDetail(detail),
    evidence: evidence ?? [],
    reason,
  };
  if (diagnostics === undefined) {
    return notBuilt;
  }
  const withdrawn =
    reason === 'ALL_OFFERS_WITHHELD'
      ? diagnostics.ineligible.filter((item) => WITHDRAWN_BY_OWNER.has(item.reason))
      : [];
  const notes = notesOf({ ...diagnostics, withdrawn, withoutLastmod: [] });
  return { ...notBuilt, items: { findings: findingsOfNotes(notes), listed: [] }, report: reportOf(notes) };
};

/** The builder for sitemap contexts, over the services the build needs. A feed context is answered as not its business. */
export const sitemapOutputBuilder = (services: Context.Context<SitemapBuildRequirements>): OutputBuilder => ({
  build: (request: BuildRequest) =>
    buildSitemap(request).pipe(
      Effect.map(({ outcome, report }): BuildOutcome => {
        const notes = notesOf(report);
        const items = { findings: findingsOfNotes(notes), listed: outcome.items?.listed ?? [] };
        return { ...outcome, items, report: reportOf(notes) };
      }),
      Effect.catchTag('SitemapStopped', (stopped) => stopped.pipe(notBuiltOf, Effect.succeed)),
      Effect.provideContext(services),
    ),
});
