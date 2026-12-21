import { NodeCrypto } from '@effect/platform-node';
import { getActionServicePreflight } from '../../../../packages/core-runtime/src/actions/definition.ts';
import {
  ConsentSelfServiceAuthorityUnavailableLive,
  consentSelfServiceAuthorityUnavailable,
} from '../../src/actions/consent-self-service-authority.ts';
import {
  CommerceConsentAuthorityLookup,
  preparedCommerceConsentExecution,
} from '../../src/actions/commerce-consent-authority.ts';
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
import { consentSelfServiceAction, handleConsentSelfService } from '../../src/actions/consent-self-service.action.ts';
import type { ConsentSelfServiceServices } from '../../src/actions/consent-self-service-authority.ts';
import { prepareOwnAuthority } from '../../src/actions/own-consent-preparation.ts';
import type { ConsentBinding } from '../../src/integrations/commerce-customer-context/commerce-customer-context-consent-binding.ts';
import {
  OwnConsentAuthority,
  ownConsentDenied,
} from '../../src/integrations/commerce-customer-context/own-consent-authority.service.ts';
import type { SubjectConsentHistory } from '../../src/persistence/privacy-operation-repository.ts';
import { listOwnConsents, prepareOwnConsentChange } from '../../src/services/own-consent.service.ts';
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

const purpose = (
  id: string,
  version: string,
  meaning: string,
  dimensions: readonly string[],
  effectiveTo: string | null = null,
) =>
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
        effectiveTo,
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
const endedPurposeId = '00000000-0000-4000-8000-000000000216';
const endedVersionId = '00000000-0000-4000-8000-000000000217';
/** A marketing Purpose whose only version ended before now. */
const ended = purpose(
  endedPurposeId,
  endedVersionId,
  'Ukončená sdělení',
  ['COMMUNICATION_CHANNEL'],
  '2026-12-05T10:00:00.000Z',
);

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
    flowEvidenceTrust: 'TRUSTED_OPERATION_CONTEXT',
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
const conflicting = (
  scope: ConsentScope,
  reason: 'SAME_EFFECTIVE_TIME' | 'SUBJECT_BINDING_CONFLICT',
  decisions = [
    decided(scope, 'GRANTED', `decision:${scope.scopeRef}-granted`),
    decided(scope, 'WITHDRAWN', `decision:${scope.scopeRef}-withdrawn`),
  ],
): SubjectConsentHistory => ({
  decisions,
  privacySubjectId: customer.subjectRef.resourceId,
  resolution: { decisions, outcome: 'CONFLICT', reason },
  scopeRef: scope.scopeRef,
});

/** The opaque id Privacy publishes for a scope reference of this customer. */
const idOf = (scopeRef: string) =>
  `consent-${createHash('sha256')
    .update(['privacy.own-consent-id.v1', tenantId, legalEntityId, scopeRef].join('\u0000'))
    .digest('hex')
    .slice(0, 40)}`;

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
  readonly locks: string[];
  readonly observations: { count: number };
  readonly provisions: PrivacyNoticeProvision[];
  readonly recorded: ConsentDecision[];
}

