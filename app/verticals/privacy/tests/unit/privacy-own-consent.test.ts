import { createHash } from 'node:crypto';

import { RetailConsentBindingResponseSchema } from '@app/commerce-customer-context/api/retail-consent-binding';
import { COMMERCE_AUTHENTICATION_NAMESPACE_ID } from '@app/commerce-customer-context/portal-auth/contracts';
import type { OperationalScope } from '@app/core-runtime';
import { OwnConsentChangeSchema } from '@app/privacy-contracts/domain/own-consent';
import { describe, expect, it } from 'effect-rstest';
import { Effect, Option, Schema } from 'effect';
import { TestClock } from 'effect/testing';

import { createActionCollector } from '../../../../packages/core-runtime/src/actions/collector.ts';
import { PrivacyActionRejected } from '../../src/actions/privacy-action-rejected.ts';
import { OwnConsentRefused } from '../../shared/domain/own-consent-refused.ts';
import { ConsentDecisionSchema } from '../../shared/domain/privacy-consent-decision.ts';
import type { ConsentDecision } from '../../shared/domain/privacy-consent-decision.ts';
import type { ConsentScope } from '../../shared/domain/privacy-consent-scope.ts';
import { ConsentSelfServiceRequestSchema } from '../../shared/domain/privacy-consent-self-service.ts';
import type { PrivacyNoticeProvision } from '../../shared/domain/privacy-notice-provision.ts';
import { PrivacyNoticeVersionSchema } from '../../shared/domain/privacy-notice-version.ts';
import { PrivacySubjectRecordSchema } from '../../shared/domain/privacy-subject.ts';
import { ProcessingPurposeSchema } from '../../shared/domain/processing-purpose.ts';
import {
  consentSelfServiceAction,
  consentSelfServiceAuthorityForScope,
  handleConsentSelfService,
} from '../../src/actions/consent-self-service.action.ts';
import type { ConsentSelfServiceServices } from '../../src/actions/consent-self-service.action.ts';
import { ConsentSelfServiceAuthorityLive } from '../../src/integrations/commerce-customer-context/commerce-customer-context-consent-self-service.service.ts';
import type { ConsentBinding } from '../../src/integrations/commerce-customer-context/commerce-customer-context-consent-binding.ts';
import {
  OwnConsentAuthority,
  ownConsentDenied,
} from '../../src/integrations/commerce-customer-context/own-consent-authority.service.ts';
import type { SubjectConsentHistory } from '../../src/persistence/privacy-operation-repository.ts';
import { listOwnConsents } from '../../src/services/own-consent.service.ts';
import type { OwnConsentServices } from '../../src/services/own-consent.service.ts';

/*
 * A signed-in storefront customer's own marketing Consent (#332, #1412): what they are listed, and what Privacy records
 * when they give or withdraw. Customer Context and the database are replaced; the Action handler, the own-Consent rules
 * and the deployed Consent Self-Service authority run for real.
 */

const now = '2026-12-08T10:00:00.000Z';
const earlier = '2026-12-01T10:00:00.000Z';
const tenantId = '00000000-0000-4000-8000-000000000201';
const principalId = '00000000-0000-4000-8000-000000000202';
const legalEntityId = '00000000-0000-4000-8000-000000000203';
const actionInvocationId = '00000000-0000-4000-8000-000000000204';
const profileId = '00000000-0000-4000-8000-000000000205';
const purposeId = '00000000-0000-4000-8000-000000000206';
const versionId = '00000000-0000-4000-8000-000000000207';
const emailNoticeId = '00000000-0000-4000-8000-000000000208';
const smsNoticeId = '00000000-0000-4000-8000-000000000209';
const otherPurposeId = '00000000-0000-4000-8000-000000000210';
const otherVersionId = '00000000-0000-4000-8000-000000000211';
const controllerRef = 'controller:shop';

const partyRef = (resourceId: string) => ({
  moduleId: 'party.registry',
  resourceId,
  resourceType: 'party.registry.party',
  tenantId,
});
const customerParty = partyRef('30000000-0000-4000-8000-000000000001');
const strangerParty = partyRef('30000000-0000-4000-8000-000000000002');

const subjectRecord = (resourceId: string, party: ReturnType<typeof partyRef>) =>
  Schema.decodeUnknownSync(PrivacySubjectRecordSchema)({
    createdAt: earlier,
    subject: { kind: 'DATA_SUBJECT', partyRef: party },
    subjectRef: { moduleId: 'privacy.core', resourceId, resourceType: 'privacy.core.privacy-subject', tenantId },
    updatedAt: earlier,
  });
