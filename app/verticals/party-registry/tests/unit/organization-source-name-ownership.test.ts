import { UnrecordedPartyStaffWritersLive } from '../support/party-staff-writers.ts';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { bindActionTestServices, makeActionTestHarness } from '@app/core-runtime/testing/actions';
import { DateTime, Effect, Option, Result, Schema } from 'effect';
import { assert, expect, it } from 'effect-rstest';
import { PartySourceNameAssertionSelectorSchema, UpdatePartyPayloadSchema } from '../../shared/actions/update-party.ts';
import {
  OrganizationBusinessNameUpdateTemplateSchema,
  OrganizationBusinessNameUpdateTemplateProjectionVersion,
  OrganizationBusinessPartyUpdatedSchema,
  OrganizationBusinessSourceStatement,
  OrganizationRecordFactsRequestSchema,
  organizationBusinessNameUpdateTemplateDigest,
} from '../../shared/apis/organization-record-facts.ts';
import { PartyRefSchema } from '../../shared/resources/party.ts';
import { updatePartyAction } from '../../src/actions/update-party.action.ts';
import { OrganizationBusinessUpdateOutcomeSchema } from '../../src/services/organization-business-update.service.ts';
import {
  organizationSourceNameProof,
  sourceNameSelectorMatches,
} from '../../src/services/organization-source-name-ownership.service.ts';
import type { OrganizationSourceNameSnapshot } from '../../src/services/organization-source-name-ownership.service.ts';
import { partyRegistryBackendRegistration } from '../../vertical.runtime-declaration.ts';

const tenantId = 'ab110000-0000-4000-8000-000000000001';
const partyRef = Schema.decodeUnknownSync(PartyRefSchema)({
  moduleId: 'party.registry',
  resourceType: 'party.registry.party',
  tenantId,
  resourceId: 'ab120000-0000-4000-8000-000000000001',
});
const source = {
  issuer: 'internal-name-owner',
  namespace: 'customers',
  recordType: 'CUSTOMER',
  routeRef: 'original-qualified-route',
};
const sourceRecord = { source, recordId: 'customer-1' };
const selector = Schema.decodeUnknownSync(PartySourceNameAssertionSelectorSchema)({
  assertionId: 'ab130000-0000-4000-8000-000000000001',
  assertionRevision: 'a'.repeat(64),
});
const assertion = {
  kind: 'CLIENT_SOURCE_ASSERTION',
  source,
  recordId: 'customer-1',
  subjectKey: 'customer-1',
  observedSubject: 'ORGANIZATION',
  statement: OrganizationBusinessSourceStatement,
  sourceObservedAt: '2020-01-01T00:00:00.000Z',
  occurrenceId: 'name-child-2',
};
const template = {
  _tag: 'UpdateOrganizationNameFromParty',
  fromPartyEffect: { itemKey: 'customer-1', effectKey: 'party-create' },
  payload: {
    businessName: 'Synthetic corrected organization',
    provenanceMethod: 'CLIENT_SOURCE_ASSERTION',
    provenanceSource: source.routeRef,
    subjectEvidence: [assertion],
    validFrom: '2021-01-01T00:00:00.000Z',
  },
};
const snapshot: OrganizationSourceNameSnapshot = {
  acceptedByActionInvocationId: 'ab140000-0000-4000-8000-000000000001',
  owned: true,
  partyRevision: 7,
  selector,
  validFrom: DateTime.toDateUtc(DateTime.makeUnsafe('2020-01-01T00:00:00.000Z')),
};

