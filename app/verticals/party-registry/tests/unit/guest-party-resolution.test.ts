import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { makeTestDatabase } from '../../../../packages/core-runtime/tests/support/database.ts';
import { PartyEvidenceEvaluationSchema } from '../../shared/domain/identity-contracts.ts';
import {
  classifyGuestPartyResolution,
  qualifyGuestIdentityDecision,
  resolveGuestPartyEvidence,
} from '../../src/services/guest-party-resolution.service.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const partyId = '20000000-0000-4000-8000-000000000002';

const party = (partyType: 'ORGANIZATION' | 'PERSON' | 'UNRESOLVED' = 'PERSON') => ({
  archived: false,
  partyId,
  partyType,
});

const base = {
  cases: [],
  partyIds: [partyId],
  identityProofs: [{ created: true, decisionId: 'accepted-owner-decision', partyId, subjectKey: 'same-subject' }],
  parties: [party()],
  tenantId,
} as const;

it('returns an existing owner only for a single active Party identity', () => {
  expect(classifyGuestPartyResolution(base)).toEqual({
    outcome: 'EXISTING_PARTY_RESOLVED',
    partyRef: {
      moduleId: 'party.registry',
      resourceId: partyId,
      resourceType: 'party.registry.party',
      tenantId,
    },
  });
});

it('keeps unresolved Party ownership typed instead of asking CCC to infer it', () => {
  expect(classifyGuestPartyResolution({ ...base, parties: [party('UNRESOLVED')] })).toEqual({
    outcome: 'UNRESOLVED_PARTY_CREATED',
    partyRef: {
      moduleId: 'party.registry',
      resourceId: partyId,
      resourceType: 'party.registry.party',
      tenantId,
    },
  });
});

it('returns a scoped review case when owner evidence is still ambiguous', () => {
  expect(
    classifyGuestPartyResolution({
      ...base,
      cases: [
        {
          caseId: '30000000-0000-4000-8000-000000000003',
          lifecycleState: 'OPEN',
          resolutionOutcome: null,
          selectedPartyId: null,
        },
      ],
    }),
  ).toEqual({
    caseRef: {
      moduleId: 'party.registry',
      resourceId: '30000000-0000-4000-8000-000000000003',
      resourceType: 'party.registry.duplicate-candidate-case',
      tenantId,
    },
    outcome: 'AMBIGUOUS_MATCH',
  });
});

it('fails closed when accepted evidence points at competing or unavailable owners', () => {
  expect(
    classifyGuestPartyResolution({
      ...base,
      partyIds: [partyId, '40000000-0000-4000-8000-000000000004'],
    }),
  ).toEqual({ outcome: 'PARTY_OWNER_INDETERMINATE', retryable: true });
  expect(
    classifyGuestPartyResolution({
      ...base,
      parties: [],
    }),
  ).toEqual({ outcome: 'PARTY_OWNER_INDETERMINATE', retryable: true });
  expect(
    classifyGuestPartyResolution({
      ...base,
      cases: [
        {
          caseId: '30000000-0000-4000-8000-000000000003',
          lifecycleState: 'OPEN',
          resolutionOutcome: null,
          selectedPartyId: null,
        },
        {
          caseId: '50000000-0000-4000-8000-000000000005',
          lifecycleState: 'NEEDS_EVIDENCE',
          resolutionOutcome: null,
          selectedPartyId: null,
        },
      ],
    }),
  ).toEqual({ outcome: 'PARTY_OWNER_INDETERMINATE', retryable: true });
});

it('does not resolve archived or identity-free evidence into a Party owner', () => {
  expect(
    classifyGuestPartyResolution({
      ...base,
      parties: [{ ...party(), archived: true }],
    }),
  ).toEqual({
    outcome: 'INVALID_OR_INSUFFICIENT_EVIDENCE',
    reason: 'Guest evidence identifies an archived Party',
  });
  expect(
    classifyGuestPartyResolution({
      ...base,
      partyIds: [],
      parties: [],
    }),
  ).toEqual({
    outcome: 'INVALID_OR_INSUFFICIENT_EVIDENCE',
    reason: 'Guest evidence does not establish a Party identity',
  });
});

