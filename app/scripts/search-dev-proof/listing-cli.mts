#!/usr/bin/env node
// From app/: node scripts/search-dev-proof/listing-cli.mts --sha <DEV storefront edge SHA> --query <text> [--page-size 1]
import { Console, Effect, Exit, Option, Redacted, Schema } from 'effect';
import { Command, Flag } from 'effect/cli';

import { StorefrontSearchProductSchema } from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import { cliOptions, listingGuest, proofFlags, proofServices, refuse, reportFailure } from './guest-proof.mts';
import { runListingProof } from './listing.mts';
import { STOREFRONT_LOCALE } from './seed.mts';

// Only the operator supplies independent evidence. The proof checks UUIDs, distinctness and the page bound.
const filterEvidence = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.String,
      kind: Schema.Literals(['brand', 'category']),
      productIds: Schema.NonEmptyArray(StorefrontSearchProductSchema.fields.productId),
    }),
  ),
  { onExcessProperty: 'error' },
);

export const listingCommand = Command.make(
  'listing',
  {
    filter: Flag.Redacted('filter').pipe(
      Flag.optional,
      Flag.withDescription('Independent JSON: kind (brand or category), id, and exhaustive productIds for this query'),
    ),
    locale: Flag.String('locale').pipe(Flag.withDefault(STOREFRONT_LOCALE)),
    pageSize: Flag.Int('page-size').pipe(
      Flag.withDefault(1),
      Flag.withDescription('Page size; the query must match more than one page'),
    ),
    query: Flag.Redacted('query'),
    sha: proofFlags.sha,
  },
  ({ filter, locale, pageSize, query, sha }) =>
    Effect.gen(function* listing() {
      const evidence = filter.pipe(Option.flatMap((value) => filterEvidence(Redacted.value(value))));
      if (Option.isSome(filter) && Option.isNone(evidence)) {
        return yield* refuse('Invalid independent filter evidence.');
      }
      const { pinned, read } = yield* listingGuest(sha);
      const question = { locale, pageSize, query: Redacted.value(query), read };
      const result = yield* runListingProof(
        Option.isSome(evidence) ? { ...question, filter: evidence.value } : question,
      );
      yield* pinned;
      const membership =
        result.filteredProducts === null
          ? 'unmeasured'
          : `${result.filter} (${String(result.filteredProducts)} products)`;
      return yield* Console.log(
        `PASS DEV listing ${sha}: ${String(result.pagesPerRoute)} pages per route, ${String(result.orderedHits)} ordered hits of ${String(result.total)}, ` +
          `${String(result.facetBuckets)} facet buckets; ${result.mismatchedContinuation}; filter ${membership}.`,
      );
    }),
);

if (import.meta.main) {
  const exit = await Effect.runPromiseExit(
    Command.run(listingCommand, cliOptions).pipe(Effect.tapError(reportFailure), Effect.provide(proofServices)),
  );
  process.exitCode = Exit.isSuccess(exit) ? 0 : 1;
}
