import { Layer, Effect, Result, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';
import { openShellClient } from '../search-local/session.mts';
import { provisionBusinessCompanies } from './business-companies.mts';

const id = (n: number) => `95cd8479-ca6c-4054-8791-${String(n).padStart(12, '0')}`;
const tenantId = id(1);
const sellingLegalEntityId = id(2);
const validFrom = '2026-01-01T00:00:00.000Z';
const compositionRevision = 'a'.repeat(64);
const shellOrigin = 'https://shell.invalid';
const ref = (kind: string, n: number, moduleId = 'party.registry') => ({
  moduleId,
  resourceId: id(n),
  resourceType: `${moduleId}.${kind}`,
  tenantId,
});
const profileRef = (n: number) => ref('counterparty-purchasing-profile', n, 'commerce.customer-context');
const legalEntityRef = ref('legal-entity', 2, 'core.identity');
const receipts = (n: number) => {
  const partyRef = ref('party', n);
  return [
    { decisionRef: ref('party-match-decision', n + 1), outcome: 'CREATED', partyRef },
    {
      counterpartyCreated: true,
      counterpartyRef: ref('counterparty', n + 2),
      legalEntityRef,
      partyRef,
      rolePeriodCreated: true,
      rolePeriodRef: ref('counterparty-role-period', n + 3),
      roleType: 'CUSTOMER',
      validFrom,
      validTo: null,
    },
    {
      outcome: 'PROFILE_CREATED',
      profileRef: profileRef(n + 4),
      revision: 1,
      state: 'ACTIVE',
    },
  ];
};
const subject = (n: number) => ({
  counterpartyRef: ref('counterparty', n + 2),
  kind: 'COUNTERPARTY',
  sellingLegalEntityRef: legalEntityRef,
});
const role = (n: number) => ({
  provenance: { evidenceReference: 'contract', method: 'SIGNED_CONTRACT', source: 'proof' },
  recordedAt: validFrom,
  rolePeriodRef: ref('counterparty-role-period', n + 3),
  roleType: 'CUSTOMER',
  state: 'ACTIVE',
  validFrom,
  validTo: null,
});
const projection = (n: number) => ({
  archived: false,
  canonicalPartyRef: ref('party', n),
  partyType: 'ORGANIZATION',
  storedPartyRef: ref('party', n),
});
const defaultRun = { runId: id(4), validFrom };
const exercise = (changeAt = -1, patch: Readonly<Record<string, Schema.Json>> = {}, run = defaultRun) =>
  Effect.gen(function* simulate() {
    yield* TestClock.setTime(1_767_225_600_000);
    const customers: Schema.JsonObject[] = [];
    const reads: Schema.JsonObject[] = [];
    const replies = [...receipts(10), ...receipts(20)];
    const writes: Schema.JsonObject[] = [];
    const keys = new Set<string | null>();
    const send: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const body = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))(await request.text());
      if (request.url.endsWith('/gateway-context')) {
        expect(body['legalEntityId']).toBe(sellingLegalEntityId);
        return Response.json({
          apiBaseUrl: `/${Schema.decodeUnknownSync(Schema.String)(body['audience'])}-api`,
          compositionRevision,
          expiresAt: 2_000_000_000,
          token: 'unused',
        });
      }
      if (request.url.endsWith('/reads/counterparty-read')) {
        const n = customers.length === 0 ? 10 : 20;
        customers.push(body);
        const response = {
          counterpartyRef: ref('counterparty', n + 2),
          createdAt: validFrom,
          currentRoles: [role(n)],
          legalEntityRef,
          party: projection(n),
        };
        return Response.json(changeAt === -4 ? { ...response, ...patch } : response);
      }
      if (request.url.endsWith('/reads/customer-profile-read')) {
        const n = reads.length === 0 ? 10 : 20;
        reads.push(body);
        if (changeAt === -3) {
          return Response.json({ detail: 'private-owner-detail' }, { status: 403 });
        }
        const stored = {
          createdAt: validFrom,
          kind: 'COUNTERPARTY',
          profileRef: profileRef(n + 4),
          revision: 1,
          state: 'ACTIVE',
          stateChangedAt: validFrom,
          subject: subject(n),
          updatedAt: validFrom,
        };
        return Response.json({
          _tag: 'PROFILE_AVAILABLE',
          completeness: 'FULL',
          profile: changeAt === -2 ? { ...stored, ...patch } : stored,
          provenance: [],
          unavailableSections: [],
        });
      }
      const index = writes.length;
      writes.push(body);
      keys.add(request.headers.get('idempotency-key'));
      return Response.json(index === changeAt ? { ...replies[index], ...patch } : replies[index]);
    };
    return yield* Effect.gen(function* invoke() {
      const client = yield* openShellClient(shellOrigin);
      const result = yield* Effect.result(
        provisionBusinessCompanies({
          ...run,
          sellingLegalEntityId,
          session: {
            client,
            compositionRevision,
            email: 'owner@example.invalid',
            principalId: id(3),
            shellOrigin,
            tenantId,
          },
        }),
      );
      return { customers, keys, reads, result, writes };
    }).pipe(
      Effect.provideContext(yield* Layer.build(FetchHttpClient.layer)),
      Effect.provideService(FetchHttpClient.Fetch, send),
    );
  });
