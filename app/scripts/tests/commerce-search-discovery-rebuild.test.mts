import { randomUUID } from 'node:crypto';

import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { isDiscoveryRebuildProof } from '../integration/support/commerce-search-discovery-rebuild.mts';
import { runLoss } from './support/commerce-search-discovery-loss.spec.mts';
import { exerciseRebuild } from './support/commerce-search-discovery-rebuild.spec.mts';
import { catalog } from './support/commerce-search-discovery-retail.spec.mts';
import { tenants } from './support/commerce-search-discovery-tenants.spec.mts';

const composition = { revision: 'a'.repeat(64) };
const fixture = Effect.gen(function* fixture() {
  const projectionRevision = `${randomUUID()}:2:4:0`;
  return {
    catalog,
    composition,
    projectionRevision,
    tenants,
    ...(yield* runLoss(projectionRevision)),
  };
});

describe('D26 governed discovery REBUILD', () => {
  it.effect('checks the refused work before submitting the same tuple and auditing the integration receipt', () =>
    Effect.gen(function* governed() {
      const input = yield* fixture;
      const { calls, events, observations, requesterId, requestId, start } = exerciseRebuild(input);
      const pending = yield* start;
      expect(pending.requestId).toBe(requestId);
      expect(events).toEqual(['snapshot', 'Bearer staff', 'snapshot', 'Bearer requester', 'audit']);
      const { legalEntityId, marketId, storefrontAppId, tenantId } = tenants.first;
      const request = { kind: 'REBUILD', languageTag: 'cs-CZ', marketId, storefrontAppId };
      for (const { body, headers, method, url } of calls) {
        expect(method).toBe('POST');
        expect(url).toBe(
          'https://fixture.invalid/commerce-search-api/commerce-search/actions/request-search-projection-work',
        );
        expect(body).toEqual(request);
        expect(headers.get('x-ontos-composition-revision')).toBe(input.composition.revision);
      }
      for (const name of ['idempotency-key', 'x-correlation-id']) {
        const [staff, requester] = calls.map(({ headers }) => headers.get(name));
        expect(staff).toBeTruthy();
        expect(requester).toBeTruthy();
        expect(staff).not.toBe(requester);
        expect(observations[0]).toContain(staff);
        expect(observations[1]).toContain(staff);
        expect(observations[2]).toContain(requester);
      }
      for (const value of [
        requesterId,
        requestId,
        tenantId,
        legalEntityId,
        'REBUILD',
        'cs-CZ',
        marketId,
        storefrontAppId,
      ]) {
        expect(observations[2]).toContain(value);
      }
      const proof = yield* pending.finish(input);
      expect(isDiscoveryRebuildProof(proof, input)).toBe(true);
      expect(isDiscoveryRebuildProof({ ...proof }, input)).toBe(false);
      yield* pending.finish(input).pipe(Effect.flip);
      const other = yield* runLoss(input.projectionRevision);
      for (const change of [
        { catalog: { ...catalog } },
        { initialProjectionRevision: input.projectionRevision },
        { projectionRevision: input.initialProjectionRevision },
        { lossProof: other.lossProof },
        ...['tenantId', 'legalEntityId', 'marketId', 'storefrontAppId'].map((key) => ({
          tenants: { ...tenants, first: { ...tenants.first, [key]: randomUUID() } },
        })),
      ]) {
        expect(isDiscoveryRebuildProof(proof, { ...input, ...change })).toBe(false);
      }
    }),
  );

  it.effect('rejects copied loss receipts and receipts for a different publication', () =>
    Effect.gen(function* invalidLoss() {
      const input = yield* fixture;
      const other = yield* runLoss(`${randomUUID()}:2:4:0`);
      for (const lossProof of [structuredClone(input.lossProof), other.lossProof]) {
        const pending = yield* exerciseRebuild(input).start;
        yield* pending.finish({ lossProof, projectionRevision: input.projectionRevision }).pipe(Effect.flip);
      }
    }),
  );

  it.effect.each([
    'history',
    'status',
    'code',
    'reason',
    'extra',
    'missing',
    'allowed',
    'changed',
    'denied',
    'receipt',
    'audit',
  ] as const)('fails closed on %s', (fault) =>
    Effect.gen(function* reject() {
      const { calls, events, start } = exerciseRebuild(
        { catalog, composition, initialProjectionRevision: `${randomUUID()}:1:2:0`, tenants },
        fault,
      );
      yield* start.pipe(Effect.flip);
      const expected = {
        allowed: 1,
        audit: 2,
        changed: 1,
        code: 1,
        denied: 2,
        extra: 1,
        history: 0,
        missing: 1,
        reason: 1,
        receipt: 2,
        status: 1,
      };
      expect(calls).toHaveLength(expected[fault]);
      expect(events.includes('audit')).toBe(fault === 'audit');
    }),
  );
});
