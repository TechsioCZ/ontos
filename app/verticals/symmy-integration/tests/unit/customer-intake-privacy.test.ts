import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { NodeCrypto } from '@effect/platform-node';
import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import {
  RegisteredGatewayRouteScopeSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { AdmitSourceProcessingSubjectsPayloadSchema } from '@app/privacy/api/admit-source-processing-subjects-action';
import { SourceProcessingEligibilityRequestSchema } from '@app/privacy-contracts/source-processing-eligibility';
import type { SourceProcessingEligibilityRequest } from '@app/privacy-contracts/source-processing-eligibility';
import { SourceProcessingEligibilitySetRequestSchema } from '@app/privacy-contracts/source-processing-eligibility-set';
import { OrganizationBusinessSourceStatement } from '@app/party-registry/apis/organization-record-facts';
import { ConfigProvider, Effect, Redacted, Result, Schema, Struct } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { assert, expect, it } from 'effect-rstest';

import { SymmyPinnedJobPlanSchema } from '../../shared/domain/symmy-job-execution.ts';
import { SymmyJobStoreError } from '../../src/persistence/symmy-job-store.ts';
import {
  projectSymmyCustomerIntake,
  projectSymmyCustomerIntakeAdmissions,
  projectSymmyCustomerIntakeRequests,
  settleSymmyCustomerIntake,
  customerIntakePreparationMatches,
  planSymmyIntakeReads,
  recheckSymmyCustomerIntake,
  requireSymmyCustomerIntakePrivacy,
  requireSymmyIntakeCoverage,
  symmyCustomerIntakeRechecks,
} from '../../src/services/symmy-customer-intake-privacy.ts';
import type {
  SymmyCustomerIntakePrivacyCalls,
  SymmyIntakeUses,
} from '../../src/services/symmy-customer-intake-privacy.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const legalEntityId = '10000000-0000-4000-8000-000000000002';
const routeRef = '10000000-0000-4000-8000-000000000003';
const occurrenceId = '10000000-0000-4000-8000-000000000004';
const itemId = '10000000-0000-4000-8000-000000000005';
const partyRef = {
  moduleId: 'party.registry',
  resourceId: '10000000-0000-4000-8000-000000000006',
  resourceType: 'party.registry.party',
  tenantId,
};
const source = { issuer: 'fixture-issuer', namespace: 'fixture-customers', recordType: 'CUSTOMER', routeRef };
const recordId = 'fixture:linked-source-alias';
const observedAt = '2026-11-10T10:00:00.000Z';
const scope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: '10000000-0000-4000-8000-000000000007',
    authContextRef: 'better-auth-api-key:fixture-integration',
    authMethod: 'api_key',
    legalEntityId,
    principalId: '10000000-0000-4000-8000-000000000008',
    tenantId,
  }),
  audience: 'symmy-integration',
  correlationId: 'customer-intake-privacy',
};
const personalName = { firstName: 'Personal value not needed for eligibility' };
const companyName = { businessName: 'Fixture company name' };
const plan = (
  subjectRecordId: string,
  name: { readonly businessName?: string; readonly firstName?: string } = personalName,
  observedSubject: 'PERSON' | 'ORGANIZATION' = 'PERSON',
) =>
  Schema.decodeUnknownEffect(SymmyPinnedJobPlanSchema)({
    items: [
      {
        effects: [
          {
            effectKey: 'party-update',
            intent: {
              _tag: 'PartyUpdate',
              payload: {
                expectedRevision: 1,
                ...name,
                partyRef,
                provenanceMethod: 'CLIENT_SOURCE_ASSERTION',
                provenanceSource: routeRef,
                subjectEvidence: [
                  {
                    kind: 'CLIENT_SOURCE_ASSERTION',
                    observedSubject,
                    occurrenceId,
                    recordId: subjectRecordId,
                    source,
                    sourceObservedAt: observedAt,
                    statement: OrganizationBusinessSourceStatement,
                    subjectKey: subjectRecordId,
                  },
                ],
                validFrom: observedAt,
              },
            },
            itemId,
            ref: {
              effectId: '10000000-0000-4000-8000-000000000009',
              mappingVersion: 'fixture-mapping',
              occurrence: {
                occurrenceId,
                record: {
                  entityKind: source.recordType,
                  issuerId: source.issuer,
                  route: { integrationRouteId: routeRef, tenantId },
                  sourceNamespace: source.namespace,
                  sourceRecordId: recordId,
                },
              },
              operation: {
                entrypointKey: 'party.registry.update-party',
                moduleId: 'party.registry',
                schemaVersion: '1',
              },
              originalTarget: partyRef,
              routeRevision: 'fixture-revision',
            },
          },
        ],
        itemId,
        itemKey: 'customer',
      },
    ],
  });

it.effect('passes the qualified incoming alias and original Party target without copying personal fields', () =>
  Effect.gen(function* verifyIntakeRequest() {
    const requests = yield* projectSymmyCustomerIntakeRequests(scope, yield* plan(recordId));
    expect(requests).toEqual([
      {
        consumerModuleId: 'integration.symmy',
        operation: 'CUSTOMER_SOURCE_INTAKE',
        source: { ...source, occurrenceId, recordId },
        target: { kind: 'PARTY', resourceId: partyRef.resourceId },
      },
    ]);
  }),
);

it.effect('requires separate company-name intake only for the finite business-only payload', () =>
  Effect.gen(function* verifyCompanyIntake() {
    const companyPlan = yield* plan(recordId, companyName, 'ORGANIZATION');
    const mixedPlan = yield* plan(recordId, { ...companyName, ...personalName }, 'ORGANIZATION');
    const [company] = yield* projectSymmyCustomerIntakeRequests(scope, companyPlan);
    const [mixed] = yield* projectSymmyCustomerIntakeRequests(scope, mixedPlan);
    expect(company?.organizationBusinessUse).toBe('COMPANY_NAME');
    expect(mixed?.organizationBusinessUse).toBeUndefined();
  }),
);

