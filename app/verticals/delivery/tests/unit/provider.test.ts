import type { ProviderPayload } from '../../src/domain/provider-privacy.ts';
import { expect, it } from 'effect-rstest';
import { Effect } from 'effect';
import type { ProviderHealthObservation, ProviderRoute } from '../../shared/domain/provider.ts';
import { reduceProviderAlerts, validProviderRoutes } from '../../src/domain/provider.ts';
import { mapProviderEvidence, providerHealthResult } from '../../src/domain/provider-mapping.ts';
import { transmitProviderData, ProviderDisclosureDenied } from '../../src/domain/provider-privacy.ts';

const validUntil = Number.MAX_SAFE_INTEGER;
const route: ProviderRoute = {
  accountRef: 'a',
  channel: 'B2C',
  country: 'CZ',
  credentialRef: 'vault',
  enabled: true,
  environment: 'TEST',
  family: 'SERVICE',
  kind: 'HOME',
  legalEntityId: 'l',
  marketId: 'm',
  methodRef: 'method',
  path: 'SYMMY',
  revision: '1',
  routeRef: 'r',
  serviceRef: 's',
  sourceRef: 'carrier',
  storefrontId: 'sf',
  symmyAvailable: true,
  tenantId: 't',
  validUntil,
};
const check = { now: 5, operation: 'SERVICE', route, targetRef: 'purchase-1' } as const;
const proof = {
  observedAt: 2,
  operation: 'SERVICE',
  revision: '1',
  route,
  status: 'SUPPORTED',
  targetRef: check.targetRef,
  validUntil: 10,
} as const;
const packed = { grams: 100, heightMm: 5, lengthMm: 6, widthMm: 7 };
const limits = { documentRef: 'doc', maximum: packed, revision: '2', source: 'OFFICIAL_TERMS', validUntil: 8 } as const;
const directoryRoute = { ...route, family: 'DIRECTORY', kind: 'PICKUP' } as const;
it('binds one route per source and family and isolates legal entities', () => {
  const direct = { ...route, accountRef: 'b', path: 'DIRECT', symmyAvailable: false } as const;
  expect(validProviderRoutes([route, direct])).toBe(false);
  expect(validProviderRoutes([route, { ...direct, legalEntityId: 'other' }])).toBe(true);
  expect(validProviderRoutes([{ ...direct, symmyAvailable: true }])).toBe(false);
  for (const changed of [
    { accountRef: 'b' },
    { environment: 'PRODUCTION' as const },
    { tenantId: 'foreign' },
    { serviceRef: 'other' },
    { revision: '2' },
  ]) {
    expect(mapProviderEvidence(check, { ...proof, route: { ...route, ...changed } }).status).toBe('UNVERIFIED');
  }
});
it('uses packed dimensions and never extends evidence', () => {
  expect(mapProviderEvidence(check, proof).status).toBe('MISSING_INPUT');
  expect(mapProviderEvidence({ ...check, packed }, proof).status).toBe('INCOMPLETE');
  expect(mapProviderEvidence(check, { ...proof, packedLimitsRequired: false }).status).toBe('SUPPORTED');
  expect(mapProviderEvidence(check, { ...proof, limits, packedLimitsRequired: false }).status).toBe('INCOMPLETE');
  const data = { ...proof, limits };
  expect(mapProviderEvidence(check, data).status).toBe('MISSING_INPUT');
  expect(mapProviderEvidence({ ...check, packed }, data)).toMatchObject({ status: 'SUPPORTED', validUntil: 8 });
  expect(mapProviderEvidence({ ...check, packed: { ...packed, widthMm: 8 } }, data).status).toBe('REJECTED');
  expect(mapProviderEvidence({ ...check, now: 8, packed }, data).status).toBe('STALE');
  for (const status of ['UNSUPPORTED', 'OUTAGE', 'REJECTED', 'INCOMPLETE', 'CONFIGURATION'] as const) {
    expect(mapProviderEvidence({ ...check, packed }, { ...data, status }).status).toBe(status);
  }
});
it('requires matching endpoint weight, service decision and exact band', () => {
  const weight = { unit: 'G', value: 100 } as const;
  const request = { ...check, operation: 'BAND', weight } as const;
  const data = { ...proof, operation: 'BAND' } as const;
  const band = { aboveExclusive: 50, id: 'b', serviceAllowed: true, termsRef: 'doc', throughInclusive: 100, weight };
  expect(mapProviderEvidence(request, data).status).toBe('UNVERIFIABLE');
  expect(mapProviderEvidence(request, { ...data, band }).status).toBe('SUPPORTED');
  expect(mapProviderEvidence(request, { ...data, band: { ...band, serviceAllowed: false } }).status).toBe('REJECTED');
  expect(mapProviderEvidence({ ...request, weight: { ...weight, value: 101 } }, { ...data, band }).status).toBe(
    'UNVERIFIABLE',
  );
});
it('requires server verification for a specific current point', () => {
  const point = { address: 'A', id: '1', revision: '1', status: 'ACTIVE', validUntil: 8 } as const;
  const request = { ...check, candidate: point, operation: 'POINT', route: directoryRoute } as const;
  const data = { ...proof, operation: 'POINT', point, route: directoryRoute } as const;
  expect(mapProviderEvidence(request, data).status).toBe('SUPPORTED');
  expect(mapProviderEvidence(request, { ...data, point: { ...point, address: 'B' } }).status).toBe('STALE');
  expect(mapProviderEvidence(request, { ...data, point: { ...point, id: '2' } }).status).toBe('UNVERIFIED');
  expect(mapProviderEvidence(request, { ...data, point: { ...point, status: 'REMOVED' } }).status).toBe('REJECTED');
  const page = { count: 2, coverage: 'FULL', limit: 2, offset: 0, pickupDestinations: [point] } as const;
  const list = { ...request, operation: 'DIRECTORY' } as const;
  const evidence = { ...data, operation: 'DIRECTORY' } as const;
  expect(mapProviderEvidence(list, { ...evidence, directory: page }).status).toBe('INCOMPLETE');
  expect(mapProviderEvidence(list, { ...evidence, directory: { ...page, offset: 1 } }).status).toBe('SUPPORTED');
  const directory = {
    count: 20,
    coverage: 'PARTIAL',
    limit: 1,
    offset: 0,
    pickupDestinations: [point],
    reason: 'REGION',
  } as const;
  expect(
    mapProviderEvidence({ ...request, operation: 'DIRECTORY' }, { ...data, directory, operation: 'DIRECTORY' }),
  ).toMatchObject({ directory, status: 'PARTIAL' });
});
it('checks collection per selection in minor units', () => {
  const selected = { ...route, family: 'COLLECTION' } as const;
  const payment = { amountMinor: 100, currency: 'CZK', method: 'CARD' } as const;
  const request = { ...check, operation: 'COLLECTION', payment, route: selected } as const;
  const data = {
    ...proof,
    collection: [{ currency: 'CZK', limitMinor: 100, method: 'CARD', restrictions: [] }],
    operation: 'COLLECTION',
    route: selected,
  } as const;
  expect(mapProviderEvidence(request, data).status).toBe('SUPPORTED');
  const restricted = { ...data, collection: [{ ...data.collection[0], restrictions: ['identity'] }] };
  expect(mapProviderEvidence(request, restricted).status).toBe('UNVERIFIABLE');
  expect(
    mapProviderEvidence({ ...request, payment: { ...payment, satisfiedRestrictions: ['identity'] } }, restricted)
      .status,
  ).toBe('SUPPORTED');
  expect(mapProviderEvidence({ ...request, payment: { ...payment, amountMinor: 101 } }, data).status).toBe('REJECTED');
});
it('deduplicates incidents until exact recovery and opens a new episode', () => {
  const fault: ProviderHealthObservation = {
    correlationRef: 'c',
    coverage: 'NONE',
    observedAt: 1,
    operation: 'SERVICE',
    origin: 'UNKNOWN',
    outcome: 'OUTAGE',
    retryable: true,
    route,
    validUntil: 8,
  };
  const recovery = { ...fault, coverage: 'FULL', observedAt: 3, outcome: 'RECOVERED' } as const;
  const history = [
    fault,
    { ...fault, observedAt: 2 },
    { ...recovery, route: { ...route, accountRef: 'x' } },
    { ...recovery, operation: 'BAND' },
  ] as const;
  expect(reduceProviderAlerts(history)).toMatchObject([{ observedAt: 2, openedAt: 1, outcome: 'OUTAGE' }]);
  expect(reduceProviderAlerts([recovery, ...history])).toMatchObject([{ outcome: 'RECOVERED' }]);
  expect(reduceProviderAlerts([...history, recovery, { ...fault, observedAt: 4 }])).toMatchObject([{ openedAt: 4 }]);
  expect(reduceProviderAlerts(history)[0]).not.toHaveProperty('credentialRef');
});
it.effect('rechecks disclosure immediately before each minimized widget handoff', () =>
  Effect.gen(function* disclosure() {
    const grant = {
      actor: { kind: 'PUBLIC' },
      payload: { area: 'CZ' },
      processing: 'REQUIRED',
      purpose: 'WIDGET',
      recipientRef: 'widget',
      route: directoryRoute,
      targetRef: 'region',
      validUntil,
    } as const;
    const input = { area: 'CZ', secret: 'private' };
    const sent: ProviderPayload[] = [];
    const send = (payload: ProviderPayload) => Effect.sync(() => sent.push(payload));
    for (const outcome of ['NOT_ALLOWED', 'INDETERMINATE'] as const) {
      const denied = yield* Effect.flip(
        transmitProviderData(grant, grant, input, () => Effect.succeed({ outcome, validUntil }), send),
      );
      expect(denied.reason).toBe(outcome);
    }
    const unavailable = yield* Effect.flip(
      transmitProviderData(
        grant,
        grant,
        input,
        () => Effect.fail(new ProviderDisclosureDenied({ reason: 'UNAVAILABLE' })),
        send,
      ),
    );
    expect(unavailable.reason).toBe('UNAVAILABLE');
    const allow = () => Effect.succeed({ outcome: 'ALLOWED', validUntil } as const);
    yield* Effect.flip(transmitProviderData(grant, { ...grant, recipientRef: 'erp' }, input, allow, send));
    expect(sent).toHaveLength(0);
    yield* transmitProviderData(grant, grant, input, allow, send);
    expect(sent).toEqual([{ area: 'CZ' }]);
  }),
);