const customer = subjectRecord('subject:customer', customerParty);
const stranger = subjectRecord('subject:stranger', strangerParty);

const purpose = (id: string, version: string, meaning: string, dimensions: readonly string[]) =>
  Schema.decodeUnknownSync(ProcessingPurposeSchema)({
    businessCode: 'MARKETING',
    createdAt: earlier,
    governanceOwnerId: '00000000-0000-4000-8000-000000000212',
    legalEntityId,
    lifecycle: 'ACTIVE',
    purposeRef: { moduleId: 'privacy.core', resourceId: id, resourceType: 'privacy.core.processing-purpose', tenantId },
    retiredAt: null,
    versions: [
      {
        effectiveFrom: earlier,
        effectiveTo: null,
        materialChangeAssessment: null,
        meaning,
        recordedAt: earlier,
        requiredConsentDimensions: dimensions,
        versionId: version,
        versionNumber: 1,
      },
    ],
  });
const marketing = purpose(purposeId, versionId, 'Obchodní sdělení', ['COMMUNICATION_CHANNEL']);
const profiling = purpose(otherPurposeId, otherVersionId, 'Profilování', []);

const marketingNotice = (id: string, channel: string) =>
  Schema.decodeUnknownSync(PrivacyNoticeVersionSchema)({
    applicableScope: {
      facts: [
        { dimension: 'CHANNEL', value: channel },
        { dimension: 'CONTROLLER_SCOPE', value: controllerRef },
        { dimension: 'PROCESSING_PURPOSE', value: purposeId },
        { dimension: 'PROCESSING_PURPOSE_VERSION', value: versionId },
      ],
      operation: 'MARKETING_CONSENT_OFFER',
      processingScopeRef: { scopeId: `marketing-${channel}`, scopeType: 'privacy.processing-scope' },
    },
    contentIdentity: `sha256:${channel}`,
    effectiveFrom: earlier,
    effectiveTo: null,
    evidenceArtifactRef: null,
    language: 'cs-CZ',
    noticeRef: {
      moduleId: 'privacy.core',
      resourceId: id,
      resourceType: 'privacy.core.privacy-notice-version',
      tenantId,
    },
    recordedAt: earlier,
    versionId: id,
    versionNumber: 1,
    wording: `Souhlas se zasíláním obchodních sdělení (${channel}).`,
  });
const notices = [marketingNotice(emailNoticeId, 'EMAIL'), marketingNotice(smsNoticeId, 'SMS')];

const scopeOf = (
  scopeRef: string,
  subject: typeof customer,
  dimensions: ConsentScope['materialDimensions'],
  ofPurpose = marketing,
): ConsentScope => ({
  controllerRef,
  materialDimensions: dimensions,
  privacySubjectRef: subject.subjectRef,
  processingPurposeRef: ofPurpose.purposeRef,
  purposeMeaning: ofPurpose.versions[0]?.meaning ?? '',
  purposeVersionRef: ofPurpose.versions[0]?.versionId ?? '',
  scopeRef,
});
const emailScope = scopeOf('scope:email', customer, [{ kind: 'COMMUNICATION_CHANNEL', value: 'EMAIL' }]);
const strangerScope = scopeOf('scope:stranger-email', stranger, [{ kind: 'COMMUNICATION_CHANNEL', value: 'EMAIL' }]);
const profilingScope = scopeOf('scope:profiling', customer, [], profiling);

const decided = (scope: ConsentScope, decision: ConsentDecision['decision'], id: string): ConsentDecision =>
  Schema.decodeUnknownSync(ConsentDecisionSchema)({
    actorEvidence: null,
    decision,
    decisionId: id,
    effectiveAt: earlier,
    flowEvidenceRefs: [`flow:${id}`],
    noticeEvidenceRefs: [`notice-evidence:${id}`],
    provenanceRefs: [`provenance:${id}`],
    recordedAt: earlier,
    scope,
  });
const historyOf = (decisions: readonly ConsentDecision[]): SubjectConsentHistory => {
  const last = decisions.at(-1);
  if (last === undefined) {
    throw new Error('A history has a decision');
  }
  return {
    decisions,
    privacySubjectId: last.scope.privacySubjectRef.resourceId,
    resolution: { decision: last, outcome: 'CURRENT' },
    scopeRef: last.scope.scopeRef,
  };
};
const grantedEmail = historyOf([decided(emailScope, 'GRANTED', 'decision:email-granted')]);
const grantedProfiling = historyOf([decided(profilingScope, 'GRANTED', 'decision:profiling-granted')]);
const grantedStranger = historyOf([decided(strangerScope, 'GRANTED', 'decision:stranger-granted')]);