interface PendingNameFixture {
  readonly childOccurrence?: string;
  readonly declared?: boolean;
  readonly payload?: {
    readonly businessName?: string;
    readonly expectedRevision?: number;
    readonly firstName?: string;
    readonly provenanceMethod?: string;
  };
}
const pendingCompanyPlan = ({
  childOccurrence = 'name-occurrence',
  declared = true,
  payload,
}: PendingNameFixture = {}) =>
  Effect.gen(function* buildPendingCompany() {
    const current = yield* plan(recordId, companyName, 'ORGANIZATION');
    const [item] = current.items;
    const [native] = item?.effects ?? [];
    if (item === undefined || native === undefined) {
      return yield* Effect.die('Missing company fixture');
    }
    const assertion = {
      kind: 'CLIENT_SOURCE_ASSERTION',
      observedSubject: 'ORGANIZATION',
      occurrenceId,
      recordId,
      source,
      sourceObservedAt: observedAt,
      statement: OrganizationBusinessSourceStatement,
      subjectKey: recordId,
    };
    const parent = {
      ...native,
      effectKey: 'party-create',
      intent: {
        _tag: 'PartyCreate',
        payload: {
          candidate: {
            ...companyName,
            evidenceRefs: [],
            officialIdentifiers: [],
            partyType: 'ORGANIZATION',
            provenance: { method: 'CLIENT_SOURCE_ASSERTION', source: routeRef },
            subjectEvidence: [assertion],
            validFrom: observedAt,
          },
        },
      },
      ref: {
        ...Struct.omit(native.ref, ['originalTarget']),
        operation: {
          entrypointKey: 'party.registry.create-party',
          moduleId: 'party.registry',
          schemaVersion: '1',
        },
      },
    };
    const nameItemId = '10000000-0000-4000-8000-000000000010';
    const child = {
      ...native,
      dependsOn: declared ? [{ effectKey: 'party-create', itemKey: 'customer' }] : [],
      effectKey: 'organization-name-update',
      intent: {
        _tag: 'UpdateOrganizationNameFromParty',
        fromPartyEffect: { effectKey: 'party-create', itemKey: 'customer' },
        payload: {
          ...companyName,
          provenanceMethod: 'CLIENT_SOURCE_ASSERTION',
          provenanceSource: routeRef,
          subjectEvidence: [{ ...assertion, occurrenceId: 'name-occurrence' }],
          validFrom: observedAt,
          ...payload,
        },
      },
      itemId: nameItemId,
      ref: {
        ...Struct.omit(native.ref, ['originalTarget']),
        effectId: '10000000-0000-4000-8000-000000000011',
        occurrence: { ...native.ref.occurrence, occurrenceId: childOccurrence },
      },
    };
    return yield* Schema.decodeUnknownEffect(SymmyPinnedJobPlanSchema, { onExcessProperty: 'error' })({
      items: [
        { ...item, effects: [parent] },
        { effects: [child], itemId: nameItemId, itemKey: 'customer-name-0' },
      ],
    });
  });

it.effect('classifies the bounded pending company-name DAG without a null-target or personal intake request', () =>
  Effect.gen(function* pendingCompanyClassification() {
    const accepted = yield* pendingCompanyPlan();
    expect(yield* projectSymmyCustomerIntakeRequests(scope, accepted)).toEqual([]);
    for (const rejected of [
      yield* pendingCompanyPlan({ payload: { businessName: 'Different company' } }),
      yield* pendingCompanyPlan({ declared: false }),
      yield* pendingCompanyPlan({ childOccurrence: occurrenceId }),
    ]) {
      const error = yield* projectSymmyCustomerIntakeRequests(scope, rejected).pipe(Effect.flip);
      expect(error).toMatchObject({ code: 'route_denied' });
    }
    for (const payload of [
      { firstName: 'Extra personal value' },
      { provenanceMethod: 'MANUAL_CONFIRMATION' },
      { expectedRevision: 1 },
    ]) {
      expect(Schema.isSchemaError(yield* pendingCompanyPlan({ payload }).pipe(Effect.flip))).toBe(true);
    }
  }),
);

it.effect('rejects private input tied to a different subject source than the pinned item', () =>
  Effect.gen(function* rejectMismatchedSource() {
    const rejected = yield* projectSymmyCustomerIntakeRequests(scope, yield* plan('fixture:foreign-source')).pipe(
      Effect.flip,
    );
    expect(rejected).toMatchObject({ code: 'route_denied' });
  }),
);

const fixtureId = (suffix: number) => `10000000-0000-4000-8000-${String(suffix).padStart(12, '0')}`;
const admissionItem = (
  index: number,
  itemKey: string,
  sourceRecordId: string,
  dependsOn: readonly { readonly effectKey: string; readonly itemKey: string }[] = [],
) => ({
  effects: [
    {
      dependsOn,
      effectKey: 'party-update',
      itemId: fixtureId(100 + index),
      ref: {
        effectId: fixtureId(200 + index),
        mappingVersion: 'fixture-mapping',
        occurrence: {
          occurrenceId: fixtureId(300 + index),
          record: {
            entityKind: source.recordType,
            issuerId: source.issuer,
            route: { integrationRouteId: routeRef, tenantId },
            sourceNamespace: source.namespace,
            sourceRecordId,
          },
        },
        operation: { entrypointKey: 'party.registry.update-party', moduleId: 'party.registry', schemaVersion: '1' },
        originalTarget: partyRef,
        routeRevision: 'fixture-revision',
      },
    },
  ],
  itemId: fixtureId(100 + index),
  itemKey,
});

const vatPlan = (sourceRecordId: string) => {
  const item = admissionItem(1, 'customer-0', recordId);
  const [effect] = item.effects;
  assert.isOk(effect !== undefined);
  return Schema.decodeUnknownEffect(SymmyPinnedJobPlanSchema)({
    items: [
      {
        ...item,
        effects: [
          {
            ...effect,
            effectKey: 'buyer-vat-status',
            intent: {
              _tag: 'ImportBuyerVatStatusFromCounterparty',
              fromCounterpartyEffect: { effectKey: 'counterparty-onboard', itemKey: item.itemKey },
              payload: {
                issuerId: source.issuer,
                observedAt,
                routeId: routeRef,
                sourceNamespace: source.namespace,
                sourceRecordId,
                sourceRevision: 'symmy-customer-revision-1',
                vatPayer: false,
              },
            },
            ref: {
              effectId: effect.ref.effectId,
              mappingVersion: effect.ref.mappingVersion,
              occurrence: effect.ref.occurrence,
              operation: {
                entrypointKey: 'commerce.tax.import-buyer-vat-status',
                moduleId: 'commerce.tax',
                schemaVersion: '1',
              },
              routeRevision: effect.ref.routeRevision,
            },
          },
        ],
      },
    ],
  });
};