const send = () => Effect.succeed('sent');
const expired = () => Effect.succeed({ outcome: 'ALLOWED', validUntil: 0 } as const);
it.effect('binds a direct disclosure to guest continuity, exact payload and current eligibility', () =>
  Effect.gen(function* guestDisclosure() {
    const direct = { ...route, path: 'DIRECT', symmyAvailable: false } as const;
    const payload = { area: 'CZ', unit: 'G', value: '100.000000000000001' } as const;
    const grant = {
      actor: { contextRef: 'purchase', continuity: true, guestRef: 'guest', kind: 'GUEST' },
      payload,
      processing: 'REQUIRED',
      purpose: 'BAND',
      recipientRef: 'carrier',
      route: direct,
      targetRef: 'purchase',
      validUntil,
    } as const;
    const allow = () => Effect.succeed({ outcome: 'ALLOWED', validUntil } as const);
    const stale = yield* Effect.flip(transmitProviderData(grant, grant, payload, expired, send));
    expect(stale.reason).toBe('STALE');
    const disconnected = { ...grant, actor: { ...grant.actor, continuity: false } };
    yield* Effect.flip(transmitProviderData(disconnected, grant, payload, allow, send));
    yield* Effect.flip(transmitProviderData(grant, grant, { ...payload, value: 101 }, allow, send));
    yield* Effect.flip(
      transmitProviderData(grant, { ...grant, route: { ...direct, tenantId: 'foreign' } }, payload, allow, send),
    );
    expect(yield* transmitProviderData(grant, grant, payload, allow, send)).toBe('sent');
  }),
);

