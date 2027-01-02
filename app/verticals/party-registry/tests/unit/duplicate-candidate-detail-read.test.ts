import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';
import { ConfigProvider, DateTime, Effect, Schema, Layer, Redacted } from 'effect';
import { NodeCrypto } from '@effect/platform-node';
import { privacyOwnerDescriptors } from '@app/privacy/testing/owner-descriptors';
import { SourceProcessingEligibilityRequestSchema } from '@app/privacy-contracts/source-processing-eligibility';
import { makeReadTestHarness } from '@app/core-runtime/testing/reads';
import { makeOwnerApplicationCompositionFixture } from '@app/core-runtime/testing/module-contract';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { ReadHandlerUnavailable, TrustedPrincipalContextSchema } from '@app/core-runtime';
import { partyRegistryBackendRegistration } from '../../vertical.runtime-declaration.ts';
import { duplicateCandidateListRead } from '../../src/api/duplicate-candidate-list.read.ts';
import { duplicateCandidateDetailRead } from '../../src/api/duplicate-candidate-detail.read.ts';
import { holdTestModuleCredentials } from '../../../../packages/core-runtime/tests/support/module-credentials.ts';

const tenantId = 'bceaa540-13eb-5508-9ac0-9ed7e40a2ee9';
const legalEntityId = 'c0c78a3e-6e2a-57e0-9d0d-86253499fee7';
const principalId = '20000000-0000-4000-8000-000000000002';
const sourcePartyId = '20000000-0000-4000-8000-000000000003';
const retailPartyId = '20000000-0000-4000-8000-000000000004';
const retailCaseId = '30000000-0000-4000-8000-000000000001';
const sourceCaseId = '30000000-0000-4000-8000-000000000002';
const principal = {
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: '40000000-0000-4000-8000-000000000001',
    authContextRef: 'better-auth-session:identity-review',
    authMethod: 'session',
    principalId,
    tenantId,
  }),
  legalEntityId,
  correlationId: 'identity-review',
};

const at = '2026-10-10T09:00:00.000Z';
const source = {
  issuer: 'symmy-akros',
  namespace: 'akros-erp',
  recordType: 'CUSTOMER',
  routeRef: '5158ef08-7315-57e1-a9ed-b0fef8cd9ac1',
};
const row = (id: string) => ({
  candidateCaseId: id,
  tenantId,
  candidateFingerprint: 'a'.repeat(64),
  evaluationFingerprint: 'b'.repeat(64),
  priorCandidateCaseId: null,
  candidateSnapshot: {
    firstName: 'John',
    lastName: 'Doe',
    businessName: null,
    partyType: 'PERSON',
    evidenceArtifactRefs: [id],
    officialIdentifiers: [],
    provenance: { method: 'DIRECT_INTERACTION', source: 'signup' },
    validFrom: at,
    subjectEvidence:
      id === sourceCaseId
        ? [
            {
              kind: 'CLIENT_SOURCE_ASSERTION',
              observedSubject: 'PERSON',
              occurrenceId: '1',
              recordId: '1',
              source,
              sourceObservedAt: at,
              statement: 'Imported buyer',
              subjectKey: 'test',
            },
          ]
        : [
            {
              kind: 'ACTOR_ATTESTATION',
              observedSubject: 'PERSON',
              basis: 'DIRECT_INTERACTION',
              evidenceRef: id,
              subjectKey: 'enrollment',
              statement: 'Verified subject',
            },
          ],
  },
  evaluatedEvidence: [{ reason: 'Same name', ruleKey: 'party-match.v1', outcome: 'AMBIGUOUS', evidenceRefs: [id] }],
  matchRuleVersion: 'party-match.v1',
  lifecycleState: 'OPEN',
  revision: 1,
  assignedPrincipalId: null,
  resolutionOutcome: null,
  selectedPartyId: null,
  resolutionActionInvocationId: null,
  resolutionReason: null,
  resolvedAt: null,
  createdAt: at,
  updatedAt: at,
});