it('a lone contact candidate cannot establish an existing or unresolved Guest identity', () => {
  expect(classifyGuestPartyResolution({ ...base, identityProofs: [] }).outcome).toBe(
    'INVALID_OR_INSUFFICIENT_EVIDENCE',
  );
  expect(classifyGuestPartyResolution({ ...base, identityProofs: [], parties: [party('UNRESOLVED')] }).outcome).toBe(
    'INVALID_OR_INSUFFICIENT_EVIDENCE',
  );
});

const legalEntityRef = {
  moduleId: 'core.identity',
  resourceId: '70000000-0000-4000-8000-000000000001',
  resourceType: 'core.identity.legal-entity',
  tenantId,
} as const;
const request = {
  correlationRoot: 'purchase-1241',
  guestEvidenceRef: 'guest-proof',
  legalEntityRef,
  requestedAt: DateTime.makeUnsafe('2026-10-19T12:00:00.000Z'),
};
const evaluation = Schema.decodeUnknownSync(Schema.toEncoded(PartyEvidenceEvaluationSchema))({
  evidence: [
    {
      basis: 'DIRECT_INTERACTION',
      evidenceRef: request.guestEvidenceRef,
      guestBinding: { correlationRoot: request.correlationRoot, legalEntityRef },
      kind: 'ACTOR_ATTESTATION',
      observedSubject: 'PERSON',
      statement: 'I attest this Guest purchase concerns this subject',
      subjectKey: 'same-subject',
    },
  ],
  reasonCode: 'proven_concrete_subject',
  subjectEligibilityVersion: 'party-concrete-subject.v1',
  subjectEligible: true,
  typeRuleVersion: 'party-subject-type.v1',
  typeSupported: true,
});
const decision = {
  actionInvocationId: 'accepted-owner-action',
  candidateFingerprint: 'a'.repeat(64),
  committedCreateOutcome: null,
  decidedAt: DateTime.toDateUtc(DateTime.makeUnsafe('2026-10-19T11:00:00.000Z')),
  evidenceEvaluation: evaluation,
  matchDecisionId: 'accepted-owner-decision',
  matchRuleVersion: 'party-exact-claims.v1',
  operation: 'REVIEW_MATCH',
  outcome: 'MATCHED',
  partyId,
};
const review = {
  candidateFingerprint: decision.candidateFingerprint,
  candidateSnapshot: {
    firstName: null,
    lastName: null,
    businessName: null,
    partyType: 'PERSON' as const,
    provenance: { method: 'DIRECT_INTERACTION', source: 'authorized-reviewer' },
    subjectEvidence: evaluation.evidence,
    validFrom: '2026-10-19T10:00:00.000Z',
  },
  lifecycleState: 'RESOLVED',
  matchRuleVersion: decision.matchRuleVersion,
  resolutionActionInvocationId: decision.actionInvocationId,
  resolutionOutcome: 'MATCH_EXISTING',
  resolvedAt: decision.decidedAt,
  selectedPartyId: partyId,
};

it('qualifies only an exact committed reviewed Guest identity binding', () => {
  expect(qualifyGuestIdentityDecision(decision, [review], request)).toEqual({
    created: false,
    decisionId: decision.matchDecisionId,
    partyId,
    subjectKey: 'same-subject',
  });
  for (const invalidRequest of [
    { ...request, correlationRoot: 'another-purchase' },
    { ...request, guestEvidenceRef: 'another-evidence' },
    { ...request, legalEntityRef: { ...legalEntityRef, resourceId: '80000000-0000-4000-8000-000000000001' } },
    { ...request, legalEntityRef: { ...legalEntityRef, tenantId: '90000000-0000-4000-8000-000000000001' } },
    { ...request, requestedAt: DateTime.makeUnsafe('2026-10-19T10:59:59.999Z') },
  ]) {
    expect(qualifyGuestIdentityDecision(decision, [review], invalidRequest)).toBeUndefined();
  }
  // The independent subject key deliberately differs from the correlation: there is no invented equality rule.
  expect(evaluation.evidence[0]?.subjectKey).not.toBe(request.correlationRoot);
});