const worldOf = (histories: readonly SubjectConsentHistory[], bindings: ConsentBinding[] = []): World => ({
  bindings,
  histories,
  locks: [],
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

const listPartySubjects = (_tenant: string, _legalEntity: string, partyId: string) =>
  Effect.succeed(
    [customer, stranger].filter(
      ({ subject }) => subject.kind === 'DATA_SUBJECT' && subject.partyRef.resourceId === partyId,
    ),
  );

const ownServices = (world: World): OwnConsentServices => ({
  authority: ownAuthority(world),
  operations: {
    listConsentHistories: (_tenant, _legalEntity, subjectIds) => {
      const wanted = new Set(subjectIds);
      return Effect.succeed(world.histories.filter(({ privacySubjectId }) => wanted.has(privacySubjectId)));
    },
    listNoticeVersions: () => Effect.succeed(notices),
    listPartySubjects,
  },
  purposes: { list: () => Effect.succeed([marketing, profiling, ended]) },
});

const contextFor = (world: World, payload: ReturnType<typeof change>, scope: OperationalScope = storefrontScope) =>
  Effect.gen(function* makeContext() {
    const own = ownServices(world);
    const authority = consentSelfServiceAuthorityUnavailable;
    const identity = { actionInvocationId, compositionRevision: 'test-composition', scope };
    const prepared = yield* prepareOwnAuthority(payload, identity, (observed, at) =>
      prepareOwnConsentChange(scope, payload, observed, { actionInvocationId, now: at }, own),
    ).pipe(Effect.provideService(OwnConsentAuthority, ownAuthority(world)));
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
            Option.fromNullishOr([marketing, profiling, ended].find(({ purposeRef }) => purposeRef.resourceId === id)),
          ),
        recordConsentDecision: (_tenant, _legalEntity, _invocation, decision) => {
          world.recorded.push(decision);
          return Effect.succeed(decision);
        },
      },
      own: {
        ...own,
        prepared,
        // The revision the scope holds at the append: what was retained, and what was recorded since.
        provisions: {
          readEvidence: () => [],
          record: (_tenant, _legalEntity, _invocation, provision) => {
            world.provisions.push(provision);
            return Effect.succeed(provision);
          },
        },
        revisions: {
          lockConsentScopeRevision: (_tenant, _legalEntity, scopeRef) => {
            world.locks.push(scopeRef);
            return Effect.succeed(
              (world.histories.find((history) => history.scopeRef === scopeRef)?.decisions.length ?? 0) +
                world.recorded.filter((recorded) => recorded.scope.scopeRef === scopeRef).length,
            );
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
  readonly consentId: string;
  readonly decision: 'GRANTED' | 'WITHDRAWN';
  readonly expectedRevision: number;
  readonly noticeId?: string;
}) =>
  Schema.decodeUnknownSync(OwnConsentChangeSchema)({
    ...input,
    kind: 'OWN_RETAIL_PROFILE',
    retailProfileId: profileId,
  });

const run = (world: World, payload: ReturnType<typeof change>, scope?: OperationalScope) =>
  Effect.gen(function* runChange() {
    yield* TestClock.setTime(Date.parse(now));
    const decoded = Schema.decodeUnknownSync(consentSelfServiceAction.descriptor.payloadSchema, {
      onExcessProperty: 'error',
    })(payload);
    const context = yield* contextFor(world, payload, scope);
    return yield* handleConsentSelfService(decoded, context);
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
      binding,
      ownServices(world),
      now,
    );
  });

describe('Own marketing Consent of a signed-in storefront customer', () => {
  it.effect(
    'routes only the signed-in own payload past the operation preflight; the registered Action checks binding before SQL',
    () =>
      Effect.scoped(
        Effect.gen(function* registered() {
          const payload = change({ consentId: idOf('scope:email'), decision: 'WITHDRAWN', expectedRevision: 1 });
          const execution = yield* preparedCommerceConsentExecution.pipe(
            Effect.provideService(CommerceConsentAuthorityLookup, {
              resolve: () => Effect.die('not an operation'),
              resolveNotice: () => Effect.die('not a notice'),
            }),
          );
          const input = {
            actionInvocationId,
            actionKey: consentSelfServiceAction.descriptor.actionKey,
            correlationId: storefrontScope.correlationId,
            payload,
            principal: storefrontScope,
            scope: storefrontScope,
          };
          expect(yield* execution.preflight.prepare(input)).toStrictEqual({ outcome: 'not_applicable' });
          expect(
            yield* execution.preflight.prepare({
              ...input,
              principal: { ...storefrontScope, legalEntityId: profileId },
            }),
          ).toStrictEqual({ outcome: 'denied' });
          const prepare = getActionServicePreflight(consentSelfServiceAction);
          if (prepare === undefined) {
            throw new Error('missing preparation');
          }
          const error = yield* prepare(payload, {
            actionInvocationId,
            compositionRevision: 'test-composition',
            evaluatePolicy: () => Effect.die('unexpected policy'),
            scope: storefrontScope,
            transaction: () => Effect.die('denied binding must not read SQL'),
          }).pipe(
            Effect.provideService(OwnConsentAuthority, {
              ...ownAuthority(worldOf([])),
              observeBinding: (scope, id) => {
                expect(scope).toBe(storefrontScope);
                expect(id).toBe(profileId);
                return Effect.fail(ownConsentDenied());
              },
            }),
            Effect.provide(ConsentSelfServiceAuthorityUnavailableLive),
            Effect.provide(NodeCrypto.layer),
            Effect.flip,
          );
          expect(error).toMatchObject({ code: 'privacy_own_consent_denied' });
          expect(() =>
            Schema.decodeUnknownSync(consentSelfServiceAction.descriptor.payloadSchema, { onExcessProperty: 'error' })({
              ...payload,
              noticeEvidenceRefs: ['untrusted'],
              scope: strangerScope,
            }),
          ).toThrow();
        }),
      ),
  );
  it.effect(
    'does not transfer prepared authority across session, tenant, company, storefront, invocation or revision',
    () =>
      Effect.gen(function* transfer() {
        yield* TestClock.setTime(Date.parse(now));
        const payload = change({ consentId: idOf('scope:email'), decision: 'WITHDRAWN', expectedRevision: 1 });
        const world = worldOf([grantedEmail]);
        const context = yield* contextFor(world, payload);
        for (const scope of [
          { ...storefrontScope, authContextRef: 'another-session' },
          { ...storefrontScope, tenantId: profileId },
          { ...storefrontScope, legalEntityId: profileId },
          { ...storefrontScope, trustedStorefrontId: profileId },
          { ...storefrontScope, principalId: profileId },
        ]) {
          expect(yield* Effect.flip(handleConsentSelfService(payload, { ...context, scope }))).toMatchObject({
            code: 'privacy_own_consent_denied',
          });
        }
        expect(
          yield* Effect.flip(handleConsentSelfService(payload, { ...context, actionInvocationId: profileId })),
        ).toMatchObject({ code: 'privacy_own_consent_denied' });
        expect(
          yield* Effect.flip(handleConsentSelfService({ ...payload, expectedRevision: 2 }, context)),
        ).toMatchObject({ code: 'privacy_own_consent_denied' });
        yield* TestClock.adjust('30 seconds');
        expect(yield* Effect.flip(handleConsentSelfService(payload, context))).toMatchObject({
          code: 'privacy_own_consent_unavailable',
        });
        expect(world.recorded).toStrictEqual([]);
      }),
  );
  it.effect('lists own marketing scopes, offered channels not decided yet and other own Consent to withdraw', () =>
    Effect.gen(function* listsOwn() {
      const { consents } = yield* listed(worldOf([grantedEmail, grantedProfiling, grantedStranger]), 'cs-CZ');
      expect(consents.map(({ channel, revision, state }) => [channel, state, revision])).toStrictEqual([
        ['EMAIL', 'GIVEN', 1],
        ['SMS', 'NOT_GIVEN', 0],
        [undefined, 'GIVEN', 1],
      ]);
      const [email, sms, other] = consents;
      expect(email).toStrictEqual({
        channel: 'EMAIL',
        consentId: idOf('scope:email'),
        decisionId: 'decision:email-granted',
        effectiveAt: earlier,
        purposeMeaning: 'Obchodní sdělení',
        revision: 1,
        state: 'GIVEN',
      });
      // Any other own Consent is only to withdraw: no channel and no Notice.
      expect(other).toStrictEqual({
        consentId: idOf('scope:profiling'),
        decisionId: 'decision:profiling-granted',
        effectiveAt: earlier,
        purposeMeaning: 'Profilování',
        revision: 1,
        state: 'GIVEN',
      });
      // The offered channel shows the Notice to give on; its id names no Subject, Party or scope reference.
      expect(sms?.notice?.noticeId).toBe(smsNoticeId);
      expect(sms?.consentId).toMatch(/^consent-[0-9a-f]{40}$/u);
      const text = JSON.stringify(consents);
      for (const hidden of ['subject:', customerParty.resourceId, 'scope:', 'marketing-', 'notice-evidence']) {
        expect(text).not.toContain(hidden);
      }
    }),
  );

  it.effect('shows a refused Consent exactly as one never decided', () =>
    Effect.gen(function* hidesRefusal() {
      const refusedEmail = historyOf([decided(emailScope, 'REFUSED', 'decision:email-refused')]);
      const refusedProfiling = historyOf([decided(profilingScope, 'REFUSED', 'decision:profiling-refused')]);
      const { consents } = yield* listed(worldOf([refusedEmail, refusedProfiling]), 'cs-CZ');
      expect(consents.find(({ channel }) => channel === 'EMAIL')).toStrictEqual({
        channel: 'EMAIL',
        consentId: idOf('scope:email'),
        notice: {
          language: 'cs-CZ',
          noticeId: emailNoticeId,
          wording: 'Souhlas se zasíláním obchodních sdělení (EMAIL).',
        },
        purposeMeaning: 'Obchodní sdělení',
        revision: 1,
        state: 'NOT_GIVEN',
      });
      // A refused Consent that is not marketing cannot be given here, so it is not listed.
      expect(consents.some(({ consentId }) => consentId === idOf('scope:profiling'))).toBe(false);
    }),
  );

  it.effect('lists an unresolved scope it can withdraw, and none it cannot', () =>
    Effect.gen(function* listsConflict() {
      const endedScope = scopeOf(
        'scope:ended-email',
        customer,
        [{ kind: 'COMMUNICATION_CHANNEL', value: 'EMAIL' }],
        ended,
      );
      const world = worldOf([
        conflicting(emailScope, 'SAME_EFFECTIVE_TIME'),
        conflicting(profilingScope, 'SUBJECT_BINDING_CONFLICT'),
        conflicting(endedScope, 'SAME_EFFECTIVE_TIME'),
      ]);
      const { consents } = yield* listed(world);
      expect(consents.filter(({ state }) => state === 'UNRESOLVED')).toStrictEqual([
        {
          channel: 'EMAIL',
          consentId: idOf('scope:email'),
          purposeMeaning: 'Obchodní sdělení',
          revision: 2,
          state: 'UNRESOLVED',
        },
      ]);
      const withdrawn = yield* run(
        world,
        change({ consentId: idOf('scope:email'), decision: 'WITHDRAWN', expectedRevision: 2 }),
      );
      expect(withdrawn.decision).toMatchObject({ decision: 'WITHDRAWN', scope: emailScope });
      // Subjects that disagree, or an ended Purpose Version over an ambiguous history: one neutral answer, never 503.
      for (const scopeRef of ['scope:profiling', 'scope:ended-email']) {
        expect(
          yield* refusalOf(world, change({ consentId: idOf(scopeRef), decision: 'WITHDRAWN', expectedRevision: 2 })),
        ).toBe('privacy_own_consent_not_found');
      }
      expect(world.recorded).toStrictEqual([withdrawn.decision]);
    }),
  );

  it.effect('withdraws a grant after its Purpose Version ended', () =>
    Effect.gen(function* withdrawsEnded() {
      const endedScope = scopeOf(
        'scope:ended-email',
        customer,
        [{ kind: 'COMMUNICATION_CHANNEL', value: 'EMAIL' }],
        ended,
      );
      const world = worldOf([historyOf([decided(endedScope, 'GRANTED', 'decision:ended-granted')])]);
      const { consents } = yield* listed(world);
      expect(consents.find(({ consentId }) => consentId === idOf('scope:ended-email'))).toMatchObject({
        state: 'GIVEN',
      });
      const withdrawn = yield* run(
        world,
        change({ consentId: idOf('scope:ended-email'), decision: 'WITHDRAWN', expectedRevision: 1 }),
      );
      expect(withdrawn.decision).toMatchObject({ decision: 'WITHDRAWN', scope: endedScope });
    }),
  );

  it.effect('gives an offered channel on the Notice shown, recording the Notice Provision as its evidence', () =>
    Effect.gen(function* gives() {
      const world = worldOf([grantedEmail]);
      const { consents } = yield* listed(world, 'cs-CZ');
      const sms = consents.find(({ channel }) => channel === 'SMS');
      const result = yield* run(
        world,
        change({ consentId: sms?.consentId ?? '', decision: 'GRANTED', expectedRevision: 0, noticeId: smsNoticeId }),
      );
      expect(result.decision).toMatchObject({ decision: 'GRANTED', effectiveAt: now });
      expect(result.decision.scope.materialDimensions).toStrictEqual([{ kind: 'COMMUNICATION_CHANNEL', value: 'SMS' }]);
      expect(result.decision.scope.privacySubjectRef).toStrictEqual(customer.subjectRef);
      expect(world.provisions).toHaveLength(1);
      expect(world.provisions[0]).toMatchObject({
        noticeVersionRef: smsNoticeId,
        outcome: 'PROVEN_PROVISION',
        privacySubjectRef: customer.subjectRef.resourceId,
        processingScopeRef: result.decision.scope.scopeRef,
      });
      expect(idOf(result.decision.scope.scopeRef)).toBe(sms?.consentId);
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
        consentId: email?.consentId ?? '',
        decision: 'GRANTED',
        expectedRevision: 0,
        noticeId: emailNoticeId,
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
      const consentId = consents.find(({ channel }) => channel === 'EMAIL')?.consentId ?? '';
      expect(yield* refusalOf(world, change({ consentId, decision: 'GRANTED', expectedRevision: 0 }))).toBe(
        'privacy_own_consent_notice_invalid',
      );
      expect(
        yield* refusalOf(world, change({ consentId, decision: 'GRANTED', expectedRevision: 0, noticeId: smsNoticeId })),
      ).toBe('privacy_own_consent_notice_invalid');
      expect(
        yield* refusalOf(
          world,
          change({
            consentId,
            decision: 'GRANTED',
            expectedRevision: 0,
            noticeId: '00000000-0000-4000-8000-000000000299',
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
      const result = yield* run(
        world,
        change({ consentId: idOf('scope:email'), decision: 'WITHDRAWN', expectedRevision: 1 }),
      );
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
        change({ consentId: idOf('scope:profiling'), decision: 'WITHDRAWN', expectedRevision: 1 }),
      );
      expect(withdrawn.decision.decision).toBe('WITHDRAWN');
      const again = worldOf([historyOf([decided(profilingScope, 'WITHDRAWN', 'decision:profiling-withdrawn')])]);
      expect(
        yield* refusalOf(
          again,
          change({
            consentId: idOf('scope:profiling'),
            decision: 'GRANTED',
            expectedRevision: 1,
            noticeId: emailNoticeId,
          }),
        ),
      ).toBe('privacy_own_consent_not_found');
    }),
  );

  it.effect("refuses another person's or an unknown scope with one neutral answer", () =>
    Effect.gen(function* refusesForeign() {
      const world = worldOf([grantedEmail, grantedStranger]);
      for (const consentId of [idOf('scope:stranger-email'), 'scope:email', idOf('scope:unknown')]) {
        expect(yield* refusalOf(world, change({ consentId, decision: 'WITHDRAWN', expectedRevision: 1 }))).toBe(
          'privacy_own_consent_not_found',
        );
        expect(
          yield* refusalOf(
            world,
            change({ consentId, decision: 'GRANTED', expectedRevision: 1, noticeId: emailNoticeId }),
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
        yield* refusalOf(world, change({ consentId: idOf('scope:email'), decision: 'WITHDRAWN', expectedRevision: 0 })),
      ).toBe('privacy_own_consent_stale');
      expect(world.recorded).toStrictEqual([]);
    }),
  );

  it.effect('answers the second of two changes made on one revision as stale, and appends once', () =>
    Effect.gen(function* races() {
      const world = worldOf([]);
      const { consents } = yield* listed(world, 'cs-CZ');
      const give = change({
        consentId: consents.find(({ channel }) => channel === 'EMAIL')?.consentId ?? '',
        decision: 'GRANTED',
        expectedRevision: 0,
        noticeId: emailNoticeId,
      });
      const first = yield* run(world, give);
      // The second was prepared on the same retained history; at the append the held scope has moved on.
      expect(yield* refusalOf(world, give)).toBe('privacy_own_consent_stale');
      expect(world.recorded).toStrictEqual([first.decision]);
      expect(world.provisions).toHaveLength(1);
      expect(world.locks).toStrictEqual([first.decision.scope.scopeRef, first.decision.scope.scopeRef]);
    }),
  );

  it.effect('refuses to give a Consent that is already given, and appends nothing', () =>
    Effect.gen(function* refusesRegive() {
      const world = worldOf([grantedEmail]);
      expect(
        yield* refusalOf(
          world,
          change({ consentId: idOf('scope:email'), decision: 'GRANTED', expectedRevision: 1, noticeId: emailNoticeId }),
        ),
      ).toBe('privacy_own_consent_not_found');
      expect([...world.provisions, ...world.recorded]).toStrictEqual([]);
    }),
  );

  it.effect('serves no impersonation, support or other session, and no raw request from a storefront customer', () =>
    Effect.gen(function* refusesSessions() {
      const payload = change({ consentId: idOf('scope:email'), decision: 'WITHDRAWN', expectedRevision: 1 });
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
      const world = worldOf([grantedEmail, grantedStranger]);
      const error = yield* Effect.gen(function* rawChange() {
        yield* TestClock.setTime(Date.parse(now));
        return yield* handleConsentSelfService(raw, yield* contextFor(world, payload));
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
        return yield* run(
          foreign,
          Schema.decodeUnknownSync(OwnConsentChangeSchema)({
            consentId: idOf('scope:email'),
            decision: 'WITHDRAWN',
            expectedRevision: 1,
            kind: 'OWN_RETAIL_PROFILE',
            retailProfileId: '00000000-0000-4000-8000-000000000299',
          }),
        );
      }).pipe(Effect.flip);
      expect(Schema.is(OwnConsentRefused)(error) && error.code).toBe('privacy_own_consent_denied');
      const changed = worldOf([grantedEmail], [binding, { ...binding, bindingRevision: 5 }]);
      expect(
        yield* refusalOf(
          changed,
          change({ consentId: idOf('scope:email'), decision: 'WITHDRAWN', expectedRevision: 1 }),
        ),
      ).toBe('privacy_own_consent_denied');
      const otherParty = worldOf([grantedEmail], [binding, bindingOf({ ...binding, partyRef: strangerParty })]);
      expect(
        yield* refusalOf(
          otherParty,
          change({ consentId: idOf('scope:email'), decision: 'WITHDRAWN', expectedRevision: 1 }),
        ),
      ).toBe('privacy_own_consent_denied');
      expect([...foreign.recorded, ...changed.recorded, ...otherParty.recorded]).toStrictEqual([]);
    }),
  );
});