const layers = Layer.mergeAll(
  NodeCrypto.layer,
  Layer.effectDiscard(holdTestModuleCredentials({ 'party-registry': 'unit-only-module-credential' })),
  ConfigProvider.layer(
    ConfigProvider.fromUnknown({
      ONTOS_SHELL_GATEWAY_BASE_URL: 'https://shell.invalid/shell-super-app-api',
      ONTOS_PRIVACY_SOURCE_SYNC_PROCESSING_ENABLED: 'true',
      ONTOS_PARTY_CLIENT_SOURCE_BINDINGS: Schema.encodeSync(Schema.fromJsonString(Schema.Json))([
        { ...source, authMethod: 'system', tenantId, principalId },
      ]),
    }),
  ),
);
it.layer(layers)('identity review', (suite) => {
  suite.effect('loads each same-name case with its own evidence and linked party when source sync is enabled', () =>
    Effect.gen(function* read() {
      const { expectedDeployment, applicationComposition, snapshot } = yield* makeOwnerApplicationCompositionFixture({
        additionalOwners: [{ appId: 'privacy', descriptors: privacyOwnerDescriptors }],
        appId: 'party-registry',
        ownerRegistration: partyRegistryBackendRegistration,
      });

      const { revision: compositionRevision } = snapshot.composition;
      const scope = trustVerifiedGatewayPrincipalContext(principal, compositionRevision, {
        assertion: Redacted.make('unit-only'),
        audience: 'party-registry',
      });
      let deniedTarget: string | undefined;
      const fetch: typeof globalThis.fetch = (input, init) => {
        const sent = new Request(input, init);
        if (new URL(sent.url).pathname.endsWith('/gateway-context')) {
          return Promise.resolve(
            Response.json({
              apiBaseUrl: '/privacy-api',
              compositionRevision,
              expiresAt: 2_000_000_000,
              token: 'unit-only-owner-assertion',
            }),
          );
        }
        return sent
          .json()
          .then(Schema.decodeUnknownSync(SourceProcessingEligibilityRequestSchema))
          .then(({ target }) => {
            if (target === null || target.resourceId === deniedTarget) {
              return Response.json({ evaluatedAt: at, outcome: 'DENIED', reason: 'PROTECTED_MATERIAL' });
            }
            return Response.json({
              authorityIncarnation: 'staff-review',
              authorityRevision: '1',
              evaluatedAt: at,
              outcome: 'ALLOWED',
              evidence: {
                authoritativeReferences: [],
                currentnessConditions: [],
                evaluatedScope: {
                  controllerRef: legalEntityId,
                  dataCategoryRefs: ['name'],
                  operation: 'EVIDENCE_READ',
                  processingScopeRef: { scopeId: 'review', scopeType: 'privacy.processing-scope' },
                  purposeRef: 'review',
                  purposeVersionId: '1',
                  recipientRefs: [],
                  subjectRef: {
                    moduleId: 'privacy.core',
                    resourceType: 'privacy.core.privacy-subject',
                    resourceId: 'person',
                    tenantId,
                  },
                },
                outcome: 'ALLOWED',
                policyRevisions: [],
                reasonCodes: ['PROCESSING_ALLOWED'],
                trustedDecisionTime: at,
              },
            });
          });
      };
      const rows = [row(sourceCaseId), row(retailCaseId)];
      const harness = yield* makeReadTestHarness({
        scope,
        expectedDeployment,
        applicationComposition,
        compositionRevision,
        access: 'allowed',
        ownerAuthorizationDecision: 'allowed',
        ownerRegistration: partyRegistryBackendRegistration,
        operationTime: DateTime.toDateUtc(DateTime.makeUnsafe('2026-11-03T09:00:00.000Z')),
        executeOwnerQuery: ({ sql, params }) => {
          if (sql.includes('party_create_source_receipts')) {
            return Effect.succeed([]);
          }
          if (sql.includes('duplicate_candidate_case_parties')) {
            return Effect.succeed([{ partyId: params.includes(retailCaseId) ? retailPartyId : sourcePartyId }]);
          }
          if (sql.includes('duplicate_candidate_cases')) {
            return Effect.succeed(
              sql.includes('order by')
                ? rows.map(({ candidateCaseId, candidateSnapshot, lifecycleState, revision }) => ({
                    candidateCaseId,
                    candidateSnapshot,
                    lifecycleState,
                    revision,
                  }))
                : rows.filter((r) => params.includes(r.candidateCaseId)),
            );
          }
          return Effect.die(sql);
        },
      });
      const opts = { principal: scope, transport: { correlationId: scope.correlationId } };
      const queue = yield* harness.runtime.runRead({ ...opts, input: {}, registration: duplicateCandidateListRead });

      const detail = (caseRef: (typeof queue.items)[number]['caseRef']) =>
        harness.runtime
          .runRead({ ...opts, input: { caseRef }, registration: duplicateCandidateDetailRead })
          .pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
      const [first, second] = queue.items;
      if (first === undefined || second === undefined) {
        return expect.unreachable('Expected two open cases');
      }
      expect(queue.items.map((item) => item.displayName)).toEqual(['John Doe', 'John Doe']);
      for (const [item, id, partyId] of [
        [first, sourceCaseId, sourcePartyId],
        [second, retailCaseId, retailPartyId],
        [first, sourceCaseId, sourcePartyId],
      ] as const) {
        expect(yield* detail(item.caseRef)).toMatchObject({
          caseRef: { resourceId: id },
          lifecycleState: 'OPEN',
          revision: 1,
          evaluatedEvidence: [{ evidenceRefs: [id] }],
          candidateParties: [{ resourceId: partyId }],
        });
      }
      for (deniedTarget of [sourceCaseId, sourcePartyId]) {
        expect(Schema.is(ReadHandlerUnavailable)(yield* Effect.flip(detail(first.caseRef)))).toBe(true);
      }
    }),
  );
});
