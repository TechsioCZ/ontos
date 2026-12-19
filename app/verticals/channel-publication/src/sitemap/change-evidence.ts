import { Context, DateTime, Effect, Layer, Match, Option, Predicate, Result, Schema } from 'effect';

import type { ApplicationRef } from '../domain/context.ts';
import { LanguageTagSchema } from '../domain/identifiers.ts';
import type { LanguageTag } from '../domain/identifiers.ts';
import { RouteTargetSchema, itemIdentityKey } from '../domain/items.ts';
import type { RouteTarget } from '../domain/items.ts';
import { capabilityMissing, ownerOutcome } from '../ports/outcomes.ts';
import type { OwnerEvidence } from '../ports/outcomes.ts';
import type { ResolvedCandidate } from './judgement.ts';
import { SitemapStopped } from './stopped.ts';

/*
 * The optional `lastmod` of a sitemap entry (#1727). The protocol says it is the date the linked page was last modified,
 * "not when the sitemap is generated". So the only source of it is an owner's statement of the last significant change of
 * exactly this public representation (this route target in this language), of a kind that is documented below. It is
 * never the time of a build, of the delivery of a change signal, of a move to another address or of the latest update of
 * anything else, and it is never invented: without a verified statement the field is left out and the URL stays listed.
 * This module imports no clock and no change-signal port, so none of them can reach it.
 */

/**
 * What counts as a significant public change: the public text, the public description of a Product, a really shown
 * price or availability, public structured data or links. An internal change, a private (B2B) price, a move to another
 * address and a re-issue are not kinds, so an owner cannot state one as a change of the page.
 */
const PublicChangeKindSchema = Schema.Literals([
  'PUBLIC_TEXT',
  'PRODUCT_DESCRIPTION',
  'PUBLIC_OFFER',
  'STRUCTURED_DATA_OR_LINKS',
]);

/**
 * The date of the last significant change of one public representation, with the precision the owner really has.
 * `precision: 'DATE'` means the UTC calendar date of `modifiedAt` is written, so an owner whose calendar day is not the
 * UTC day states `DATETIME` or a `modifiedAt` whose UTC date is the day it means. D27 never converts a time zone.
 */
export const PublicChangeSchema = Schema.Struct({
  kind: PublicChangeKindSchema,
  language: LanguageTagSchema,
  modifiedAt: Schema.DateTimeUtc,
  precision: Schema.Literals(['DATE', 'DATETIME']),
  route: RouteTargetSchema,
});

const PublicChangeOutcomeSchema = ownerOutcome(PublicChangeSchema);

export class SitemapChangePort extends Context.Service<
  SitemapChangePort,
  {
    /**
     * The last significant change of the public representation of a route target in a language. `Absent` or
     * `Unverifiable` leaves the date out; it never blocks the URL. An `OwnerRefused` context stops the build like it
     * does for every other port: an owner that refuses the context is not an owner that has nothing to say. The answer's
     * evidence may name any owner that can state a change of its own part of the page (Content for text, Catalog for a
     * description, ...): which owner that is, and how it states the change, is no D27 contract, so the owner is not
     * restricted here and the statement is judged only by the representation it names and its own observation time.
     */
    readonly lastSignificantChange: (
      application: ApplicationRef,
      route: RouteTarget,
      language: LanguageTag,
    ) => Effect.Effect<typeof PublicChangeOutcomeSchema.Type>;
  }
>()('@app/channel-publication/sitemap/change-evidence/SitemapChangePort') {}

export const SitemapChangePortUnavailable = Layer.succeed(SitemapChangePort, {
  lastSignificantChange: () => Effect.succeed(capabilityMissing('SitemapChangePort.lastSignificantChange')),
});

const OmissionSchema = Schema.Literals([
  'DATE_AFTER_EVIDENCE',
  'NOT_A_DOCUMENTED_CHANGE',
  'NO_VERIFIED_CHANGE',
  'STATEMENT_FOR_OTHER_REPRESENTATION',
]);

const isPublicChange = Schema.is(PublicChangeSchema);