const bindingOf = Schema.decodeUnknownSync(RetailConsentBindingResponseSchema);
const binding = bindingOf({
  bindingRef: {
    moduleId: 'commerce.customer-context',
    resourceId: 'binding:customer',
    resourceType: 'commerce.customer-context.retail-portal-profile-binding',
    tenantId,
  },
  bindingRevision: 4,
  enrollmentEvidenceRef: 'enrollment:customer',
  freshness: { observedAt: now, revision: '4', sourceModuleId: 'commerce.customer-context', status: 'CURRENT' },
  partyRef: customerParty,
  principalRef: {
    moduleId: 'core.identity',
    resourceId: principalId,
    resourceType: 'core.identity.principal',
    tenantId,
  },
  profileRef: {
    moduleId: 'commerce.customer-context',
    resourceId: profileId,
    resourceType: 'commerce.customer-context.retail-customer-profile',
    tenantId,
  },
  sellingLegalEntityRef: {
    moduleId: 'core.identity',
    resourceId: legalEntityId,
    resourceType: 'core.identity.legal-entity',
    tenantId,
  },
});

const storefrontScope: OperationalScope = {
  authBindingId: '00000000-0000-4000-8000-000000000213',
  authContextRef: 'auth-context:customer',
  authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
  authMethod: 'session',
  correlationId: 'privacy-own-consent-test',
  legalEntityId,
  principalId,
  tenantId,
  trustedStorefrontId: '00000000-0000-4000-8000-000000000214',
};

interface World {
  readonly bindings: ConsentBinding[];
  readonly histories: readonly SubjectConsentHistory[];
  readonly observations: { count: number };
  readonly provisions: PrivacyNoticeProvision[];
  readonly recorded: ConsentDecision[];
}

const worldOf = (histories: readonly SubjectConsentHistory[], bindings: ConsentBinding[] = []): World => ({
  bindings,
  histories,
  observations: { count: 0 },
  provisions: [],
  recorded: [],
});

/** Customer Context answers the customer's own binding; a queued answer replaces it once, in order. */
const ownAuthority = (world: World): OwnConsentAuthority['Service'] =>
  OwnConsentAuthority.of({
    digest: (text) => Effect.succeed(createHash('sha256').update(text).digest('hex')),
    observeBinding: (_scope, retailProfileId) => {
      world.observations.count += 1;
      if (retailProfileId !== profileId) {
        return Effect.fail(ownConsentDenied());
      }
      return Effect.succeed(world.bindings.shift() ?? binding);
    },
  });

const ownServices = (world: World): OwnConsentServices => ({
  authority: ownAuthority(world),
  operations: {
    listConsentHistories: (_tenant, _legalEntity, subjectIds) => {
      const wanted = new Set(subjectIds);
      return Effect.succeed(world.histories.filter(({ privacySubjectId }) => wanted.has(privacySubjectId)));
    },
    listNoticeVersions: () => Effect.succeed(notices),
    listSubjects: () => Effect.succeed([customer, stranger]),
  },
  purposes: { list: () => Effect.succeed([marketing, profiling]) },
});

const contextFor = (world: World, scope: OperationalScope = storefrontScope) =>
  Effect.gen(function* makeContext() {
    const own = ownServices(world);
    const subjects = {
      listSubjects: own.operations.listSubjects,
      readCurrentConsent: () => Effect.succeed({ outcome: 'ABSENT' as const }),
    };
    const authority = yield* consentSelfServiceAuthorityForScope({
      scope,
      subjects,
    }).pipe(Effect.provide(ConsentSelfServiceAuthorityLive), Effect.provideService(OwnConsentAuthority, own.authority));
    const collector = createActionCollector(
      consentSelfServiceAction.descriptor.domainEvents,
      'privacy.core',
      consentSelfServiceAction.descriptor.accessEvidencePolicy,
      consentSelfServiceAction.descriptor.auditEvidenceSchema,
    );
    const services: ConsentSelfServiceServices = {
      authority,
      consentDecision: {
        get: (_tenant, _legalEntity, id) =>
          Effect.succeed(
            Option.fromNullishOr([marketing, profiling].find(({ purposeRef }) => purposeRef.resourceId === id)),
          ),
        recordConsentDecision: (_tenant, _legalEntity, _invocation, decision) => {
          world.recorded.push(decision);
          return Effect.succeed(decision);
        },
      },
      own: {
        ...own,
        provisions: {
          record: (_tenant, _legalEntity, _invocation, provision) => {
            world.provisions.push(provision);
            return Effect.succeed(provision);
          },
        },
      },
    };
    return {
      actionInvocationId,
      addDomainEvent: collector.addDomainEvent,
      addOutboxMessage: collector.addOutboxMessage,
      compositionRevision: 'test-composition',
      recordAuditEvidence: collector.recordAuditEvidence,
      recordDataAccess: collector.recordDataAccess,
      scope,
      services,
    };
  });