it('does not reinterpret legacy decisions, weak provenance or unknown rules as Guest proof', () => {
  for (const invalidDecision of [
    { ...decision, operation: 'LEGACY' },
    { ...decision, matchRuleVersion: 'unaccepted-rule' },
    { ...decision, evidenceEvaluation: null },
    { ...decision, evidenceEvaluation: { ...evaluation, subjectEligible: false } },
    { ...decision, evidenceEvaluation: { ...evaluation, typeSupported: false } },
    { ...decision, evidenceEvaluation: { ...evaluation, typeRuleVersion: 'unknown' } },
    {
      ...decision,
      evidenceEvaluation: {
        ...evaluation,
        evidence: evaluation.evidence.map(({ guestBinding: _binding, ...item }) => item),
      },
    },
    {
      ...decision,
      evidenceEvaluation: {
        ...evaluation,
        evidence: [{ ...evaluation.evidence[0], observedSubject: 'TECHNICAL_RECORD' }],
      },
    },
    { ...decision, committedCreateOutcome: 'MATCHED_EXISTING' },
  ]) {
    // SAFETY: invalid retained JSON is deliberately exercised at the persistence decoder boundary.
    expect(qualifyGuestIdentityDecision(invalidDecision as typeof decision, [review], request)).toBeUndefined();
  }
});

it('rejects a retained decision with an invalid timestamp', () => {
  const decidedAt = DateTime.toDateUtc(request.requestedAt);
  decidedAt.setTime(Number.NaN);
  expect(qualifyGuestIdentityDecision({ ...decision, decidedAt }, [review], request)).toBeUndefined();
});

it('requires the exact resolved case, invocation, effective time and selected Party for reviewed proof', () => {
  expect(qualifyGuestIdentityDecision(decision, [], request)).toBeUndefined();
  for (const invalidReview of [
    { ...review, lifecycleState: 'OPEN' },
    { ...review, resolutionActionInvocationId: 'another-action' },
    { ...review, selectedPartyId: 'another-party' },
    { ...review, resolutionOutcome: 'CONFIRMED_DUPLICATE_PARTIES' },
    { ...review, candidateFingerprint: 'b'.repeat(64) },
    { ...review, resolvedAt: DateTime.toDateUtc(DateTime.makeUnsafe('2026-10-19T12:00:00.001Z')) },
    { ...review, candidateSnapshot: { ...review.candidateSnapshot, validFrom: 'invalid' } },
    { ...review, candidateSnapshot: { ...review.candidateSnapshot, validFrom: '2026-10-19T12:00:00.001Z' } },
    { ...review, candidateSnapshot: { ...review.candidateSnapshot, subjectEvidence: [] } },
  ]) {
    expect(qualifyGuestIdentityDecision(decision, [invalidReview], request)).toBeUndefined();
  }
  expect(
    qualifyGuestIdentityDecision(
      decision,
      [{ ...review, resolvedAt: DateTime.toDateUtc(DateTime.makeUnsafe('2026-10-19T12:00:00.000Z')) }],
      request,
    ),
  ).toBeDefined();
});

it('preserves authentic Create and exact-match precedents but never invents unresolved creation', () => {
  expect(
    qualifyGuestIdentityDecision(
      { ...decision, operation: 'CREATE', outcome: 'CREATED', committedCreateOutcome: 'CREATED' },
      [],
      request,
    )?.created,
  ).toBe(true);
  expect(qualifyGuestIdentityDecision({ ...decision, operation: 'MATCH' }, [], request)?.created).toBe(false);
  expect(
    classifyGuestPartyResolution({
      ...base,
      parties: [party('UNRESOLVED')],
      identityProofs: [{ ...base.identityProofs[0], created: false }],
    }).outcome,
  ).toBe('INVALID_OR_INSUFFICIENT_EVIDENCE');
  expect(
    classifyGuestPartyResolution({
      ...base,
      identityProofs: [...base.identityProofs, { ...base.identityProofs[0], subjectKey: 'another-subject' }],
    }),
  ).toEqual({ outcome: 'PARTY_OWNER_INDETERMINATE', retryable: true });
});