it('applies each service boundary without rounding purchase weight', () => {
  const weight = { unit: 'KG', value: '5.0' } as const;
  const terms = { id: 'b', serviceAllowed: true, termsRef: 'doc', weight };
  const request = { ...check, operation: 'BAND', weight } as const;
  const data = { ...proof, operation: 'BAND' } as const;
  const first = { ...terms, aboveExclusive: 0, throughInclusive: 5 };
  expect(mapProviderEvidence(request, { ...data, band: first }).status).toBe('SUPPORTED');
  const other = { ...route, serviceRef: 'other' };
  const second = { ...terms, aboveInclusive: 5, id: 'b2', throughExclusive: 5.5 };
  expect(mapProviderEvidence({ ...request, route: other }, { ...data, band: second, route: other }).status).toBe(
    'SUPPORTED',
  );
  const fractional = { ...weight, value: '5.00000000000000001' };
  expect(
    mapProviderEvidence({ ...request, weight: fractional }, { ...data, band: { ...first, weight: fractional } }).status,
  ).toBe('UNVERIFIABLE');
  expect(
    mapProviderEvidence({ ...request, weight: fractional }, { ...data, band: { ...second, weight: fractional } })
      .status,
  ).toBe('SUPPORTED');
  const upper = { ...weight, value: 5.5 };
  expect(
    mapProviderEvidence({ ...request, weight: upper }, { ...data, band: { ...second, weight: upper } }).status,
  ).toBe('UNVERIFIABLE');
  expect(
    mapProviderEvidence({ ...request, weight: { ...weight, value: '0.0' } }, { ...data, band: first }).status,
  ).toBe('MISSING_INPUT');
});