it.effect('checks the VAT source against the pinned customer without disclosing VAT status', () =>
  Effect.gen(function* verifyVatIntake() {
    const requests = yield* projectSymmyCustomerIntakeRequests(scope, yield* vatPlan(recordId));
    expect(requests).toEqual([
      {
        consumerModuleId: 'integration.symmy',
        operation: 'CUSTOMER_SOURCE_INTAKE',
        source: { ...source, occurrenceId: '10000000-0000-4000-8000-000000000301', recordId },
        target: null,
      },
    ]);
    const rejected = yield* projectSymmyCustomerIntakeRequests(scope, yield* vatPlan('foreign')).pipe(Effect.flip);
    expect(rejected).toMatchObject({ code: 'route_denied' });
  }),
);

const sourceRecord = (sourceRecordId: string) => ({ ...source, recordId: sourceRecordId });

it.effect('admits one subject per customer and keeps each contact on the customer it builds on', () =>
  Effect.gen(function* projectAdmissions() {
    const admissionPlan = yield* Schema.decodeUnknownEffect(SymmyPinnedJobPlanSchema)({
      items: [
        admissionItem(1, 'customer-0', 'customer:one'),
        admissionItem(2, 'contact-0-0', 'contact:one', [{ effectKey: 'party-update', itemKey: 'customer-0' }]),
        admissionItem(3, 'customer-1', 'customer:two'),
        admissionItem(4, 'group-0', 'group:not-personal'),
      ],
    });
    expect(
      yield* projectSymmyCustomerIntakeAdmissions(admissionPlan, new Set(['customer-0', 'contact-0-0', 'customer-1'])),
    ).toEqual([
      {
        occurrenceId: '10000000-0000-4000-8000-000000000301',
        payload: { childSources: [sourceRecord('contact:one')], source: sourceRecord('customer:one') },
      },
      {
        occurrenceId: '10000000-0000-4000-8000-000000000303',
        payload: { childSources: [], source: sourceRecord('customer:two') },
      },
    ]);
  }),
);

it.effect(
  'keeps an organization contact on its customer although the customer and its name item wait on each other',
  () =>
    Effect.gen(function* organizationAdmissions() {
      const customer = admissionItem(1, 'customer-0', 'customer:organization');
      const [partyEffect] = customer.effects;
      assert.isDefined(partyEffect);
      // The onboarding waits for the Party and for the name item, which itself waits for the Party: no effect cycle.
      const onboarding = {
        ...partyEffect,
        dependsOn: ['party-update', { effectKey: 'party-update', itemKey: 'customer-name-0' }],
        effectKey: 'counterparty-onboard',
        itemId: partyEffect.itemId,
        ref: { ...partyEffect.ref, effectId: '10000000-0000-4000-8000-000000000209' },
      };
      const admissionPlan = yield* Schema.decodeUnknownEffect(SymmyPinnedJobPlanSchema)({
        items: [
          { ...customer, effects: [partyEffect, onboarding] },
          admissionItem(2, 'customer-name-0', 'customer:organization', [
            { effectKey: 'party-update', itemKey: 'customer-0' },
          ]),
          admissionItem(3, 'contact-0-0', 'contact:organization', [
            { effectKey: 'party-update', itemKey: 'customer-0' },
          ]),
        ],
      });
      expect(
        yield* projectSymmyCustomerIntakeAdmissions(admissionPlan, new Set(['customer-0', 'contact-0-0'])),
      ).toEqual([
        {
          occurrenceId: '10000000-0000-4000-8000-000000000301',
          payload: {
            childSources: [sourceRecord('contact:organization')],
            source: sourceRecord('customer:organization'),
          },
        },
      ]);
    }),
);

it.effect('asks Privacy nothing about an item without an effect, which pins nothing of its source record', () =>
  Effect.gen(function* refusedCustomerItems() {
    const item = admissionItem(1, 'absent', 'unknown:one');
    const empty = {
      effects: [],
      itemId: item.itemId,
      itemKey: item.itemKey,
      unsupportedBranches: [
        { branchId: '10000000-0000-4000-8000-000000000419', branchKey: 'customer', kind: 'CustomerHint' },
      ],
    };
    const alone = yield* Schema.decodeUnknownEffect(SymmyPinnedJobPlanSchema)({ items: [empty] });
    expect(yield* projectSymmyCustomerIntakeRequests(scope, alone)).toEqual([]);
    // Beside customers that are admitted, only they are asked about and admitted.
    const siblings = (yield* plan(recordId)).items;
    const mixed = yield* Schema.decodeUnknownEffect(SymmyPinnedJobPlanSchema)({ items: [empty, ...siblings] });
    const requests = yield* projectSymmyCustomerIntakeRequests(scope, mixed);
    expect(requests).toEqual(
      yield* projectSymmyCustomerIntakeRequests(
        scope,
        yield* Schema.decodeUnknownEffect(SymmyPinnedJobPlanSchema)({ items: siblings }),
      ),
    );
    // Even named for admission, an item without an effect is no part of one.
    const admissions = yield* projectSymmyCustomerIntakeAdmissions(
      mixed,
      new Set(mixed.items.map(({ itemKey }) => itemKey)),
    );
    expect(admissions).toEqual(
      yield* projectSymmyCustomerIntakeAdmissions(mixed, new Set(siblings.map(({ itemKey }) => itemKey))),
    );
    expect(JSON.stringify([requests, admissions])).not.toContain('unknown:one');
  }),
);