/** W3C Datetime, with exactly the precision of the evidence: a day, or a second in UTC. */
export const formatLastmod = (modifiedAt: DateTime.Utc, precision: 'DATE' | 'DATETIME'): string => {
  const iso = DateTime.formatIso(modifiedAt);
  return precision === 'DATE' ? iso.slice(0, 10) : iso.replace(/\.\d+Z$/u, 'Z');
};

/** The date of a statement that answers exactly the question asked, or the reason the date is left out. */
const acceptChange = (
  asked: ResolvedCandidate,
  evidence: OwnerEvidence,
  change: typeof PublicChangeSchema.Type,
): Result.Result<string, typeof OmissionSchema.Type> => {
  if (!isPublicChange(change)) {
    return Result.fail('NOT_A_DOCUMENTED_CHANGE');
  }
  if (itemIdentityKey({ _tag: 'RouteItem', language: change.language, route: change.route }) !== asked.key) {
    return Result.fail('STATEMENT_FOR_OTHER_REPRESENTATION');
  }
  // A change cannot be dated after the owner's own observation of it: that is a date made up, not a date found.
  if (DateTime.toEpochMillis(change.modifiedAt) > DateTime.toEpochMillis(evidence.observedAt)) {
    return Result.fail('DATE_AFTER_EVIDENCE');
  }
  return Result.succeed(formatLastmod(change.modifiedAt, change.precision));
};

/** One listed address with the date of its last significant change, if an owner verified one. */
export interface DatedCandidate {
  readonly candidate: ResolvedCandidate;
  readonly evidence: readonly OwnerEvidence[];
  readonly lastmod: Option.Option<string>;
  /** Why the date is left out; none when it is present. */
  readonly omitted: Option.Option<typeof OmissionSchema.Type>;
  /** The evidence of a statement that was refused. It is for the report only: it is no provenance and no validity bound. */
  readonly rejected: readonly OwnerEvidence[];
}

/** A date left out. The evidence of a statement that was refused is kept for the report and never becomes the revision's. */
const omit = (
  candidate: ResolvedCandidate,
  reason: typeof OmissionSchema.Type,
  rejected: readonly OwnerEvidence[] = [],
): DatedCandidate => ({ candidate, evidence: [], lastmod: Option.none(), omitted: Option.some(reason), rejected });

/** Concurrent calls to the owner. A bound, not a limit on the set. */
const OWNER_CONCURRENCY = 8;

const dateOne = Effect.fn('Sitemap.dateOne')(function* dateOne(
  application: ApplicationRef,
  candidate: ResolvedCandidate,
) {
  const port = yield* SitemapChangePort;
  const outcome = yield* port.lastSignificantChange(application, candidate.route, candidate.language);
  if (Predicate.isTagged(outcome, 'OwnerRefused')) {
    return yield* new SitemapStopped({
      code: 'OWNER_REFUSED',
      detail: `the page change dates: the owner refused the context (${outcome.reason})`,
      reason: 'OWNER_REFUSED_CONTEXT',
    });
  }
  return Match.value(outcome).pipe(
    Match.tag('Usable', ({ evidence, value }): DatedCandidate =>
      Result.match(acceptChange(candidate, evidence, value), {
        onFailure: (reason) => omit(candidate, reason, [evidence]),
        onSuccess: (lastmod) => ({
          candidate,
          evidence: [evidence],
          lastmod: Option.some(lastmod),
          omitted: Option.none(),
          rejected: [],
        }),
      }),
    ),
    // An absence or an outage: nobody verified a date, and the URL stays listed without one.
    Match.orElse(() => omit(candidate, 'NO_VERIFIED_CHANGE')),
  );
});

/** The listed addresses with the verified date of each, or without one. Never from a clock, a signal or a move. */
export const withLastmod = (application: ApplicationRef, candidates: readonly ResolvedCandidate[]) =>
  Effect.forEach(candidates, (candidate) => dateOne(application, candidate), { concurrency: OWNER_CONCURRENCY });