it('keeps transport failures separate from purchase decisions and incomplete results', () => {
  for (const status of [
    'REJECTED',
    'CONFIGURATION',
    'MISSING_INPUT',
    'INCOMPLETE',
    'UNSUPPORTED',
    'SUPPORTED',
  ] as const) {
    expect(providerHealthResult(check, { ...proof, status }, 'trace').observation).toBeUndefined();
  }
  const outage = { ...proof, status: 'OUTAGE' } as const;
  expect(providerHealthResult(check, { ...outage, validUntil: check.now }, 'trace').observation).toBeUndefined();
  const fault = providerHealthResult(check, outage, 'trace', 'SOURCE').observation;
  const recovery = providerHealthResult(
    check,
    { ...proof, observedAt: 3, packedLimitsRequired: false },
    'ok',
  ).observation;
  expect(fault).toBeDefined();
  expect(recovery).toBeDefined();
  if (fault === undefined || recovery === undefined) {
    return;
  }
  const history = [
    fault,
    { ...recovery, observedAt: fault.observedAt },
    { ...recovery, route: { ...route, sourceRef: 'other' } },
    { ...recovery, route: { ...route, environment: 'PRODUCTION' } },
    { ...recovery, route: { ...route, routeRef: 'other' } },
  ] as const;
  expect(reduceProviderAlerts(history, route)).toMatchObject([{ origin: 'UNKNOWN', outcome: 'OUTAGE' }]);
  expect(reduceProviderAlerts(history.toReversed(), route)).toEqual(reduceProviderAlerts(history, route));
  expect(reduceProviderAlerts([fault], { ...route, tenantId: 'other' })).toEqual([]);
  expect(reduceProviderAlerts([fault], { ...route, legalEntityId: 'other' })).toEqual([]);
  expect(reduceProviderAlerts([{ ...fault, correlationRef: 'unsafe@example.test' }])).toEqual([]);
  expect(reduceProviderAlerts([recovery, fault])).toMatchObject([{ nextStep: 'NONE', outcome: 'RECOVERED' }]);
});

it('retains the directory coverage reason without exposing area or pickup data', () => {
  const request = {
    ...check,
    operation: 'DIRECTORY',
    route: { ...route, family: 'DIRECTORY', kind: 'PICKUP' },
  } as const;
  const page = { count: 1, coverage: 'PARTIAL', limit: 1, offset: 0, pickupDestinations: [] } as const;
  for (const reason of ['TEMPORARY', 'REGION', 'UNSUPPORTED'] as const) {
    const { observation } = providerHealthResult(
      request,
      { ...proof, ...request, directory: { ...page, reason } },
      'trace',
    );
    expect(observation).toBeDefined();
    if (observation !== undefined) {
      expect(reduceProviderAlerts([observation])).toMatchObject([
        { directoryReason: reason, nextStep: reason === 'TEMPORARY' ? 'RETRY' : 'CHECK_ROUTE' },
      ]);
      expect(observation).not.toHaveProperty('targetRef');
    }
  }
});