it.effect('encodes only a membership record as a child, not a CUSTOMER containing a membership effect', () =>
  Effect.gen(function* membership() {
    const sourceId = 'customer:one';
    const root = admissionItem(1, 'customer', sourceId);
    const [effect] = root.effects;
    assert.isOk(effect !== undefined);
    const profileRef = {
      moduleId: 'commerce.customer-context',
      resourceId: partyRef.resourceId,
      resourceType: 'commerce.customer-context.retail-customer-profile',
      tenantId,
    };
    const intent = {
      _tag: 'CustomerGroupMembership',
      payload: {
        completenessProofRef: 'fixture:complete',
        effectiveAt: observedAt,
        groupRefs: [],
        manager: {
          factFamily: 'CUSTOMER_GROUP_MEMBERSHIP',
          issuer: source.issuer,
          sourceNamespace: source.namespace,
          tenantId,
        },
        operation: 'COMPLETE',
        profile: { profileKind: 'RETAIL', profileRef },
        reason: 'Fixture membership',
        route: { id: routeRef, revision: 'fixture-revision' },
        source: { assertionId: occurrenceId, effectId: 'fixture:effect', order: 1, sourceRecordId: sourceId },
      },
    };
    for (const entityKind of ['CUSTOMER', 'CUSTOMER_GROUP_MEMBERSHIP']) {
      const occurrence = { ...effect.ref.occurrence, record: { ...effect.ref.occurrence.record, entityKind } };
      const job = yield* Schema.decodeUnknownEffect(SymmyPinnedJobPlanSchema)({
        items: [{ ...root, effects: [{ ...effect, intent, ref: { ...effect.ref, occurrence } }] }],
      });
      const [projected] = yield* projectSymmyCustomerIntakeAdmissions(job, new Set(['customer']));
      const payload = yield* Schema.decodeUnknownEffect(AdmitSourceProcessingSubjectsPayloadSchema)({
        items: [projected?.payload],
      });
      expect(payload.items[0]?.membershipProfile).toEqual(
        entityKind === 'CUSTOMER' ? undefined : { kind: 'RETAIL_CUSTOMER_PROFILE', resourceId: profileRef.resourceId },
      );
    }
  }),
);

/** A personal use of one source record: the item's own record is the subject evidence of its Party update. */
const personalItem = (
  index: number,
  itemKey: string,
  sourceRecordId: string,
  dependsOn: readonly { readonly effectKey: string; readonly itemKey: string }[] = [],
) => {
  const item = admissionItem(index, itemKey, sourceRecordId, dependsOn);
  return {
    ...item,
    effects: item.effects.map((effect) => ({
      ...effect,
      intent: {
        _tag: 'PartyUpdate',
        payload: {
          expectedRevision: 1,
          ...personalName,
          partyRef,
          provenanceMethod: 'CLIENT_SOURCE_ASSERTION',
          provenanceSource: routeRef,
          subjectEvidence: [
            {
              kind: 'CLIENT_SOURCE_ASSERTION',
              observedSubject: 'PERSON',
              occurrenceId: effect.ref.occurrence.occurrenceId,
              recordId: sourceRecordId,
              source,
              sourceObservedAt: observedAt,
              statement: OrganizationBusinessSourceStatement,
              subjectKey: sourceRecordId,
            },
          ],
          validFrom: observedAt,
        },
      },
    })),
  };
};
const customerWithContact = (customerRecordId: string) =>
  Schema.decodeUnknownEffect(SymmyPinnedJobPlanSchema)({
    items: [
      personalItem(1, 'customer-0', customerRecordId),
      personalItem(2, 'contact-0-0', 'contact:one', [{ effectKey: 'party-update', itemKey: 'customer-0' }]),
    ],
  });

it.effect('never applies customer root rules to items with no personal use', () =>
  Effect.gen(function* noPersonalUse() {
    // A valid effect DAG can cross its item boundary in both directions: create product, create variant, retire
    // product. No Privacy request is projected, so collapsing it into an item graph must not invent a refusal.
    const product = admissionItem(1, 'product', 'product:one');
    const variant = admissionItem(2, 'variant', 'variant:one', [{ effectKey: 'party-update', itemKey: 'product' }]);
    const [created] = product.effects;
    assert.isOk(created !== undefined);
    const finish = {
      ...created,
      dependsOn: [{ effectKey: 'party-update', itemKey: 'variant' }],
      effectKey: 'finish',
      ref: { ...created.ref, effectId: '10000000-0000-4000-8000-000000000299' },
    };
    const job = yield* Schema.decodeUnknownEffect(SymmyPinnedJobPlanSchema)({
      items: [{ ...product, effects: [...product.effects, finish] }, variant],
    });
    expect(yield* projectSymmyCustomerIntake(scope, job)).toEqual({ admissions: [], requests: [] });
  }),
);

it.effect('rejects cross-customer prerequisites in either order before proposing any binding', () =>
  Effect.gen(function* ambiguousRoot() {
    const group = personalItem(3, 'group-definition', 'group:one');
    const customer = personalItem(1, 'customer', 'customer:one');
    const groupDependency = { effectKey: 'party-update', itemKey: 'group-definition' };
    const customerDependency = { effectKey: 'party-update', itemKey: 'customer' };
    for (const ordered of [
      [groupDependency, customerDependency],
      [customerDependency, groupDependency],
    ]) {
      const job = yield* Schema.decodeUnknownEffect(SymmyPinnedJobPlanSchema)({
        items: [group, customer, personalItem(2, 'membership', 'membership:one', ordered)],
      });
      expect(yield* projectSymmyCustomerIntake(scope, job).pipe(Effect.flip)).toMatchObject({ code: 'route_denied' });
      expect(yield* projectSymmyCustomerIntakeAdmissions(job, new Set(['membership'])).pipe(Effect.flip)).toMatchObject(
        { code: 'route_denied' },
      );
    }
  }),
);

it.effect('names the customer record a contact describes, so Privacy can check it before any binding exists', () =>
  Effect.gen(function* describedCustomer() {
    const { admissions, requests } = yield* projectSymmyCustomerIntake(
      scope,
      yield* customerWithContact('customer:one'),
    );
    expect(requests).toEqual([
      {
        consumerModuleId: 'integration.symmy',
        operation: 'CUSTOMER_SOURCE_INTAKE',
        source: { ...source, occurrenceId: '10000000-0000-4000-8000-000000000301', recordId: 'customer:one' },
        target: { kind: 'PARTY', resourceId: partyRef.resourceId },
      },
      {
        consumerModuleId: 'integration.symmy',
        describedSubjectSource: sourceRecord('customer:one'),
        operation: 'CUSTOMER_SOURCE_INTAKE',
        source: { ...source, occurrenceId: '10000000-0000-4000-8000-000000000302', recordId: 'contact:one' },
        target: { kind: 'PARTY', resourceId: partyRef.resourceId },
      },
    ]);
    expect(admissions.map(({ payload }) => payload)).toEqual([
      { childSources: [sourceRecord('contact:one')], source: sourceRecord('customer:one') },
    ]);
  }),
);