interface GuestAliasFixture {
  readonly aliasPartyId: string;
  readonly canonicalPartyId: string;
  readonly tenantId: string;
}

interface GuestPartyFixture {
  readonly archivedAt: Date | null;
  readonly partyId: string;
  readonly partyType: string;
  readonly tenantId: string;
}

type GuestRows = ReadonlyMap<string, readonly object[]>;

const guestEvidenceRows = (factPartyId: string): GuestRows =>
  new Map([['party_fact_assertions', [{ partyId: factPartyId }]]]);

/** Answers each read by its table, and Party and alias reads by the tenant and ids they are bound to. */
const guestResolutionDatabase = Effect.fn('GuestPartyTest.database')(function* guestResolutionDatabase(
  rowsFor: GuestRows,
  aliases: readonly GuestAliasFixture[],
  storedParties: readonly GuestPartyFixture[],
) {
  const reads: string[] = [];
  const lookups: {
    readonly ids: readonly string[];
    readonly idsAreOneArrayParameter: boolean;
    readonly parameterCount: number;
    readonly table: string;
    readonly tenantId: string;
  }[] = [];
  const database = yield* makeTestDatabase((text, params) =>
    Effect.sync(() => {
      const table = /from "party"\."(?<table>\w+)"/u.exec(text)?.groups?.['table'] ?? text;
      reads.push(table);
      if (table !== 'party_aliases' && table !== 'parties') {
        return [...(rowsFor.get(table) ?? [])];
      }
      const [queryTenantId, idsParameter] = params;
      const ids = Array.isArray(idsParameter) ? idsParameter.map(String) : params.slice(1).map(String);
      lookups.push({
        ids,
        idsAreOneArrayParameter: Array.isArray(idsParameter),
        parameterCount: params.length,
        table,
        tenantId: String(queryTenantId),
      });
      return table === 'party_aliases'
        ? aliases.filter((row) => row.tenantId === queryTenantId && ids.includes(row.aliasPartyId))
        : storedParties
            .filter((row) => row.tenantId === queryTenantId && ids.includes(row.partyId))
            // Rows are read by position: the existence check selects the id alone.
            .map(({ archivedAt, partyId: id, partyType }) =>
              text.includes('"archived_at"') ? { archivedAt, id, partyType } : { id },
            );
    }),
  );
  return { database, lookups, reads };
});