it.effect('binds two independent new CUSTOMER relationships and profiles to the selected seller', () =>
  Effect.gen(function* pair() {
    const { customers, keys, reads, result, writes } = yield* exercise();
    const companies = Result.getOrThrow(result);
    expect(customers).toEqual([10, 20].map((n) => ({ counterpartyRef: ref('counterparty', n + 2) })));
    expect(reads).toEqual(
      [10, 20].map((n) => ({
        authorizationSubject: subject(n),
        profileRef: {
          ...profileRef(n + 4),
          kind: 'COUNTERPARTY',
        },
      })),
    );
    expect(keys.size).toBe(6);
    expect(companies.companyA.counterpartyRef).toEqual(ref('counterparty', 12));
    expect(companies.companyB.profileRef.resourceId).toBe(id(24));
    for (const [index, n] of [
      [0, 10],
      [3, 20],
    ] as const) {
      expect(writes[index + 1]).toMatchObject({ partyRef: ref('party', n), validFrom });
      expect(writes[index + 1]?.['customerEvidence']).not.toEqual(writes[index + 1]?.['counterpartyProvenance']);
      expect(writes[index + 2]).toEqual({
        effectiveAt: validFrom,
        subject: {
          counterpartyRef: ref('counterparty', n + 2),
          kind: 'COUNTERPARTY',
          sellingLegalEntityRef: legalEntityRef,
        },
        trigger: 'AUTHORIZED_ONBOARDING',
      });
    }
  }),
);
it.effect('stops at the first refused, reused, ambiguous or misbound receipt', () =>
  Effect.gen(function* stop() {
    for (const [index, patch] of [
      [0, { caseRef: ref('duplicate-candidate-case', 50), outcome: 'AMBIGUOUS' }],
      [0, { partyRef: { ...ref('party', 10), tenantId: id(9) } }],
      [1, { legalEntityRef: { ...legalEntityRef, resourceId: id(9) } }],
      [1, { partyRef: ref('party', 11) }],
      [1, { rolePeriodCreated: false }],
      [1, { counterpartyCreated: false }],
      [1, { roleType: 'SUPPLIER' }],
      [1, { validTo: validFrom }],
      [2, { state: 'SUSPENDED' }],
      [2, { outcome: 'PROFILE_ALREADY_EXISTS_ACTIVE' }],
      [3, { partyRef: ref('party', 10) }],
      [4, { counterpartyRef: ref('counterparty', 12) }],
      [5, { profileRef: profileRef(14) }],
    ] as const) {
      const { result, writes } = yield* exercise(index, patch);
      expect(Result.isFailure(result)).toBe(true);
      expect(writes).toHaveLength(index + 1);
    }
  }),
);

it.effect('rejects nonopaque IDs and invalid or future instants before writing', () =>
  Effect.gen(function* invalid() {
    for (const run of [
      { runId: 'owner@example.invalid', validFrom },
      ...['2026-01-01T00:00:00.001Z', '2025-02-30T00:00:00.000Z', 'invalid'].map((value) => ({
        runId: id(4),
        validFrom: value,
      })),
    ]) {
      const { result, writes } = yield* exercise(-1, {}, run);
      expect(Result.isFailure(result)).toBe(true);
      expect(writes).toHaveLength(0);
    }
  }),
);
it.effect('rejects stale or changed owner bindings without reactivation', () =>
  Effect.gen(function* stale() {
    for (const patch of [
      { revision: 2 },
      { state: 'SUSPENDED' },
      { subject: subject(20) },
      { subject: { ...subject(10), sellingLegalEntityRef: { ...legalEntityRef, resourceId: id(9) } } },
      { profileRef: profileRef(24) },
    ] as const) {
      const { result, writes } = yield* exercise(-2, patch);
      expect(Result.isFailure(result)).toBe(true);
      expect(writes).toHaveLength(3);
    }
  }),
);
it.effect('keeps owner response details out of failures', () =>
  Effect.gen(function* privacy() {
    const { result } = yield* exercise(-3);
    if (Result.isSuccess(result)) {
      throw new Error('expected refusal');
    }
    expect(result.failure.outcome).toMatchObject({
      expected: 'verified company pair',
      observed: 'owner check failed',
      phase: 'storefront',
      step: 'company provisioning',
    });
  }),
);

it.effect('checks current eligibility rather than requiring the original period on replay', () =>
  Effect.gen(function* replay() {
    const future = '2026-01-01T00:00:00.001Z';
    const active = role(30);
    const { result } = yield* exercise(-4, {
      currentRoles: [
        { ...active, validTo: future },
        { ...role(40), roleType: 'SUPPLIER' },
      ],
    });
    expect(Result.isSuccess(result)).toBe(true);
    for (const patch of [
      { counterpartyRef: ref('counterparty', 22) },
      { counterpartyRef: { ...ref('counterparty', 12), tenantId: id(9) } },
      { legalEntityRef: { ...legalEntityRef, resourceId: id(9) } },
      { legalEntityRef: { ...legalEntityRef, tenantId: id(9) } },
      { party: { ...projection(10), archived: true } },
      ...['canonicalPartyRef', 'storedPartyRef'].map((key) => ({
        party: { ...projection(10), [key]: { ...ref('party', 10), tenantId: id(9) } },
      })),
      ...[
        [],
        [active, role(40)],
        [{ ...active, state: 'ENDED' }],
        [{ ...active, roleType: 'SUPPLIER' }],
        [{ ...active, validTo: validFrom }],
        [{ ...active, validFrom: future }],
        [{ ...active, recordedAt: future }],
        [active, { ...role(40), rolePeriodRef: { ...role(40).rolePeriodRef, tenantId: id(9) }, roleType: 'SUPPLIER' }],
      ].map((currentRoles) => ({ currentRoles })),
    ]) {
      const attempt = yield* exercise(-4, patch);
      expect(Result.isFailure(attempt.result)).toBe(true);
      expect(attempt.writes).toHaveLength(2);
    }
  }),
);