const attempt = {
  invocationId: '10000000-0000-4000-8000-000000000090',
  preparationId: '10000000-0000-4000-8000-000000000091',
};

// Observe Symmy's actual calls. Only the native Privacy ledger test can assert whether a binding is effective.
const recordingPrivacy = (refuses: (checkedRecordId: string) => boolean) => {
  const calls: string[] = [];
  const admissions: { key: string; payload: typeof AdmitSourceProcessingSubjectsPayloadSchema.Type }[] = [];
  const privacy: SymmyCustomerIntakePrivacyCalls = {
    admit: (payload, key) =>
      Effect.sync(() => {
        admissions.push({ key, payload });
        calls.push('admit');
        return payload.items.map(({ childSources }) => childSources.map(computeCanonicalValueHash));
      }),
    check: (request) => {
      const checked = request.source?.recordId ?? '';
      calls.push(`check:${checked}`);
      return refuses(checked) ? Effect.fail(new SymmyJobStoreError({ code: 'route_denied' })) : Effect.void;
    },
  };
  return { admissions, calls, privacy };
};

it.effect('checks every use before preparing child records and scopes preparation to the current attempt', () =>
  Effect.gen(function* refusedThenCorrected() {
    const refused = recordingPrivacy((checked) => checked === 'contact:one');
    const wrongCustomer = yield* projectSymmyCustomerIntake(scope, yield* customerWithContact('customer:wrong'));
    expect(yield* settleSymmyCustomerIntake(wrongCustomer, refused.privacy, attempt).pipe(Effect.flip)).toMatchObject({
      code: 'route_denied',
    });
    expect(refused.calls).toEqual(['admit', 'check:customer:wrong', 'check:contact:one']);
    expect(refused.admissions.map(({ payload }) => payload)).toEqual([
      { items: [{ childSources: [], source: sourceRecord('customer:wrong') }] },
    ]);

    const corrected = yield* projectSymmyCustomerIntake(scope, yield* customerWithContact('customer:one'));
    const prepare = Effect.fnUntraced(function* prepare(preparation: typeof attempt) {
      const recorded = recordingPrivacy(() => false);
      expect(yield* settleSymmyCustomerIntake(corrected, recorded.privacy, preparation)).toEqual([
        computeCanonicalValueHash(sourceRecord('contact:one')),
      ]);
      expect(recorded.calls).toEqual(['admit', 'check:customer:one', 'check:contact:one', 'admit']);
      expect(recorded.admissions.map(({ payload }) => payload)).toEqual([
        { items: [{ childSources: [], source: sourceRecord('customer:one') }] },
        {
          items: [{ childSources: [sourceRecord('contact:one')], source: sourceRecord('customer:one') }],
          preparation,
        },
      ]);
      return recorded.admissions.map(({ key }) => key);
    });
    const first = yield* prepare(attempt);
    const retried = yield* prepare({ ...attempt, preparationId: '10000000-0000-4000-8000-000000000092' });
    // Root admission is idempotent across attempts. A losing attempt's child cannot stand in for the winner's.
    expect(first[0]).toBe(retried[0]);
    expect(first[1]).not.toBe(retried[1]);
  }),
);

const customerIndexes = (count: number) => Array.from({ length: count }, (_, index) => index);
const customerRoot = (customer: number) => [{ effectKey: 'party-update', itemKey: `customer-${customer}` }];
/** Customers of one unit, each with `contacts` contacts of its own. */
const unitOf = (count: number, contacts: number) =>
  Schema.decodeUnknownEffect(SymmyPinnedJobPlanSchema)({
    items: customerIndexes(count).flatMap((customer) => [
      personalItem(100 + customer, `customer-${customer}`, `customer:${customer}`),
      ...customerIndexes(contacts).map((contact) =>
        personalItem(
          200 + customer * contacts + contact,
          `contact-${customer}-${contact}`,
          `contact:${customer}:${contact}`,
          customerRoot(customer),
        ),
      ),
    ]),
  });

it.effect('admits a unit in the same number of Privacy calls for 1 customer and for 16', () =>
  Effect.gen(function* constantAdmissions() {
    for (const { calls, contacts } of [
      { calls: 1, contacts: 0 },
      { calls: 2, contacts: 3 },
    ]) {
      for (const count of [1, 16]) {
        const recorded = recordingPrivacy(() => false);
        const intake = yield* projectSymmyCustomerIntake(scope, yield* unitOf(count, contacts));
        const commitments = yield* settleSymmyCustomerIntake(intake, recorded.privacy, attempt);
        expect(recorded.admissions).toHaveLength(calls);
        for (const { payload } of recorded.admissions) {
          expect(payload.items.map(({ source: admitted }) => admitted)).toEqual(
            customerIndexes(count).map((customer) => sourceRecord(`customer:${customer}`)),
          );
        }
        // One commitment for every contact, in the order the job transaction reads them back.
        expect(commitments).toEqual(
          intake.admissions.flatMap(({ payload }) => payload.childSources.map(computeCanonicalValueHash)),
        );
        expect(commitments).toHaveLength(count * contacts);
      }
    }
  }),
);

it.effect('admits a customer a request names twice once, with the contacts of both rows', () =>
  Effect.gen(function* repeatedCustomer() {
    const twice = yield* Schema.decodeUnknownEffect(SymmyPinnedJobPlanSchema)({
      items: [
        personalItem(101, 'customer-0', 'customer:one'),
        personalItem(102, 'contact-0-0', 'contact:one', customerRoot(0)),
        personalItem(103, 'customer-1', 'customer:one'),
        personalItem(104, 'contact-1-0', 'contact:one', customerRoot(1)),
        personalItem(105, 'contact-1-1', 'contact:two', customerRoot(1)),
      ],
    });
    const { admissions } = yield* projectSymmyCustomerIntake(scope, twice);
    expect(admissions.map(({ payload }) => payload)).toEqual([
      {
        childSources: [sourceRecord('contact:one'), sourceRecord('contact:two')],
        source: sourceRecord('customer:one'),
      },
    ]);
  }),
);