it.layer(UnrecordedPartyStaffWritersLive)('Party owner staff writer context', (suite) => {
  suite.effect(
    'the pending name template binds a named Party dependency and exact child source occurrence, without invented targets or selectors',
    () =>
      Effect.gen(function* templateContract() {
        const decoded = yield* Schema.decodeUnknownEffect(OrganizationBusinessNameUpdateTemplateSchema)(template);
        const digest = yield* organizationBusinessNameUpdateTemplateDigest(
          yield* Schema.encodeEffect(OrganizationBusinessNameUpdateTemplateSchema)(decoded),
        );
        expect(digest.projectionVersion).toBe(OrganizationBusinessNameUpdateTemplateProjectionVersion);
        expect(digest.fromPartyEffect).toEqual(template.fromPartyEffect);
        expect(digest.sourceReference).toEqual({ ...sourceRecord, occurrenceId: assertion.occurrenceId });
        for (const payload of [
          { ...template.payload, partyRef },
          { ...template.payload, expectedRevision: 7 },
          { ...template.payload, expectedSourceNameAssertion: selector },
          { ...template.payload, firstName: 'never a person name' },
          { ...template.payload, lastName: 'never a person name' },
          { ...template.payload, provenanceSource: 'foreign-route' },
          { ...template.payload, subjectEvidence: [{ ...assertion, subjectKey: 'another-record' }] },
          { ...template.payload, subjectEvidence: [assertion, assertion] },
          { ...template.payload, subjectEvidence: [{ ...assertion, observedSubject: 'PERSON' }] },
        ]) {
          expect(
            Result.isFailure(
              Schema.decodeUnknownResult(OrganizationBusinessNameUpdateTemplateSchema, { onExcessProperty: 'error' })({
                ...template,
                payload,
              }),
            ),
          ).toBe(true);
        }
      }),
  );
  suite.effect(
    'owner evidence contains no name/name hash; an unowned current selector is evidence of state, not write authority',
    () =>
      Effect.gen(function* metadataOnly() {
        const owned = yield* organizationSourceNameProof(Option.some(snapshot), sourceRecord);
        expect(owned).toMatchObject({
          outcome: 'SOURCE_OWNED',
          assertionId: selector.assertionId,
          assertionRevision: selector.assertionRevision,
          sourceRecord,
        });
        expect(owned).not.toHaveProperty('businessName');
        expect(owned).not.toHaveProperty('normalizedValue');
        const unowned = yield* organizationSourceNameProof(Option.some({ ...snapshot, owned: false }), sourceRecord);
        expect(unowned).toEqual({ outcome: 'NOT_SOURCE_OWNED', currentAssertion: selector });
        expect(yield* organizationSourceNameProof(Option.none(), sourceRecord)).toEqual({
          outcome: 'NOT_SOURCE_OWNED',
          currentAssertion: null,
        });
        expect(
          Schema.is(OrganizationRecordFactsRequestSchema)({
            target: 'PARTY',
            partyRef,
            includeSourceNameOwnership: true,
          }),
        ).toBe(false);
        expect(
          Schema.is(OrganizationRecordFactsRequestSchema)({
            target: 'PARTY',
            partyRef,
            sourceRecord,
            includeSourceNameOwnership: true,
          }),
        ).toBe(true);
      }),
  );
  it('CAS compares the actual read assertion identity and metadata version, independently of the ownership decision', () => {
    expect(sourceNameSelectorMatches(snapshot, selector)).toBe(true);
    expect(sourceNameSelectorMatches({ ...snapshot, owned: false }, selector)).toBe(true);
    expect(sourceNameSelectorMatches(snapshot)).toBe(false);
    const wrongVersion = Schema.decodeUnknownSync(PartySourceNameAssertionSelectorSchema)({
      ...selector,
      assertionRevision: 'b'.repeat(64),
    });
    const wrongId = Schema.decodeUnknownSync(PartySourceNameAssertionSelectorSchema)({
      ...selector,
      assertionId: 'ab130000-0000-4000-8000-000000000002',
    });
    expect(sourceNameSelectorMatches(snapshot, wrongVersion)).toBe(false);
    expect(sourceNameSelectorMatches(snapshot, wrongId)).toBe(false);
  });
  suite.effect(
    'a genuine owner no-op or exact replay produces neither another Party event nor an outbox delivery',
    () =>
      Effect.gen(function* noOpEvents() {
        const principal = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
          authMethod: 'session',
          authBindingId: 'ab150000-0000-4000-8000-000000000001',
          authContextRef: 'test-session:name-noop',
          principalId: 'ab160000-0000-4000-8000-000000000001',
          tenantId,
        });
        const payload = yield* Schema.decodeUnknownEffect(UpdatePartyPayloadSchema)({
          ...template.payload,
          partyRef,
          expectedRevision: 7,
          expectedSourceNameAssertion: selector,
        });
        for (const replayed of [false, true]) {
          const result = OrganizationBusinessPartyUpdatedSchema.make({ partyRef, revision: 7 });
          const harness = yield* makeActionTestHarness({
            access: 'allowed',
            ownerRegistration: partyRegistryBackendRegistration,
            services: [
              bindActionTestServices(updatePartyAction, {
                update: () =>
                  Effect.succeed(
                    OrganizationBusinessUpdateOutcomeSchema.members[0].make({ result, replayed, changed: false }),
                  ),
              }),
            ],
          });
          expect(
            yield* harness.runtime.runAction({
              payload: yield* Schema.encodeEffect(UpdatePartyPayloadSchema)(payload),
              principal,
              registration: updatePartyAction,
              transport: { correlationId: `name-noop:${replayed}`, idempotencyKey: `name-noop:${replayed}` },
            }),
          ).toEqual(result);
          const [commit] = harness.snapshot().committed;
          assert.isOk(commit !== undefined);
          expect(commit.evidence.domainEvents).toEqual([]);
          expect(commit.evidence.outboxMessages).toEqual([]);
        }
      }),
  );
});
