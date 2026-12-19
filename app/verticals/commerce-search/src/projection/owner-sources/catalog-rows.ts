import type { CatalogSearchBasis } from '@app/catalog-selection-contracts/catalog-search-basis';
import type { CatalogSearchCandidate } from '@app/catalog-selection-contracts/catalog-search-facts';
import {
  CatalogSearchSourceResponseSchema,
  catalogSearchCandidateFromParts,
  catalogSearchDocumentDigestInput,
  catalogSearchSourceResponseMatchesRequest,
} from '@app/catalog-selection-contracts/catalog-search-source-contract';
import type {
  CatalogSearchCandidatePart,
  CatalogSearchSourceResponse,
  CatalogSearchSourceRow,
} from '@app/catalog-selection-contracts/catalog-search-source-contract';
import { CoreSearchProjectionUnavailable } from '@app/core-runtime';
import { sha256Bytes } from '@app/core-runtime/crypto/sha256';
import { Data, Effect, Option, Predicate, Schema } from 'effect';
import { Hex } from 'effect/encoding';

import type { makeDiscoveryBuildSources } from './clients.ts';

type Catalog = ReturnType<typeof makeDiscoveryBuildSources>['catalog'];
type Parts = Extract<CatalogSearchSourceResponse, { _tag: 'PARTS' }>;
const isResponse = Schema.is(CatalogSearchSourceResponseSchema);
class CatalogRowsRestart extends Data.TaggedError('CatalogRowsRestart') {}
const invalid = (cause?: unknown) =>
  new CoreSearchProjectionUnavailable({
    cause,
    code: 'core_search_projection_unavailable',
    reason: 'Incomplete or inconsistent Catalog Search Source document',
  });

/** A verified restart abandons the whole page. A malformed continuation never authorizes a restart. */
const readCandidate = Effect.fn('CommerceSearch.readCatalogCandidateParts')(function* readCandidate(
  catalog: Catalog,
  basis: CatalogSearchBasis,
  head: CatalogSearchCandidatePart,
) {
  const readPart = Effect.fn('CommerceSearch.readCatalogCandidateFrame')(function* readPart(fromPart: number) {
    const request = { _tag: 'PARTS_FROM', basis, fromPart, productRef: head.productRef } as const;
    const answer = yield* catalog(request);
    if (!isResponse(answer) || !catalogSearchSourceResponseMatchesRequest(request, answer)) {
      return yield* invalid();
    }
    if (Predicate.isTagged(answer, 'RESTART')) {
      return yield* new CatalogRowsRestart();
    }
    if (
      !Predicate.isTagged(answer, 'PARTS') ||
      answer.parts[0]?.docDigest !== head.docDigest ||
      answer.parts[0].parts !== head.parts
    ) {
      return yield* invalid();
    }
    return answer;
  });
  const answers: Parts[] = [];
  let fromPart = 1;
  yield* Effect.whileLoop({
    body: () => readPart(fromPart),
    step: (answer) => {
      answers.push(answer);
      fromPart += answer.parts.length;
    },
    while: () => fromPart < head.parts,
  });
  const candidate = catalogSearchCandidateFromParts(basis, head, answers);
  if (Option.isNone(candidate)) {
    return yield* invalid();
  }
  const text = yield* Effect.fromResult(catalogSearchDocumentDigestInput(candidate.value)).pipe(
    Effect.mapError(invalid),
  );
  const digest = yield* sha256Bytes(globalThis.crypto, new TextEncoder().encode(text), '5 seconds').pipe(
    Effect.mapError(invalid),
  );
  if (Hex.encode(digest) !== head.docDigest) {
    return yield* invalid();
  }
  return candidate.value;
});

/** Complete a scope-checked PAGE or REFS before observing, granting or writing any of its rows. */
export const completeCatalogRows = Effect.fn('CommerceSearch.completeCatalogRows')(function* completeCatalogRows<
  Row extends CatalogSearchSourceRow,
>(
  catalog: Catalog,
  response: { readonly _tag: 'PAGE' | 'REFS'; readonly basis: CatalogSearchBasis; readonly rows: readonly Row[] },
) {
  const original = response.rows;
  if (!original.some((row) => Predicate.isTagged(row, 'CANDIDATE_PART'))) {
    return original;
  }
  if (!isResponse(response)) {
    return yield* invalid();
  }
  const rows = yield* Effect.forEach(
    original,
    (row): Effect.Effect<Row | CatalogSearchCandidate, CatalogRowsRestart | ReturnType<typeof invalid>> =>
      Predicate.isTagged(row, 'CANDIDATE_PART') ? readCandidate(catalog, response.basis, row) : Effect.succeed(row),
    { concurrency: 1 },
  ).pipe(Effect.catchTag('CatalogRowsRestart', () => Effect.succeed(null)));
  if (rows === null) {
    return null;
  }
  // Classification revisions have to agree even between inline rows and reassembled ones.
  if (!isResponse({ ...response, rows })) {
    return yield* invalid();
  }
  return rows;
});