it.effect('knows every recheck of the job transaction before it opens, each child under its own commitment', () =>
  Effect.gen(function* rechecksBeforeTransaction() {
    const intake = yield* projectSymmyCustomerIntake(scope, yield* customerWithContact('customer:one'));
    const commitment = computeCanonicalValueHash(sourceRecord('contact:one'));
    const rechecks = yield* symmyCustomerIntakeRechecks(intake, [commitment], attempt);
    const [customer, contact] = intake.requests;
    expect(intake.requests).toHaveLength(2);
    expect(rechecks).toEqual([customer, { ...contact, preparation: { bindingCommitment: commitment, ...attempt } }]);
    for (const commitments of [[], [commitment, commitment]]) {
      expect(yield* symmyCustomerIntakeRechecks(intake, commitments, attempt).pipe(Effect.flip)).toMatchObject({
        code: 'route_denied',
        refusal: 'intake_plan_not_classifiable',
      });
    }
  }),
);

/** Reads as the preparation hands them to the job transaction, each under a credential of its own. */
const sealed = (reads: readonly SymmyIntakeUses[]) =>
  reads.map((uses, index) => ({
    gateway: {
      apiBaseUrl: 'https://privacy.example.test/privacy-api',
      authorization: Redacted.make(`Bearer sealed-before-the-transaction-${index}`),
      compositionRevision: 'a'.repeat(64),
      requestCorrelation: `recheck-${index}`,
    },
    uses,
  }));

it.effect('refuses the job when a use allowed before the transaction is withdrawn at the recheck', () =>
  Effect.gen(function* withdrawnBeforeRecheck() {
    const intake = yield* projectSymmyCustomerIntake(scope, yield* customerWithContact('customer:one'));
    const requests = yield* symmyCustomerIntakeRechecks(
      intake,
      [computeCanonicalValueHash(sourceRecord('contact:one'))],
      attempt,
    );
    const checks = sealed(requests.map((request) => [request] as const));
    const recheck = (reason: 'AUTHORITY_NOT_CURRENT' | 'PROCESSING_NOT_ALLOWED') => {
      let asked = 0;
      const privacyNow: typeof globalThis.fetch = () => {
        asked += 1;
        return Promise.resolve(Response.json({ evaluatedAt: observedAt, outcome: 'DENIED', reason }));
      };
      return recheckSymmyCustomerIntake(checks).pipe(
        Effect.flip,
        Effect.provideService(FetchHttpClient.Fetch, privacyNow),
        Effect.tap(() => Effect.sync(() => expect(asked).toBeGreaterThan(0))),
      );
    };
    expect(yield* recheck('PROCESSING_NOT_ALLOWED')).toMatchObject({
      code: 'route_denied',
      refusal: 'privacy_use_refused',
    });
    expect(yield* recheck('AUTHORITY_NOT_CURRENT')).toMatchObject({
      code: 'unavailable',
      refusal: 'privacy_authority_not_current',
    });
  }),
);

const sourceSync = (enabled: boolean) =>
  Effect.provideService(
    ConfigProvider.ConfigProvider,
    ConfigProvider.fromUnknown({ ONTOS_PRIVACY_SOURCE_SYNC_PROCESSING_ENABLED: String(enabled) }),
  );
/** New customers: uses without a native target, the only shape a Privacy set admits. */
const newCustomers = (count: number) =>
  Effect.forEach(
    customerIndexes(count),
    (index) =>
      Schema.decodeUnknownEffect(SourceProcessingEligibilityRequestSchema)({
        consumerModuleId: 'integration.symmy',
        operation: 'CUSTOMER_SOURCE_INTAKE',
        source: { ...source, occurrenceId: fixtureId(300 + index), recordId: `customer:${index}` },
        target: null,
      }),
    { concurrency: 1 },
  );
/** The caller's scope as the gateway verifier leaves it, with the route Shell signed for the request. */
const signedScope = (route: {
  readonly routeCode?: string;
  readonly routeKey: string;
  readonly sourceRouteId?: string;
}) =>
  trustVerifiedGatewayPrincipalContext(
    { ...scope, authenticationNamespaceId: 'internal.symmy.test' },
    'a'.repeat(64),
    undefined,
    undefined,
    undefined,
    Schema.decodeUnknownSync(RegisteredGatewayRouteScopeSchema)({
      legalEntityId,
      operations: [{ entrypointKey: 'integration.symmy.admit-symmy-job', schemaVersion: '1' }],
      principalId: scope.principalId,
      routeId: fixtureId(500),
      routeRevision: 'route-v1',
      sourceRouteId: routeRef,
      sourceRouteRevision: 'route-v1',
      tenantId,
      ...route,
    }),
  );
const customersScope = signedScope({ routeKey: 'customersBatch' });
const readSizes = (reads: readonly SymmyIntakeUses[]) => reads.map((uses) => uses.length);

it.effect('cuts the rechecks into ordered sets of at most 16 and keeps a lone use single', () =>
  Effect.gen(function* setBoundaries() {
    const expected: readonly (readonly [number, readonly number[]])[] = [
      [0, []],
      [1, [1]],
      [10, [10]],
      [16, [16]],
      [17, [16, 1]],
      [18, [16, 2]],
    ];
    for (const [count, sizes] of expected) {
      const requests = yield* newCustomers(count);
      const reads = yield* planSymmyIntakeReads(customersScope, requests).pipe(sourceSync(true));
      expect(readSizes(reads)).toEqual(sizes);
      expect(reads.flat()).toEqual(requests);
    }
  }),
);

it.effect('keeps every use single without source sync, and a use with a native target single always', () =>
  Effect.gen(function* singleProtocol() {
    const [first, second, third] = yield* newCustomers(3);
    assert.isOk(first !== undefined && second !== undefined && third !== undefined);
    const targeted = { ...second, target: { kind: 'PARTY' as const, resourceId: partyRef.resourceId } };
    const requests = [first, targeted, third];
    expect(readSizes(yield* planSymmyIntakeReads(customersScope, requests).pipe(sourceSync(false)))).toEqual([1, 1, 1]);
    expect(yield* planSymmyIntakeReads(customersScope, requests).pipe(sourceSync(true))).toEqual([
      [first, third],
      [targeted],
    ]);
  }),
);

