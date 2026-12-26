import { organizationProcessingReadPrincipal } from '../support/organization-processing-read-principal.ts';
import { organizationGovernanceReadPrincipal } from '../support/organization-governance-read-principal.ts';
import { privacyDispatchPrincipal } from '../support/privacy-dispatch-principal.ts';
import { registeredGatewayRecoveryPrincipal } from '../support/registered-gateway-recovery.ts';
import { Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import {
  freezeRegisteredGatewayWorkload,
  isTrustedSystemPrincipalContext,
  isVerifiedGatewayPrincipalContext,
  preserveSystemPrincipalContextTrust,
  readVerifiedGatewayActor,
  readVerifiedGatewayCompositionRevision,
  readVerifiedGatewayRecovery,
  readVerifiedGatewayPrivacyDispatch,
  readVerifiedGatewayOrganizationGovernanceRead,
  readVerifiedGatewayOrganizationProcessingRead,
  readVerifiedGatewayWorkload,
  RegisteredGatewayWorkloadSchema,
  RegisteredGatewayPrivacyDispatchSchema,
  readVerifiedGatewayScopeAssertion,
  trustResolvedSystemPrincipalContext,
  trustVerifiedGatewayPrincipalContext,
  VerifiedGatewayPrincipalContextSchema,
} from '../../src/auth/system-principal-context-provenance.ts';

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const assertionValue = 'header.payload.signature-value';
const compositionRevision = 'b'.repeat(64);
const context = Schema.decodeSync(TrustedPrincipalContextSchema)({
  authBindingId: '40000000-0000-4000-8000-000000000001',
  authContextRef: 'better-auth-session:gateway-scope-provenance',
  authMethod: 'session',
  principalId: '10000000-0000-4000-8000-000000000001',
  tenantId: '20000000-0000-4000-8000-000000000001',
});

it('carries a sealed invitation handoff only for the current claim of a company-scoped worker (#2380)', () => {
  const base = readVerifiedGatewayWorkload(organizationProcessingReadPrincipal('c'.repeat(64), false));
  const invitationHandoff = {
    intentId: '70000000-0000-4000-8000-000000000001',
    issueActionInvocationId: '70000000-0000-4000-8000-000000000002',
    proofReference: 'fictional-proof-reference',
  };
  const workload = Schema.decodeUnknownSync(RegisteredGatewayWorkloadSchema)({ ...base, invitationHandoff });
  const { legalEntityId: _company, ...withoutCompany } = workload;
  const { claimId: _claim, ...withoutClaim } = workload;
  for (const refused of [
    withoutCompany,
    withoutClaim,
    { ...workload, sourceMode: 'admission' },
    { ...workload, invitationHandoff: { ...invitationHandoff, proofReference: '' } },
  ]) {
    expect(Schema.is(RegisteredGatewayWorkloadSchema)(refused)).toBe(false);
  }
  const trusted = trustVerifiedGatewayPrincipalContext(
    Schema.decodeSync(TrustedPrincipalContextSchema)({
      authContextRef: `job:organization-processing:run:${workload.runReference}`,
      authMethod: 'system',
      principalId: context.principalId,
      tenantId: context.tenantId,
    }),
    compositionRevision,
    undefined,
    undefined,
    workload,
  );
  const sealed = readVerifiedGatewayWorkload(trusted)?.invitationHandoff;
  expect(sealed).toEqual(invitationHandoff);
  expect(Object.isFrozen(sealed)).toBe(true);
  expect(readVerifiedGatewayWorkload({ ...trusted })).toBeUndefined();
});

it('seals every nested restriction of one workload, not only the first', () => {
  const base = readVerifiedGatewayWorkload(organizationProcessingReadPrincipal('c'.repeat(64)));
  const invitationHandoff = {
    intentId: '70000000-0000-4000-8000-000000000001',
    issueActionInvocationId: '70000000-0000-4000-8000-000000000002',
    proofReference: 'fictional-proof-reference',
  };
  const decoded = Schema.decodeUnknownSync(RegisteredGatewayWorkloadSchema)({ ...base, invitationHandoff });
  const mutable = { ...decoded, invitationHandoff };
  const sealed = freezeRegisteredGatewayWorkload(mutable);
  invitationHandoff.proofReference = 'changed-after-sealing';
  expect(sealed.invitationHandoff?.proofReference).toBe('fictional-proof-reference');
  expect(Object.isFrozen(sealed.invitationHandoff)).toBe(true);
  expect(sealed.organizationProcessingRead).toBeDefined();
  expect(Object.isFrozen(sealed.organizationProcessingRead)).toBe(true);
});

it('carries the redeemed assertion only inside the module-private provenance store', () => {
  const trusted = trustVerifiedGatewayPrincipalContext(context, compositionRevision, {
    assertion: Redacted.make(assertionValue),
    audience: 'party-registry',
  });
  const preserved = preserveSystemPrincipalContextTrust(trusted, Object.freeze({ ...trusted, correlationId: 'c-1' }));

  for (const carrier of [trusted, preserved]) {
    expect(Schema.is(VerifiedGatewayPrincipalContextSchema)(carrier)).toBe(true);
    const scopeAssertion = readVerifiedGatewayScopeAssertion(carrier);
    expect(scopeAssertion?.audience).toBe('party-registry');
    expect(scopeAssertion === undefined ? undefined : Redacted.value(scopeAssertion.assertion)).toBe(assertionValue);
    expect(readVerifiedGatewayCompositionRevision(carrier)).toBe(compositionRevision);
    expect(Object.keys(carrier).some((key) => key.includes('assertion'))).toBe(false);
    const serialized = encodeJson(carrier);
    expect(serialized).not.toContain(assertionValue);
    expect(serialized).not.toContain('party-registry');
  }
  expect(Object.keys(preserved).toSorted()).toEqual([...Object.keys(context), 'correlationId'].toSorted());
});

it('a gateway context verified without an assertion carries no scope assertion', () => {
  const trusted = trustVerifiedGatewayPrincipalContext(context, compositionRevision);
  expect(readVerifiedGatewayCompositionRevision(trusted)).toBe(compositionRevision);
  expect(readVerifiedGatewayScopeAssertion(trusted)).toBeUndefined();
  expect(readVerifiedGatewayScopeAssertion({ ...trusted })).toBeUndefined();
});

it('trusts only the exact carrier: copies and forged provenance properties carry nothing', () => {
  const trusted = trustVerifiedGatewayPrincipalContext(context, compositionRevision, {
    assertion: Redacted.make(assertionValue),
    audience: 'party-registry',
  });
  const forgedAccess = () => ({
    compositionRevision,
    scopeAssertion: { assertion: Redacted.make('forged'), audience: 'party-registry' },
  });
  // SAFETY: widening `Object.create`'s `any` to `unknown`; every reader below accepts any value.
  const inheritingCarrier = Object.create(trusted) as unknown;
  const forgeries: readonly unknown[] = [
    { ...trusted },
    structuredClone({ ...trusted }),
    Object.defineProperty({ ...context }, '__ontosCorePrincipalContextProvenanceAccess', { value: forgedAccess }),
    // An object that inherits every field from the carrier is still a different object.
    inheritingCarrier,
  ];
  for (const forgery of forgeries) {
    expect(isVerifiedGatewayPrincipalContext(forgery)).toBe(false);
    expect(Schema.is(VerifiedGatewayPrincipalContextSchema)(forgery)).toBe(false);
    expect(readVerifiedGatewayScopeAssertion(forgery)).toBeUndefined();
    expect(readVerifiedGatewayCompositionRevision(forgery)).toBeUndefined();
  }
  const system = trustResolvedSystemPrincipalContext(
    Schema.decodeSync(TrustedPrincipalContextSchema)({
      authContextRef: 'job:gateway-scope-provenance:run:run-1',
      authMethod: 'system',
      principalId: '10000000-0000-4000-8000-000000000002',
      tenantId: '20000000-0000-4000-8000-000000000001',
    }),
  );
  expect(isTrustedSystemPrincipalContext(system)).toBe(true);
  expect(isTrustedSystemPrincipalContext({ ...system })).toBe(false);
  expect(isVerifiedGatewayPrincipalContext(system)).toBe(false);
});

it('carries the calling module of a delegated assertion beside the subject, only inside provenance', () => {
  const actor = {
    appId: 'commerce-order',
    buildMarker: 'commerce-order-build',
    principalId: '30000000-0000-4000-8000-000000000009',
  };
  const trusted = trustVerifiedGatewayPrincipalContext(context, compositionRevision, undefined, actor);
  const preserved = preserveSystemPrincipalContextTrust(trusted, Object.freeze({ ...trusted, correlationId: 'c-2' }));

  expect(readVerifiedGatewayActor(trusted)).toEqual(actor);
  expect(readVerifiedGatewayActor(preserved)).toEqual(actor);
  expect(readVerifiedGatewayActor({ ...trusted })).toBeUndefined();
  expect(readVerifiedGatewayActor(context)).toBeUndefined();
  expect(Object.keys(preserved).some((key) => key.includes('actor'))).toBe(false);
  expect(encodeJson(preserved)).not.toContain('commerce-order');
});

it('keeps historical receipt recovery authority only on the exact revived worker context', () => {
  const recovered = registeredGatewayRecoveryPrincipal({
    declarationKey: 'core.shell.receipt.read',
    entrypointKey: 'core.shell.receipt',
    principalId: context.principalId,
    requestHash: 'c'.repeat(64),
    tenantId: context.tenantId,
    workloadKey: 'core.shell.receipt-recovery',
  });
  expect(readVerifiedGatewayRecovery(recovered)?.requestHash).toBe('c'.repeat(64));
  expect(isTrustedSystemPrincipalContext(recovered)).toBe(true);
  expect(readVerifiedGatewayRecovery({ ...recovered })).toBeUndefined();
  expect(isTrustedSystemPrincipalContext({ ...recovered })).toBe(false);
});

it('preserves finite Privacy dispatch metadata only with its exact original human and governance scope', () => {
  const governance = '30000000-0000-4000-8000-000000000001';
  const human = Schema.decodeSync(TrustedPrincipalContextSchema)({ ...context, legalEntityId: governance });
  const admitted = privacyDispatchPrincipal(human, 'SymmyRetention', 'c'.repeat(64));
  const scope = preserveSystemPrincipalContextTrust(admitted, { ...admitted, correlationId: 'privacy-dispatch' });
  const metadata = readVerifiedGatewayPrivacyDispatch(scope);
  expect(metadata?.operation).toBe('SymmyRetention');
  expect(metadata?.governanceLegalEntityId).toBe(governance);
  expect(Object.isFrozen(metadata)).toBe(true);
  expect(readVerifiedGatewayPrivacyDispatch({ ...scope })).toBeUndefined();
  expect(() =>
    preserveSystemPrincipalContextTrust(admitted, { ...admitted, principalId: '10000000-0000-4000-8000-000000000002' }),
  ).toThrow();
  expect(() => privacyDispatchPrincipal(context, 'SymmyRetention', 'c'.repeat(64))).toThrow();
  expect(Schema.is(RegisteredGatewayPrivacyDispatchSchema)({ ...metadata, sourceMode: 'dispatch' })).toBe(false);
  const { claimId: _claimId, ...withoutClaim } = metadata ?? {};
  expect(Schema.is(RegisteredGatewayPrivacyDispatchSchema)(withoutClaim)).toBe(false);
});

it('seals a finite Communications dispatch only with its own consumer worker', () => {
  const governance = '30000000-0000-4000-8000-000000000001';
  const human = Schema.decodeSync(TrustedPrincipalContextSchema)({ ...context, legalEntityId: governance });
  const dispatch: typeof RegisteredGatewayPrivacyDispatchSchema.Encoded = {
    authority: {
      consumerModuleKey: 'communications.core',
      originActionKey: 'privacy.core.dispatch-privacy-measure',
      originCapabilityKey: 'privacy.core.privacy-measure.dispatch',
      producerModuleKey: 'privacy.core',
      subjectResourceType: 'privacy.core.privacy-measure',
      targetAccess: 'tenant-scope',
      topic: 'privacy.measure.dispatched',
      workerKey: 'communications.core.receive-privacy-measure',
    },
    claimId: 'privacy-dispatch-native-claim',
    deliveryId: '00000000-0000-4000-8000-000000000011',
    dispatchInvocationId: '00000000-0000-4000-8000-000000000012',
    domainEventId: '00000000-0000-4000-8000-000000000013',
    governanceLegalEntityId: governance,
    handoffHash: 'b'.repeat(64),
    measureId: 'privacy.core.measure-fixture',
    messageId: '00000000-0000-4000-8000-000000000014',
    operation: 'CommunicationsReceipt',
    principalId: human.principalId,
    requestHash: 'c'.repeat(64),
    sourceMode: 'worker',
    target: {
      access: 'read',
      appId: 'communications',
      declarationKey: 'communications.core.privacy-owner-execution-outcome.read',
      entrypointKey: 'communications.core.api.privacy-owner-execution-outcome',
      legalEntityScope: 'optional',
      moduleId: 'communications.core',
      schemaVersion: '1',
    },
    taskId: 'privacy.core.task-fixture',
    tenantId: human.tenantId,
    workerKey: 'communications.core.receive-privacy-measure',
    workerModuleKey: 'communications.core',
  };
  const seal = (metadata: typeof RegisteredGatewayPrivacyDispatchSchema.Encoded) =>
    trustVerifiedGatewayPrincipalContext(
      human,
      compositionRevision,
      undefined,
      { appId: 'privacy', buildMarker: 'privacy-fixture-build', principalId: '00000000-0000-4000-8000-000000000010' },
      undefined,
      undefined,
      Schema.decodeSync(RegisteredGatewayPrivacyDispatchSchema)(metadata),
    );
  const sealed = readVerifiedGatewayPrivacyDispatch(seal(dispatch));
  expect(sealed?.operation).toBe('CommunicationsReceipt');
  expect(sealed?.authority.consumerModuleKey).toBe('communications.core');
  expect(sealed?.authority.targetAccess).toBe('tenant-scope');
  // the sealed worker must be the very consumer worker the authority names: Symmy's worker cannot stand in for it
  expect(() =>
    seal({
      ...dispatch,
      workerKey: 'integration.symmy.symmy-job-privacy-dispatch',
      workerModuleKey: 'integration.symmy',
    }),
  ).toThrow();
  expect(() => seal({ ...dispatch, workerModuleKey: 'integration.symmy' })).toThrow();
  expect(() => seal({ ...dispatch, workerKey: 'communications.core.prepare-message-handoff' })).toThrow();
});

it('seals a Communications continuation only as its own outcome report from its own continuation worker', () => {
  const governance = '30000000-0000-4000-8000-000000000001';
  const human = Schema.decodeSync(TrustedPrincipalContextSchema)({ ...context, legalEntityId: governance });
  const continuationWorker = 'communications.core.report-privacy-owner-outcome';
  const authority = {
    consumerModuleKey: 'communications.core',
    continuation: {
      actionKey: 'communications.core.record-owner-execution-evidence',
      topic: 'communications.core.owner-execution-evidence-recorded.v1',
      workerKey: continuationWorker,
    },
    originActionKey: 'privacy.core.dispatch-privacy-measure',
    originCapabilityKey: 'privacy.core.privacy-measure.dispatch',
    producerModuleKey: 'privacy.core',
    subjectResourceType: 'privacy.core.privacy-measure',
    targetAccess: 'delegated-actor',
    topic: 'privacy.measure.dispatched',
    workerKey: 'communications.core.receive-privacy-measure',
  } as const;
  const dispatch: typeof RegisteredGatewayPrivacyDispatchSchema.Encoded = {
    authority,
    claimId: 'privacy-continuation-native-claim',
    continuationDeliveryId: '00000000-0000-4000-8000-000000000015',
    deliveryId: '00000000-0000-4000-8000-000000000011',
    dispatchInvocationId: '00000000-0000-4000-8000-000000000012',
    domainEventId: '00000000-0000-4000-8000-000000000013',
    governanceLegalEntityId: governance,
    handoffHash: 'b'.repeat(64),
    measureId: 'privacy.core.measure-fixture',
    messageId: '00000000-0000-4000-8000-000000000014',
    operation: 'PrivacyOutcome',
    principalId: human.principalId,
    requestHash: 'c'.repeat(64),
    sourceMode: 'continuation',
    target: {
      access: 'write',
      appId: 'privacy',
      declarationKey: 'privacy.core.owner-execution-outcome.record',
      entrypointKey: 'privacy.core.record-owner-execution-outcome',
      legalEntityScope: 'required',
      moduleId: 'privacy.core',
      schemaVersion: '1',
    },
    taskId: 'privacy.core.task-fixture',
    tenantId: human.tenantId,
    workerKey: continuationWorker,
    workerModuleKey: 'communications.core',
  };
  const seal = (metadata: typeof RegisteredGatewayPrivacyDispatchSchema.Encoded) =>
    trustVerifiedGatewayPrincipalContext(
      human,
      compositionRevision,
      undefined,
      {
        appId: 'communications',
        buildMarker: 'communications-fixture',
        principalId: '00000000-0000-4000-8000-000000000010',
      },
      undefined,
      undefined,
      Schema.decodeSync(RegisteredGatewayPrivacyDispatchSchema)(metadata),
    );
  const sealed = readVerifiedGatewayPrivacyDispatch(seal(dispatch));
  expect(sealed?.sourceMode).toBe('continuation');
  expect(sealed?.continuationDeliveryId).toBe('00000000-0000-4000-8000-000000000015');
  expect(Object.isFrozen(sealed?.authority.continuation)).toBe(true);
  // the continuation worker must be the one its derived authority approves, never the take-over worker or Symmy's
  expect(() => seal({ ...dispatch, workerKey: 'communications.core.receive-privacy-measure' })).toThrow();
  expect(() =>
    seal({
      ...dispatch,
      workerKey: 'integration.symmy.symmy-job-privacy-dispatch',
      workerModuleKey: 'integration.symmy',
    }),
  ).toThrow();
  const { continuation: _continuation, ...withoutContinuation } = authority;
  expect(() => seal({ ...dispatch, authority: withoutContinuation })).toThrow();
  // a continuation reports exactly one outcome, under its claim and its own delivery
  const { continuationDeliveryId: _delivery, ...withoutDelivery } = dispatch;
  const { claimId: _claim, ...withoutClaim } = dispatch;
  // a worker-mode carrier of the continuation worker is not a continuation: its worker is not the take-over worker
  expect(() => seal({ ...withoutDelivery, sourceMode: 'worker' })).toThrow();
  expect(Schema.is(RegisteredGatewayPrivacyDispatchSchema)({ ...withoutDelivery, sourceMode: 'worker' })).toBe(true);
  for (const invalid of [
    withoutDelivery,
    withoutClaim,
    { ...dispatch, operation: 'CommunicationsReceipt' },
    { ...dispatch, operation: 'PrivacyEligibility' },
  ]) {
    expect(Schema.is(RegisteredGatewayPrivacyDispatchSchema)(invalid)).toBe(false);
  }
  // only a continuation names a continuation delivery
  expect(
    Schema.is(RegisteredGatewayPrivacyDispatchSchema)({
      ...dispatch,
      sourceMode: 'worker',
      workerKey: 'communications.core.receive-privacy-measure',
    }),
  ).toBe(false);
});

it('keeps Organization governance read provenance on the exact original human company scope only', () => {
  const human = Schema.decodeSync(TrustedPrincipalContextSchema)({
    ...context,
    authenticationNamespaceId: 'core-identity',
    legalEntityId: '30000000-0000-4000-8000-000000000001',
  });
  const principal = organizationGovernanceReadPrincipal(human, 'd'.repeat(64));
  const admitted = preserveSystemPrincipalContextTrust(principal, { ...principal, correlationId: 'organization-gov' });
  expect(readVerifiedGatewayOrganizationGovernanceRead(admitted)?.requestHash).toBe('d'.repeat(64));
  expect(Object.isFrozen(readVerifiedGatewayOrganizationGovernanceRead(admitted))).toBe(true);
  expect(readVerifiedGatewayOrganizationGovernanceRead({ ...admitted })).toBeUndefined();
  expect(() =>
    preserveSystemPrincipalContextTrust(principal, {
      ...principal,
      legalEntityId: '30000000-0000-4000-8000-000000000002',
    }),
  ).toThrow();
  expect(() => organizationGovernanceReadPrincipal(context, 'd'.repeat(64))).toThrow();
  const { authenticationNamespaceId: _namespace, ...legacyHuman } = human;
  expect(() => organizationGovernanceReadPrincipal(legacyHuman, 'd'.repeat(64))).toThrow();
});

it('restricts the sealed Organization processing marker to its exact required-company Read without recovery', () => {
  const principal = organizationProcessingReadPrincipal('c'.repeat(64));
  const metadata = readVerifiedGatewayWorkload(principal);
  expect(readVerifiedGatewayOrganizationProcessingRead(principal)?.requestHash).toBe('c'.repeat(64));
  expect(Object.isFrozen(readVerifiedGatewayOrganizationProcessingRead(principal))).toBe(true);
  expect(readVerifiedGatewayOrganizationProcessingRead({ ...principal })).toBeUndefined();
  expect(Schema.is(RegisteredGatewayWorkloadSchema)({ ...metadata, schemaVersion: '2' })).toBe(true);
  for (const change of [{ legalEntityScope: 'optional' }]) {
    expect(Schema.is(RegisteredGatewayWorkloadSchema)({ ...metadata, ...change })).toBe(false);
  }
  const recovered = registeredGatewayRecoveryPrincipal({
    declarationKey: 'core.shell.read',
    entrypointKey: 'core.shell.read',
    principalId: context.principalId,
    requestHash: 'e'.repeat(64),
    tenantId: context.tenantId,
    workloadKey: 'core.shell.recovery',
  });
  expect(
    Schema.is(RegisteredGatewayWorkloadSchema)({ ...metadata, recovery: readVerifiedGatewayRecovery(recovered) }),
  ).toBe(false);
});