it.effect('resolves every guest Party through one batch alias query instead of one alias chain per Party', () =>
  Effect.gen(function* verifyGuestAliasBatch() {
    const partyIds = Array.from(
      { length: 12 },
      (_, index) => `20000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
    );
    const storedParties = partyIds.map((storedPartyId) => ({
      archivedAt: null,
      partyId: storedPartyId,
      partyType: 'PERSON',
      tenantId,
    }));
    const harness = yield* guestResolutionDatabase(
      new Map([['party_fact_assertions', partyIds.map((factPartyId) => ({ partyId: factPartyId }))]]),
      [],
      storedParties,
    );

    const result = yield* resolveGuestPartyEvidence(harness.database, request);

    expect(result.outcome).toBe('PARTY_OWNER_INDETERMINATE');
    expect(harness.reads.filter((table) => table === 'party_aliases')).toHaveLength(1);
    expect(harness.reads.filter((table) => table === 'parties')).toHaveLength(2);
    expect(harness.reads).toHaveLength(8);
    for (const lookup of harness.lookups) {
      expect(lookup.parameterCount).toBe(2);
      expect(lookup.idsAreOneArrayParameter).toBe(true);
    }
  }),
);

it.effect('resolves Guest alias chains, duplicate evidence IDs and tenant-scoped lookups to the canonical Party', () =>
  Effect.gen(function* verifyGuestAliasChain() {
    const canonicalId = '20000000-0000-4000-8000-000000000010';
    const middleId = '20000000-0000-4000-8000-000000000011';
    const aliasId = '20000000-0000-4000-8000-000000000012';
    // In column order, as the read selects the whole row.
    const storedDecision = {
      matchDecisionId: decision.matchDecisionId,
      tenantId,
      actionInvocationId: decision.actionInvocationId,
      candidateFingerprint: decision.candidateFingerprint,
      matchRuleVersion: decision.matchRuleVersion,
      operation: 'MATCH',
      committedCreateOutcome: null,
      evidenceEvaluation: evaluation,
      outcome: decision.outcome,
      partyId: aliasId,
      candidateCaseId: null,
      evidenceExplanation: [],
      decidedAt: decision.decidedAt.toISOString(),
    };
    const harness = yield* guestResolutionDatabase(
      new Map<string, readonly object[]>([
        ['party_contact_points', [{ partyId: canonicalId }]],
        ['party_fact_assertions', [{ partyId: middleId }, { partyId: aliasId }]],
        ['party_match_decisions', [storedDecision]],
      ]),
      [
        { aliasPartyId: aliasId, canonicalPartyId: middleId, tenantId },
        { aliasPartyId: middleId, canonicalPartyId: canonicalId, tenantId },
      ],
      [{ archivedAt: null, partyId: canonicalId, partyType: 'PERSON', tenantId }],
    );

    const result = yield* resolveGuestPartyEvidence(harness.database, request);

    expect(result).toEqual({
      outcome: 'EXISTING_PARTY_RESOLVED',
      partyRef: {
        moduleId: 'party.registry',
        resourceId: canonicalId,
        resourceType: 'party.registry.party',
        tenantId,
      },
    });
    const aliasLookups = harness.lookups.filter((lookup) => lookup.table === 'party_aliases');
    expect(aliasLookups.length).toBeGreaterThan(1);
    expect(aliasLookups[0]?.ids).toEqual([canonicalId, middleId, aliasId]);
    for (const lookup of harness.lookups) {
      expect(lookup.parameterCount).toBe(2);
      expect(lookup.idsAreOneArrayParameter).toBe(true);
      expect(lookup.tenantId).toBe(tenantId);
      expect(lookup.ids).toEqual([...new Set(lookup.ids)].toSorted());
    }
  }),
);

it.effect('fails closed for missing, cyclic and cross-tenant Guest Party aliases with tenant-scoped lookups', () =>
  Effect.gen(function* verifyGuestAliasFailures() {
    const canonicalId = '20000000-0000-4000-8000-000000000010';
    const middleId = '20000000-0000-4000-8000-000000000011';
    const aliasId = '20000000-0000-4000-8000-000000000012';
    const missingId = '20000000-0000-4000-8000-000000000013';
    const otherTenantId = '90000000-0000-4000-8000-000000000001';
    const cases = [
      {
        cause: 'PartyAliasResolutionBrokenChain',
        harness: yield* guestResolutionDatabase(guestEvidenceRows(missingId), [], []),
      },
      {
        cause: 'PartyAliasResolutionCycle',
        harness: yield* guestResolutionDatabase(
          guestEvidenceRows(aliasId),
          [
            { aliasPartyId: aliasId, canonicalPartyId: middleId, tenantId },
            { aliasPartyId: middleId, canonicalPartyId: aliasId, tenantId },
          ],
          [],
        ),
      },
      {
        cause: 'PartyAliasResolutionBrokenChain',
        harness: yield* guestResolutionDatabase(
          guestEvidenceRows(aliasId),
          [{ aliasPartyId: aliasId, canonicalPartyId: canonicalId, tenantId: otherTenantId }],
          [{ archivedAt: null, partyId: canonicalId, partyType: 'PERSON', tenantId }],
        ),
      },
    ];

    for (const { cause, harness } of cases) {
      const failure = yield* resolveGuestPartyEvidence(harness.database, request).pipe(Effect.flip);

      expect(failure).toMatchObject({ cause: { _tag: cause }, code: 'party_persistence_unavailable' });
      expect(harness.lookups.length).toBeGreaterThan(0);
      for (const lookup of harness.lookups) {
        expect(lookup.parameterCount).toBe(2);
        expect(lookup.idsAreOneArrayParameter).toBe(true);
        expect(lookup.tenantId).toBe(tenantId);
        expect(lookup.ids).toEqual([...new Set(lookup.ids)].toSorted());
      }
    }
  }),
);