it.effect('selects a set only on the signed customers route without a group selector', () =>
  Effect.gen(function* setRouteOnly() {
    const requests = yield* newCustomers(3);
    expect(yield* planSymmyIntakeReads(customersScope, requests)).toEqual([requests]);
    for (const other of [
      signedScope({ routeCode: 'WHOLESALE', routeKey: 'customerGroupCustomersBatch' }),
      signedScope({ routeKey: 'customerGroupCustomersBatch' }),
      signedScope({ routeCode: 'WHOLESALE', routeKey: 'customersBatch' }),
      signedScope({ routeKey: 'customerGroupsBatch' }),
      // The signed route names another source route than the planned records.
      signedScope({ routeKey: 'customersBatch', sourceRouteId: fixtureId(501) }),
      // The same facts without the verified signature.
      scope,
    ]) {
      expect(yield* planSymmyIntakeReads(other, requests)).toEqual(requests.map((request) => [request]));
    }
  }).pipe(sourceSync(true)),
);

it.effect('refuses a sealed set when the job transaction runs under a customer group route', () =>
  Effect.gen(function* groupRouteCoverage() {
    const intake = { admissions: [], requests: yield* newCustomers(2) };
    const reads = yield* planSymmyIntakeReads(customersScope, intake.requests);
    const prepared = {
      authorizedChecks: sealed(reads),
      bindingCommitments: [],
      preparationId: attempt.preparationId,
    };
    expect(readSizes(reads)).toEqual([2]);
    expect(yield* requireSymmyIntakeCoverage(customersScope, intake, prepared, attempt.invocationId)).toEqual(reads);
    const groupScope = signedScope({ routeCode: 'WHOLESALE', routeKey: 'customerGroupCustomersBatch' });
    expect(
      yield* requireSymmyIntakeCoverage(groupScope, intake, prepared, attempt.invocationId).pipe(Effect.flip),
    ).toMatchObject({ code: 'route_denied', refusal: 'request_outside_route' });
  }).pipe(sourceSync(true)),
);

/** An intake of one new customer and its contact, the contact still only prepared. */
const newCustomerWithContact = Effect.gen(function* newCustomerIntake() {
  const intake = yield* projectSymmyCustomerIntake(scope, yield* customerWithContact('customer:one'));
  return { ...intake, requests: intake.requests.map((request) => ({ ...request, target: null })) };
});

it.effect('joins a prepared contact to the set of its customer and refuses any other coverage of the intake', () =>
  Effect.gen(function* preparedCoverage() {
    const intake = yield* newCustomerWithContact;
    const bindingCommitments = [computeCanonicalValueHash(sourceRecord('contact:one'))];
    const requests = yield* symmyCustomerIntakeRechecks(intake, bindingCommitments, attempt);
    const reads = yield* planSymmyIntakeReads(customersScope, requests);
    expect(reads).toEqual([requests]);
    expect(requests[1]?.preparation).toEqual({ bindingCommitment: bindingCommitments[0], ...attempt });

    const { preparationId } = attempt;
    const cover = (covered: readonly SymmyIntakeUses[], invocationId = attempt.invocationId) =>
      requireSymmyIntakeCoverage(
        customersScope,
        intake,
        { authorizedChecks: sealed(covered), bindingCommitments, preparationId },
        invocationId,
      );
    expect(yield* cover(reads)).toEqual(reads);
    const [customer, contact] = requests;
    const [, unprepared] = intake.requests;
    assert.isOk(customer !== undefined && contact !== undefined && unprepared !== undefined);
    const otherCoverage: readonly (readonly SymmyIntakeUses[])[] = [
      [],
      [...reads, ...reads],
      [[customer]],
      [[contact, customer]],
      [[customer], [contact]],
      [[customer, unprepared]],
    ];
    for (const covered of otherCoverage) {
      expect(yield* cover(covered).pipe(Effect.flip)).toMatchObject({ code: 'route_denied' });
    }
    expect(yield* cover(reads, itemId).pipe(Effect.flip)).toMatchObject({ code: 'route_denied' });
  }).pipe(sourceSync(true)),
);

const allowed = (request: SourceProcessingEligibilityRequest) => ({
  authorityIncarnation: 'akros-symmy-source-sync-v3',
  authorityRevision: 'v3',
  evaluatedAt: observedAt,
  evidence: {
    _tag: 'SOURCE_SYNC_PROCESSING_POLICY',
    consumerModuleId: request.consumerModuleId,
    dataUse: 'SOURCE_CUSTOMER_SYNC',
    legalEntityId: 'c0c78a3e-6e2a-57e0-9d0d-86253499fee7',
    operation: request.operation,
    policyId: 'akros-symmy-source-sync-v3',
    policyRevision: 'v3',
    purpose: 'CUSTOMER_IMPORT',
    source: request.source,
    target: request.target,
    tenantId: 'bceaa540-13eb-5508-9ac0-9ed7e40a2ee9',
    trustedDecisionTime: observedAt,
    validUntil: null,
  },
  outcome: 'ALLOWED',
});
const refusedFor = (reason: string) => ({ evaluatedAt: observedAt, outcome: 'DENIED', reason });

/** Rechecks sealed Reads against a Privacy that answers each set with `answer`, and records what was asked. */
const recheckSets = Effect.fnUntraced(function* recheckSets(
  reads: readonly SymmyIntakeUses[],
  answer: (requests: readonly SourceProcessingEligibilityRequest[]) => Response,
) {
  const asked: {
    authorization: string | null;
    path: string;
    requests: readonly SourceProcessingEligibilityRequest[];
  }[] = [];
  const privacyNow: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const { requests } = Schema.decodeUnknownSync(SourceProcessingEligibilitySetRequestSchema)(await request.json());
    asked.push({
      authorization: request.headers.get('authorization'),
      path: new URL(request.url).pathname,
      requests,
    });
    return answer(requests);
  };
  const result = yield* recheckSymmyCustomerIntake(sealed(reads)).pipe(
    Effect.result,
    Effect.provideService(FetchHttpClient.Fetch, privacyNow),
  );
  return { asked, result };
});

