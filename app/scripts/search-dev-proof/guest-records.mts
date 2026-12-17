import { Duration, Effect, Match, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { HttpClient } from 'effect/http';

import type { HarnessStepError } from '../search-local/outcomes.mts';
import type { StaffSession } from '../search-local/session.mts';
import { prove as proveCategory } from './category.mts';
import { prove as proveContent } from './content.mts';
import { GuestProofRefused, assembleGuestProof, failed } from './guest-proof.mts';
import type { GuestProofParts } from './guest-proof.mts';
import { exchange } from './http.mts';
import type { JsonBody } from './http.mts';
import { runListingProof } from './listing.mts';
import { observeRelease } from './readiness.mts';
import { check, record } from './report.mts';
import type { ProofFields } from './report.mts';
import { PRODUCT_NAME, refusalFields } from './seed.mts';
import { edgeRequest, issueBearer, scopedBearer } from './storefront.mts';
import type { PinnedConfig, StorefrontProofResult, StorefrontRoute } from './storefront.mts';

/*
 * Category, Content and paging in the main DEV run (#1599): each Guest proof runs once, after the timings, as
 * demo-owner on the pinned release and with the release-pinned Storefront Client bearer of every storefront read.
 * A refusal or failure is one FAIL check with its fields; it never stops the run. The proofs make their own records
 * under a fresh run word and retire or withdraw them, as their standalone commands do.
 */

const PHASE = 'storefront';
/** The standalone commands stay within one Guest token; the same bound keeps one stuck proof from holding the run. */
const PROOF_BOUND = Duration.minutes(4);

type GuestProofFailure = GuestProofRefused | HarnessStepError;

interface FailedProof {
  readonly expected?: string;
  readonly fields: ProofFields;
}

const failureOf = (failure: GuestProofFailure): FailedProof => {
  if (Schema.is(GuestProofRefused)(failure)) {
    return { fields: { problem: failure.message } };
  }
  const fields = { ...refusalFields(failure), step: failure.outcome.step };
  return Match.value(failure.outcome).pipe(
    Match.tag('Failed', ({ expected }): FailedProof => ({ expected, fields })),
    Match.orElse((): FailedProof => ({ fields })),
  );
};

/** One Guest proof: PASS with its result fields, or one FAIL with the refusal. Never an exit. */
export const recordProof = <R,>(
  step: string,
  expected: string,
  proof: Effect.Effect<ProofFields, GuestProofFailure, R>,
) =>
  proof.pipe(
    Effect.timeoutOrElse({
      duration: PROOF_BOUND,
      orElse: () => Effect.fail(failed(step, `completion within ${Duration.format(PROOF_BOUND)}`)),
    }),
    Effect.matchEffect({
      onFailure: (failure) => {
        const refused = failureOf(failure);
        return record(check(PHASE, step, 'FAIL', { expected: refused.expected ?? expected, fields: refused.fields }));
      },
      onSuccess: (fields) => record(check(PHASE, step, 'PASS', { fields })),
    }),
  );

const CATEGORY = 'Category results: a new Category is found only while granted, then retired';
const CONTENT = 'Content results: a new article is found only while published and selected';
const PAGING = 'paging: two pages per route, stable totals and facets, cross-route cursor refused';

/** The Guest transport of the main run: the release-pinned bearer, and the release the run is pinned to. */
const guestTransport = (config: PinnedConfig, served: StorefrontProofResult) =>
  Effect.gen(function* transport() {
    const http = yield* HttpClient.HttpClient;
    const bearer = yield* scopedBearer(issueBearer(config, served.client));
    const credential = bearer.pipe(Effect.mapError(() => failed('Storefront Client token', 'a release-pinned bearer')));
    const post = (route: StorefrontRoute, body: JsonBody) =>
      credential.pipe(Effect.flatMap((token) => exchange(http, edgeRequest(config, route, token, body))));
    const unchanged = ({ release }: Effect.Success<typeof observeRelease>) =>
      release?.buildMarker === config.pin.buildMarker
        ? Effect.void
        : Effect.fail(failed('DEV release', 'unchanged build'));
    return { pinned: observeRelease.pipe(Effect.flatMap(unchanged)), post };
  });

const progressCheck = (step: string, detail: string) =>
  record(check(PHASE, step, 'PASS', { fields: detail.length === 0 ? {} : { detail } }));

const runProofs = (
  config: PinnedConfig,
  session: StaffSession,
  served: StorefrontProofResult,
  { pinned, post }: Pick<GuestProofParts, 'pinned' | 'post'>,
) =>
  Effect.gen(function* proofs() {
    const newRunId = SecureRandom.SecureRandom.use((random) => random.uuidV4());
    const parts = { owner: config.accounts.owner, pinned, post, progress: progressCheck, session };
    const catalog = assembleGuestProof({ ...parts, audience: 'catalog', runId: yield* newRunId });
    // The run Product is the unrelated control: never assigned to the new Category, listed under its current word.
    yield* recordProof(
      CATEGORY,
      'the new Category found on both routes only while granted, the run Product still listed',
      proveCategory(catalog, served.productId, served.query).pipe(
        Effect.map(({ categoryId, publicationAttempts }) => ({ categoryId, publicationAttempts })),
      ),
    );
    const content = assembleGuestProof({ ...parts, audience: 'content', runId: yield* newRunId });
    yield* recordProof(
      CONTENT,
      'the new article found only while published and selected, then withdrawn and unset',
      proveContent(content).pipe(Effect.map(({ revisionId }) => ({ revisionId }))),
    );
    // Every run publishes one Product under this name, so the name always spans more than one page of one.
    yield* recordProof(
      PAGING,
      'two consistent pages per route and SEARCH_RESTART_REQUIRED for a Full Search cursor on the listing',
      runListingProof({ pageSize: 1, query: PRODUCT_NAME, read: post }).pipe(
        Effect.tap(() => pinned),
        Effect.map(({ facetBuckets, orderedHits, pagesPerRoute, total }) => ({
          facetBuckets,
          orderedHits,
          pagesPerRoute,
          total,
        })),
      ),
    );
  });

export interface GuestRecordsInput {
  readonly actor: Option.Option<StaffSession>;
  readonly config: PinnedConfig;
  readonly storefront: Option.Option<StorefrontProofResult>;
}

export const runGuestRecords = (input: GuestRecordsInput) =>
  Effect.gen(function* guestRecords() {
    if (Option.isNone(input.actor) || Option.isNone(input.storefront)) {
      for (const step of [CATEGORY, CONTENT, PAGING]) {
        yield* record(
          check(PHASE, step, 'BLOCKED', {
            expected: 'demo-owner signed in and the storefront serving the run Product',
          }),
        );
      }
      return;
    }
    const session = input.actor.value;
    const served = input.storefront.value;
    yield* Effect.scoped(
      guestTransport(input.config, served).pipe(
        Effect.flatMap((transport) => runProofs(input.config, session, served, transport)),
      ),
    );
  });
