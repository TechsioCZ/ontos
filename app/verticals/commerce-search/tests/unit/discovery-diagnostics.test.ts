import {
  makeStorefrontProblem,
  StorefrontProblemSchema,
  storefrontProblemCatalogue,
} from '../../../../packages/commerce-storefront-api-contracts/src/index.ts';
import { Effect, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  SearchProjectionStatusRequestSchema,
  SearchProjectionStatusResponseSchema,
  searchProjectionStatusOperation,
} from '../../shared/apis/search-projection-status.ts';
import { CONFIGURATION_READ_PARSE_OPTIONS } from '../../shared/configuration-contracts.ts';
import { mapDiscoveryOutcome, QueryUnavailable } from '../../src/query/outcome.ts';
import { decodeSuggestions } from '../../src/query/request.ts';

const correlationId = 'discovery-1709';
const instant = '2026-12-04T10:15:00.000Z';
const laneId = '11111111-1111-4111-8111-111111111111';
const lane = { laneId, profileFingerprint: 'a'.repeat(64), state: 'SERVING' };
// A superseded lane the slice retired: the operator reads how far the removal of its stored index got.
const retiredLane = {
  laneId: '66666666-6666-4666-8666-666666666666',
  profileFingerprint: 'c'.repeat(64),
  reclamation: { failedAttempts: 2, failure: 'CORE_REFUSED', retryAt: instant, state: 'PENDING' },
  state: 'RETIRED',
};
const run = {
  failure: { code: 'UNAVAILABLE', failedAttempts: 1, lastAttemptAt: instant, owner: 'catalog', pagesStaged: 0 },
  finishedAt: instant,
  laneId,
  runId: '22222222-2222-4222-8222-222222222222',
  startedAt: instant,
  status: 'ACTIVATED',
};
const groupUnit = {
  coveredAt: instant,
  groupKind: 'CATEGORIES',
  languageTag: 'cs-CZ',
  profileFingerprint: 'b'.repeat(64),
  rebuilding: false,
  skippedCount: 0,
  state: 'SERVING',
  storefrontAppId: 'shop-cz',
  unitId: '44444444-4444-4444-8444-444444444444',
};
const slice = {
  categoryUnitId: groupUnit.unitId,
  contentUnitId: '55555555-5555-4555-8555-555555555555',
  freshness: 'READY',
  lanes: [lane, retiredLane],
  languageTag: 'cs-CZ',
  lastVerifiedAt: instant,
  marketId: 'cz-retail',
  runs: [run],
  servingLaneId: laneId,
  sliceId: '33333333-3333-4333-8333-333333333333',
  state: 'ACTIVE',
  storefrontAppId: 'shop-cz',
};
const status = {
  groupUnits: [groupUnit, { ...groupUnit, groupKind: 'CONTENT', unitId: '55555555-5555-4555-8555-555555555555' }],
  nextReconciliationAt: instant,
  reconciliationIntervalMs: 900_000,
  runnerHeartbeatAt: instant,
  slices: [slice],
};
const privateFields = {
  history: ['prior search'],
  legalEntityId: laneId,
  principalId: laneId,
  query: 'private search',
  queryHash: 'b'.repeat(64),
  tenantId: laneId,
};
const problems = [
  ['REQUEST_INVALID', 400, 'StorefrontInvalidRequestProblem', 'CORRECT_REQUEST'],
  ['STOREFRONT_NOT_PERMITTED', 403, 'StorefrontForbiddenProblem', 'NONE'],
  ['OWNER_SERVICE_TIMEOUT', 504, 'StorefrontTimeoutProblem', 'RETRY_READ'],
  ['SEARCH_UNAVAILABLE', 503, 'StorefrontUnavailableProblem', 'RETRY_READ'],
  ['REQUEST_LIMIT_EXCEEDED', 429, 'StorefrontRetryableRateLimitedProblem', 'RETRY_AFTER_DELAY'],
] as const;