const change = (input: {
  readonly decision: 'GRANTED' | 'WITHDRAWN';
  readonly expectedRevision: number;
  readonly noticeId?: string;
  readonly scopeRef: string;
}) =>
  Schema.decodeUnknownSync(OwnConsentChangeSchema)({
    ...input,
    kind: 'OWN_RETAIL_PROFILE',
    retailProfileId: profileId,
  });

const run = (world: World, payload: ReturnType<typeof change>, scope?: OperationalScope) =>
  Effect.gen(function* runChange() {
    yield* TestClock.setTime(Date.parse(now));
    const context = yield* contextFor(world, scope);
    return yield* handleConsentSelfService(payload, context);
  });

const refusalOf = (world: World, payload: ReturnType<typeof change>, scope?: OperationalScope) =>
  run(world, payload, scope).pipe(
    Effect.flip,
    Effect.map((error) => (Schema.is(OwnConsentRefused)(error) ? error.code : error._tag)),
  );

const listed = (world: World, language?: string) =>
  Effect.gen(function* list() {
    return yield* listOwnConsents(
      storefrontScope,
      language === undefined ? { retailProfileId: profileId } : { language, retailProfileId: profileId },
      ownServices(world),
      now,
    );
  });

describe('Own marketing Consent of a signed-in storefront customer', () => {
  it.effect('lists own marketing scopes and the offered channels not decided yet, and nothing else', () =>
    Effect.gen(function* listsOwn() {
      const { consents } = yield* listed(worldOf([grantedEmail, grantedProfiling, grantedStranger]), 'cs-CZ');
      expect(consents.map(({ channel, revision, state }) => [channel, state, revision])).toStrictEqual([
        ['EMAIL', 'GIVEN', 1],
        ['SMS', 'NOT_GIVEN', 0],
      ]);
      const [email, sms] = consents;
      expect(email).toStrictEqual({
        channel: 'EMAIL',
        decisionId: 'decision:email-granted',
        effectiveAt: earlier,
        purposeMeaning: 'Obchodní sdělení',
        revision: 1,
        scopeRef: 'scope:email',
        state: 'GIVEN',
      });
      // The offered channel shows the Notice to give on; its scope reference names no Subject or Party.
      expect(sms?.notice?.noticeId).toBe(smsNoticeId);
      expect(sms?.scopeRef).toMatch(/^marketing-sms-[0-9a-f]{40}$/u);
      const text = JSON.stringify(consents);
      for (const hidden of [
        'subject:',
        customerParty.resourceId,
        'scope:stranger',
        'scope:profiling',
        'notice-evidence',
      ]) {
        expect(text).not.toContain(hidden);
      }
    }),
  );

  it.effect('lists a scope with a conflicting history as unresolved', () =>
    Effect.gen(function* listsConflict() {
      const grant = decided(emailScope, 'GRANTED', 'decision:email-granted');
      const withdrawal = decided(emailScope, 'WITHDRAWN', 'decision:email-withdrawn');
      const { consents } = yield* listed(
        worldOf([
          {
            decisions: [grant, withdrawal],
            privacySubjectId: customer.subjectRef.resourceId,
            resolution: { decisions: [grant, withdrawal], outcome: 'CONFLICT', reason: 'SAME_EFFECTIVE_TIME' },
            scopeRef: emailScope.scopeRef,
          },
        ]),
      );
      expect(consents.find(({ channel }) => channel === 'EMAIL')).toMatchObject({ revision: 2, state: 'UNRESOLVED' });
    }),
  );

  it.effect('gives an offered channel on the Notice shown, recording the Notice Provision as its evidence', () =>
    Effect.gen(function* gives() {
      const world = worldOf([grantedEmail]);
      const { consents } = yield* listed(world, 'cs-CZ');
      const sms = consents.find(({ channel }) => channel === 'SMS');
      const result = yield* run(
        world,
        change({ decision: 'GRANTED', expectedRevision: 0, noticeId: smsNoticeId, scopeRef: sms?.scopeRef ?? '' }),
      );
      expect(result.decision).toMatchObject({ decision: 'GRANTED', effectiveAt: now });
      expect(result.decision.scope.materialDimensions).toStrictEqual([{ kind: 'COMMUNICATION_CHANNEL', value: 'SMS' }]);
      expect(result.decision.scope.privacySubjectRef).toStrictEqual(customer.subjectRef);
      expect(world.provisions).toHaveLength(1);
      expect(world.provisions[0]).toMatchObject({
        noticeVersionRef: smsNoticeId,
        outcome: 'PROVEN_PROVISION',
        privacySubjectRef: customer.subjectRef.resourceId,
        processingScopeRef: sms?.scopeRef,
      });
      expect(result.decision.noticeEvidenceRefs).toStrictEqual([world.provisions[0]?.provisionId]);
      expect(result.decision.flowEvidenceRefs).toContain('binding:customer');
      expect(world.recorded).toStrictEqual([result.decision]);
    }),
  );

  it.effect('records the same decision and evidence for the same invocation', () =>
    Effect.gen(function* replays() {
      const first = worldOf([]);
      const second = worldOf([]);
      const { consents } = yield* listed(first);
      const email = consents.find(({ channel }) => channel === 'EMAIL');
      const payload = change({
        decision: 'GRANTED',
        expectedRevision: 0,
        noticeId: emailNoticeId,
        scopeRef: email?.scopeRef ?? '',
      });
      const one = yield* run(first, payload);
      const two = yield* run(second, payload);
      expect(two.decision).toStrictEqual(one.decision);
      expect(second.provisions).toStrictEqual(first.provisions);
    }),
  );

  it.effect('refuses a give without the Notice, or on a Notice that is not the one for that channel', () =>
    Effect.gen(function* refusesNotice() {
      const world = worldOf([]);
      const { consents } = yield* listed(world);
      const scopeRef = consents.find(({ channel }) => channel === 'EMAIL')?.scopeRef ?? '';
      expect(yield* refusalOf(world, change({ decision: 'GRANTED', expectedRevision: 0, scopeRef }))).toBe(
        'privacy_own_consent_notice_invalid',
      );
      expect(
        yield* refusalOf(world, change({ decision: 'GRANTED', expectedRevision: 0, noticeId: smsNoticeId, scopeRef })),
      ).toBe('privacy_own_consent_notice_invalid');
      expect(
        yield* refusalOf(
          world,
          change({
            decision: 'GRANTED',
            expectedRevision: 0,
            noticeId: '00000000-0000-4000-8000-000000000299',
            scopeRef,
          }),
        ),
      ).toBe('privacy_own_consent_notice_invalid');
      expect(world.provisions).toStrictEqual([]);
      expect(world.recorded).toStrictEqual([]);
    }),
  );

  it.effect('withdraws an own grant, citing the evidence of the grant it withdraws', () =>
    Effect.gen(function* withdraws() {
      const world = worldOf([grantedEmail]);
      const result = yield* run(world, change({ decision: 'WITHDRAWN', expectedRevision: 1, scopeRef: 'scope:email' }));
      expect(result.decision).toMatchObject({
        decision: 'WITHDRAWN',
        noticeEvidenceRefs: ['notice-evidence:decision:email-granted'],
      });
      expect(result.decision.scope).toStrictEqual(emailScope);
      expect(world.provisions).toStrictEqual([]);
    }),
  );

  it.effect('withdraws an own Consent that is not marketing, but never gives one', () =>
    Effect.gen(function* nonMarketing() {
      const world = worldOf([grantedProfiling]);
      const withdrawn = yield* run(
        world,
        change({ decision: 'WITHDRAWN', expectedRevision: 1, scopeRef: 'scope:profiling' }),
      );
      expect(withdrawn.decision.decision).toBe('WITHDRAWN');
      const again = worldOf([historyOf([decided(profilingScope, 'WITHDRAWN', 'decision:profiling-withdrawn')])]);
      expect(
        yield* refusalOf(
          again,
          change({ decision: 'GRANTED', expectedRevision: 1, noticeId: emailNoticeId, scopeRef: 'scope:profiling' }),
        ),
      ).toBe('privacy_own_consent_not_found');
    }),
  );

  it.effect("refuses another person's or an unknown scope with one neutral answer", () =>
    Effect.gen(function* refusesForeign() {
      const world = worldOf([grantedEmail, grantedStranger]);
      for (const scopeRef of ['scope:stranger-email', 'scope:unknown']) {
        expect(yield* refusalOf(world, change({ decision: 'WITHDRAWN', expectedRevision: 1, scopeRef }))).toBe(
          'privacy_own_consent_not_found',
        );
        expect(
          yield* refusalOf(
            world,
            change({ decision: 'GRANTED', expectedRevision: 1, noticeId: emailNoticeId, scopeRef }),
          ),
        ).toBe('privacy_own_consent_not_found');
      }
      expect(world.recorded).toStrictEqual([]);
    }),
  );

  it.effect('refuses a change made on a revision the customer did not see', () =>
    Effect.gen(function* refusesStale() {
      const world = worldOf([grantedEmail]);
      expect(
        yield* refusalOf(world, change({ decision: 'WITHDRAWN', expectedRevision: 0, scopeRef: 'scope:email' })),
      ).toBe('privacy_own_consent_stale');
      expect(world.recorded).toStrictEqual([]);
    }),
  );

  it.effect('serves no impersonation, support or other session, and no raw request from a storefront customer', () =>
    Effect.gen(function* refusesSessions() {
      const payload = change({ decision: 'WITHDRAWN', expectedRevision: 1, scopeRef: 'scope:email' });
      const impersonated = worldOf([grantedEmail]);
      expect(
        yield* refusalOf(impersonated, payload, {
          ...storefrontScope,
          impersonatedByPrincipalId: '00000000-0000-4000-8000-000000000215',
        }),
      ).toBe('privacy_own_consent_denied');
      expect(yield* refusalOf(impersonated, payload, { ...storefrontScope, authMethod: 'support_impersonation' })).toBe(
        'privacy_own_consent_denied',
      );
      expect(impersonated.observations.count).toBe(0);
      const raw = Schema.decodeUnknownSync(ConsentSelfServiceRequestSchema)({
        decision: 'WITHDRAWN',
        noticeEvidenceRefs: ['notice:raw'],
        path: {
          kind: 'CURRENT_PROFILE_BINDING',
          operation: 'CONSENT_WITHDRAW',
          operationRef: 'operation:raw',
          profileRef: profileId,
          requestRef: 'request:raw',
          scopeRef: strangerScope.scopeRef,
          subjectRef: stranger.subjectRef,
        },
        scope: strangerScope,
      });
      const world = worldOf([grantedStranger]);
      const error = yield* Effect.gen(function* rawChange() {
        yield* TestClock.setTime(Date.parse(now));
        return yield* handleConsentSelfService(raw, yield* contextFor(world));
      }).pipe(Effect.flip);
      expect(Schema.is(PrivacyActionRejected)(error)).toBe(true);
      expect(world.recorded).toStrictEqual([]);
    }),
  );

  it.effect('refuses when Customer Context denies the profile or its binding changes before the write', () =>
    Effect.gen(function* refusesBinding() {
      const foreign = worldOf([grantedEmail]);
      const error = yield* Effect.gen(function* foreignProfile() {
        yield* TestClock.setTime(Date.parse(now));
        const context = yield* contextFor(foreign);
        return yield* handleConsentSelfService(
          Schema.decodeUnknownSync(OwnConsentChangeSchema)({
            decision: 'WITHDRAWN',
            expectedRevision: 1,
            kind: 'OWN_RETAIL_PROFILE',
            retailProfileId: '00000000-0000-4000-8000-000000000299',
            scopeRef: 'scope:email',
          }),
          context,
        );
      }).pipe(Effect.flip);
      expect(Schema.is(OwnConsentRefused)(error) && error.code).toBe('privacy_own_consent_denied');
      const changed = worldOf([grantedEmail], [binding, { ...binding, bindingRevision: 5 }]);
      expect(
        yield* refusalOf(changed, change({ decision: 'WITHDRAWN', expectedRevision: 1, scopeRef: 'scope:email' })),
      ).toBe('privacy_own_consent_denied');
      const otherParty = worldOf([grantedEmail], [binding, bindingOf({ ...binding, partyRef: strangerParty })]);
      expect(
        yield* refusalOf(otherParty, change({ decision: 'WITHDRAWN', expectedRevision: 1, scopeRef: 'scope:email' })),
      ).toBe('privacy_own_consent_denied');
      expect([...foreign.recorded, ...changed.recorded, ...otherParty.recorded]).toStrictEqual([]);
    }),
  );
});