it.effect('asks Privacy once for each sealed set, with its exact ordered uses, again at every recheck', () =>
  Effect.gen(function* oneReadPerSet() {
    const requests = yield* newCustomers(32);
    const reads = yield* planSymmyIntakeReads(customersScope, requests).pipe(sourceSync(true));
    for (const _attempt of [1, 2]) {
      const { asked, result } = yield* recheckSets(reads, (uses) => Response.json({ decisions: uses.map(allowed) }));
      expect(Result.isSuccess(result)).toBe(true);
      expect(asked).toHaveLength(2);
      for (const [index, chunk] of [requests.slice(0, 16), requests.slice(16)].entries()) {
        expect(asked).toContainEqual({
          authorization: `Bearer sealed-before-the-transaction-${index}`,
          path: '/privacy-api/reads/source-processing-eligibility-set',
          requests: chunk,
        });
      }
    }
  }),
);

it.effect('refuses the whole job for one denied use of a set and keeps a retry apart from a refusal', () =>
  Effect.gen(function* mixedDecisions() {
    const reads = yield* planSymmyIntakeReads(customersScope, yield* newCustomers(3)).pipe(sourceSync(true));
    for (const { failure, reason } of [
      { failure: { code: 'route_denied', refusal: 'privacy_use_refused' }, reason: 'PROCESSING_NOT_ALLOWED' },
      { failure: { code: 'route_denied', refusal: 'privacy_use_refused' }, reason: 'PROTECTED_MATERIAL' },
      { failure: { code: 'unavailable', refusal: 'privacy_authority_not_current' }, reason: 'AUTHORITY_NOT_CURRENT' },
    ]) {
      const { asked, result } = yield* recheckSets(reads, (uses) =>
        Response.json({ decisions: uses.map((use, index) => (index === 2 ? refusedFor(reason) : allowed(use))) }),
      );
      assert.isOk(Result.isFailure(result));
      expect(result.failure).toMatchObject(failure);
      expect(asked).toHaveLength(1);
    }
  }),
);

it.effect('fails closed on an unusable set answer and never asks again one by one', () =>
  Effect.gen(function* unusableAnswers() {
    const reads = yield* planSymmyIntakeReads(customersScope, yield* newCustomers(3)).pipe(sourceSync(true));
    const answers: readonly ((uses: readonly SourceProcessingEligibilityRequest[]) => Response)[] = [
      (uses) => Response.json({ decisions: uses.slice(1).map(allowed) }),
      (uses) => Response.json({ decisions: [...uses, ...uses.slice(0, 1)].map(allowed) }),
      (uses) => Response.json({ decisions: uses.toReversed().map(allowed) }),
      ...[{ operation: 'EVIDENCE_READ' }, { consumerModuleId: 'party.registry' }].map(
        (change) => (uses: readonly SourceProcessingEligibilityRequest[]) =>
          Response.json({
            decisions: uses.map((use) => {
              const decision = allowed(use);
              return { ...decision, evidence: { ...decision.evidence, ...change } };
            }),
          }),
      ),
      (uses) => Response.json({ decisions: uses.map(() => ({ outcome: 'ALLOWED' })) }),
      () => new Response('not json', { headers: { 'content-type': 'application/json' } }),
      () => {
        throw new DOMException('The Privacy read timed out', 'TimeoutError');
      },
    ];
    for (const answer of answers) {
      const { asked, result } = yield* recheckSets(reads, answer);
      assert.isOk(Result.isFailure(result));
      expect(result.failure.code).toBe('unavailable');
      expect(asked).toHaveLength(1);
    }
  }),
);

it.effect('refuses an answer that leaves out a customer or a commitment', () =>
  Effect.gen(function* incompleteAnswer() {
    const intake = yield* projectSymmyCustomerIntake(scope, yield* unitOf(2, 1));
    const { privacy } = recordingPrivacy(() => false);
    for (const cut of [
      (answer: readonly (readonly string[])[]) => answer.slice(1),
      (answer: readonly (readonly string[])[]) => answer.map((commitments) => commitments.slice(1)),
    ]) {
      const refused = yield* settleSymmyCustomerIntake(
        intake,
        {
          ...privacy,
          admit: (payload, key) =>
            privacy
              .admit(payload, key)
              .pipe(Effect.map((answer) => (payload.preparation === undefined ? answer : cut(answer)))),
        },
        attempt,
      ).pipe(Effect.flip);
      expect(refused).toMatchObject({ code: 'unavailable' });
    }
  }),
);

it.layer(NodeCrypto.layer)((suite) => {
  suite.effect('requires the exact post-permission preparation and rejects changed scope, invocation or intake', () =>
    Effect.gen(function* preparationIdentity() {
      const job = yield* customerWithContact('customer:one');
      const intake = yield* projectSymmyCustomerIntake(scope, job);
      const actionInvocationId = '10000000-0000-4000-8000-000000000090';
      const prepared = {
        actionInvocationId,
        authorizedChecks: [],
        bindingCommitments: [],
        intakeHash: computeCanonicalValueHash(intake),
        preparationId: attempt.preparationId,
        scope,
      };
      const current = { actionInvocationId, intake, scope };
      expect(customerIntakePreparationMatches(prepared, current)).toBe(true);
      expect(customerIntakePreparationMatches(prepared, { ...current, actionInvocationId: itemId })).toBe(false);
      expect(
        customerIntakePreparationMatches(prepared, {
          ...current,
          scope: { ...scope, principalId: partyRef.resourceId },
        }),
      ).toBe(false);
      expect(
        customerIntakePreparationMatches(prepared, { ...current, scope: { ...scope, legalEntityId: itemId } }),
      ).toBe(false);
      expect(customerIntakePreparationMatches(prepared, { ...current, intake: { ...intake, requests: [] } })).toBe(
        false,
      );
      expect(yield* requireSymmyCustomerIntakePrivacy(scope, job, actionInvocationId).pipe(Effect.flip)).toMatchObject({
        code: 'unavailable',
      });
    }),
  );
});