describe('D26 discovery diagnostics #1709', () => {
  it.effect(
    'H6-01: storefront problems distinguish invalid, denied, timeout, outage and delayed retry without retaining inputs',
    () =>
      Effect.gen(function* safeProblems() {
        for (const [code, httpStatus, tag, recovery] of problems) {
          const cause = { code, ...privateFields, ...status, detail: privateFields.query };
          const problem = yield* makeStorefrontProblem(cause, correlationId);
          const words = code.toLowerCase().split('_');
          const entry = storefrontProblemCatalogue[code];
          expect(entry.recovery).toBe(recovery);
          const expected = {
            _tag: tag,
            code,
            correlationId,
            detail: entry.csCZ,
            messageKey: entry.messageKey,
            severity: 'error',
            status: httpStatus,
            title: words.join(' '),
            type: `https://ontos.dev/problems/commerce-storefront/${words.join('-')}`,
          };
          expect(yield* Schema.encodeEffect(StorefrontProblemSchema)(problem)).toEqual(
            httpStatus === 400 || httpStatus === 403 ? expected : { ...expected, retryable: true },
          );
        }
      }),
  );

  it.effect('H6-04: public diagnostics exclude operator fields, even when supplied individually', () =>
    Effect.gen(function* publicBoundary() {
      const intent = yield* decodeSuggestions({ languageTag: slice.languageTag, query: privateFields.query });
      const disabled = { kind: 'disabled', setting: 'TENANT' };
      expect(yield* mapDiscoveryOutcome(intent, disabled)).toEqual({ state: 'disabled' });
      const decode = Schema.decodeUnknownOption(StorefrontProblemSchema, { onExcessProperty: 'error' });
      const problem = yield* makeStorefrontProblem({ code: 'SEARCH_UNAVAILABLE' }, correlationId);
      const encoded = yield* Schema.encodeEffect(StorefrontProblemSchema)(problem);
      expect(Option.isSome(decode(encoded))).toBe(true);
      for (const [key, value] of Object.entries({
        ...status,
        ...slice,
        ...retiredLane,
        ...run,
        ...privateFields,
      })) {
        if (key !== 'status') {
          expect(Option.isNone(decode({ ...encoded, [key]: value }))).toBe(true);
        }
        const failure = yield* mapDiscoveryOutcome(intent, { ...disabled, [key]: value }).pipe(Effect.flip);
        expect(Schema.is(QueryUnavailable)(failure)).toBe(true);
        expect(
          Object.keys(
            yield* Schema.encodeEffect(QueryUnavailable)(yield* Schema.decodeUnknownEffect(QueryUnavailable)(failure)),
          ).toSorted(),
        ).toEqual(['_tag', 'code', 'retryable']);
      }
    }),
  );

  it('H6-04: operator v1 accepts no caller scope and returns only projection metadata', () => {
    expect(searchProjectionStatusOperation.provider).toEqual({
      entrypointKey: 'commerce.search.api.search-projection-status',
      moduleId: 'commerce.search',
      schemaVersion: '1',
    });
    const { fields } = SearchProjectionStatusResponseSchema;
    const sliceFields = fields.slices.value.fields;
    expect(Object.keys(fields).toSorted()).toEqual(Object.keys(status).toSorted());
    expect(Object.keys(sliceFields).toSorted()).toEqual(Object.keys(slice).toSorted());
    expect(Object.keys(sliceFields.lanes.value.fields).toSorted()).toEqual(Object.keys(retiredLane).toSorted());
    expect(Object.keys(sliceFields.runs.value.fields).toSorted()).toEqual(Object.keys(run).toSorted());
    expect(Object.keys(fields.groupUnits.value.fields).toSorted()).toEqual(Object.keys(groupUnit).toSorted());
    const request = Schema.decodeUnknownOption(SearchProjectionStatusRequestSchema);
    expect(Option.isSome(request({}))).toBe(true);
    const decode = Schema.decodeUnknownOption(SearchProjectionStatusResponseSchema, CONFIGURATION_READ_PARSE_OPTIONS);
    const decoded = Option.getOrThrow(decode(status));
    expect(Schema.encodeSync(SearchProjectionStatusResponseSchema)(decoded)).toEqual(status);
    for (const [key, value] of Object.entries(privateFields)) {
      const extra = { [key]: value };
      expect(Option.isNone(request(extra))).toBe(true);
      for (const candidate of [
        { ...status, ...extra },
        { ...status, slices: [{ ...slice, ...extra }] },
        { ...status, slices: [{ ...slice, lanes: [{ ...lane, ...extra }] }] },
        { ...status, slices: [{ ...slice, runs: [{ ...run, ...extra }] }] },
      ]) {
        expect(Option.isNone(decode(candidate))).toBe(true);
      }
    }
  });
});
