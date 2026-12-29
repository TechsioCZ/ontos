import { CounterpartyInvitationAssessmentResponseSchema } from '@app/counterparty-invitation-contracts/counterparty-invitation-assessment';
import {
  CounterpartyInvitationReleaseRequestSchema,
  CounterpartyInvitationReleaseResponseSchema,
} from '@app/counterparty-invitation-contracts/counterparty-invitation-release';
import { ReadHandlerUnavailable } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { TrustedPrincipalContextSchema } from '@app/core-runtime/actions/principal-context';
import {
  preserveSystemPrincipalContextTrust,
  RegisteredGatewayWorkloadSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import type { RegisteredGatewayInvitationHandoff } from '@app/core-runtime/auth/system-principal-context-provenance';
import { NodeCrypto } from '@effect/platform-node';
import { Context, Effect, Exit, Layer, Match, Option, Redacted, Result, Schema, Tracer } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { getReadStages } from '../../../../packages/core-runtime/src/reads/definition.ts';
import {
  insideDatabaseTransaction,
  refuseInsideDatabaseTransaction,
} from '../../../../packages/core-runtime/src/db/transaction-io-guard.ts';
import { counterpartyInvitationAssessmentRead } from '../../src/api/counterparty-invitation-assessment.read.ts';
import { counterpartyInvitationReleaseRead } from '../../src/api/counterparty-invitation-release.read.ts';
import {
  counterpartyInvitationMessageFactsLive,
  InvitationContactTieTransportOverride,
  readContactTieUnder,
} from '../../src/integrations/invitation-message-facts.ts';

import {
  counterpartyInvitationAssessmentAnswer as assess,
  counterpartyInvitationReleaseAnswer as releaseInvitation,
  loadCounterpartyInvitation,
  loadCounterpartyInvitationRelease,
} from '../../src/services/counterparty-invitation-owner-answers.service.ts';
import type { CounterpartyInvitationReadServices } from '../../src/services/counterparty-invitation-owner-answers.service.ts';
import { CommerceAuthSha256, makeCommerceAuthSha256 } from '../../src/portal-auth/sha256.ts';
import {
  CounterpartyInvitationProofSealer,
  unavailableCounterpartyInvitationProofSealer,
} from '../../shared/domain/invitation-proof-sealer.ts';
import { CounterpartyAccessUnavailable } from '../../shared/domain/counterparty-access-unavailable.ts';
import { InvitationClaimProofReferenceSchema } from '../../shared/domain/invitation-contract.ts';
import { CounterpartyInvitationMessageFacts } from '../../shared/domain/invitation-release-owner-ports.ts';
import type { CounterpartyInvitationMessageFactsService } from '../../shared/domain/invitation-release-owner-ports.ts';

const owner = {
  legalEntityId: '30000000-0000-4000-8000-000000000001',
  tenantId: '20000000-0000-4000-8000-000000000001',
};
const request = Schema.decodeUnknownSync(CounterpartyInvitationReleaseRequestSchema)({
  binding: { attemptId: 'attempt-1', intentId: 'intent-1', templateContentDigest: 'digest-1' },
  contactProofReference: 'proof-one',
  counterpartyId: 'counterparty-one',
  invitationId: '60000000-0000-4000-8000-000000000001',
  issueActionInvocationId: '70000000-0000-4000-8000-000000000001',
  proofReference: 'proof-one',
});
/** The asking Read; the doubles above never use its authority. */
const operation: OperationalScope = {
  authMethod: 'system',
  correlationId: 'FICTIONAL-invitation-read',
  legalEntityId: owner.legalEntityId,
  principalId: '40000000-0000-4000-8000-000000000001',
  tenantId: owner.tenantId,
};
const ADDRESS = 'invitee@example.test';
const PROOF = 'FICTIONAL-proof-value';
const LINK = `https://portal.example.test/claim#${PROOF}`;

const releasable = {
  contactRule: 'COMPANY_TIE' as const,
  kind: 'RELEASABLE' as const,
  sealBinding: {
    counterpartyResourceId: 'counterparty-one',
    deliveryMethod: 'VERIFIED_CONTACT_POINT' as const,
    deliveryReference: 'contact-point-one',
    expiresAt: '2026-12-10T09:00:00.000Z',
    invitationId: request.invitationId,
    issueActionInvocationId: request.issueActionInvocationId,
    legalEntityId: owner.legalEntityId,
    proofReference: Schema.decodeSync(InvitationClaimProofReferenceSchema)('proof-one'),
    storefrontResourceId: null,
    tenantId: owner.tenantId,
  },
  sealed: 'v1.c2VhbA.bWF0ZXJpYWw',
};
const released = {
  contactRule: 'COMPANY_TIE' as const,
  deliveryMethod: 'VERIFIED_CONTACT_POINT' as const,
  deliveryReference: 'contact-point-one',
  kind: 'RELEASED' as const,
  proof: Redacted.make(PROOF),
};

interface Calls {
  decide: number;
  links: number;
  /** The proof and address each recorded recipient was computed from. */
  recipients: (readonly [string, string])[];
  release: number;
}

type Overrides = Partial<CounterpartyInvitationReadServices>;

/** LABELLED double of the three owner facts of a released invitation message. */
const facts = (calls: Calls, overrides: Partial<CounterpartyInvitationMessageFactsService> = {}) =>
  Option.some<CounterpartyInvitationMessageFactsService>({
    approvedCompanyName: () => Effect.succeed(Option.some('FICTIONAL Company')),
    claimLink: () =>
      Effect.sync(() => {
        calls.links += 1;
        return Redacted.make(LINK);
      }),
    claimLinkConfigured: () => Effect.succeed(true),
    contactTied: () => Effect.succeed(true),
    originalAddress: () => Effect.succeedSome(Redacted.make(ADDRESS)),
    ...overrides,
  });

/** A scripted owner of one Read. */
const services = (calls: Calls, overrides: Overrides = {}): CounterpartyInvitationReadServices => ({
  decide: () =>
    Effect.sync(() => {
      calls.decide += 1;
      return releasable;
    }),
  facts: facts(calls),
  operation,
  owner,
  recordRecipient: (_subject, proof, address) =>
    Effect.sync(() => {
      calls.recipients.push([Redacted.value(proof), Redacted.value(address)]);
      return 'RECORDED' as const;
    }),
  release: () =>
    Effect.sync(() => {
      calls.release += 1;
      return released;
    }),
  ...overrides,
});

const counterpartyInvitationAssessmentAnswer = (
  input: typeof request,
  ownerServices: CounterpartyInvitationReadServices,
) => loadCounterpartyInvitation(input, ownerServices).pipe(Effect.flatMap((loaded) => assess(input, loaded)));

const counterpartyInvitationReleaseAnswer = (
  input: typeof request,
  ownerServices: CounterpartyInvitationReadServices,
) =>
  loadCounterpartyInvitationRelease(input, ownerServices).pipe(
    Effect.flatMap((loaded) => releaseInvitation(input, loaded, (use) => use(ownerServices))),
  );

const noCalls = (): Calls => ({ decide: 0, links: 0, recipients: [], release: 0 });

const isUnavailable = (result: Result.Result<unknown, ReadHandlerUnavailable>) =>
  Result.isFailure(result) && Schema.is(ReadHandlerUnavailable)(result.failure);

it.effect('assesses without opening the proof or composing a link, and discloses only a mask', () =>
  Effect.gen(function* safeAssessment() {
    const calls = noCalls();
    const answer = yield* counterpartyInvitationAssessmentAnswer(request, services(calls));
    expect(answer).toMatchObject({
      endpointMask: 'i***@example.test',
      invitingCompanyName: { kind: 'APPROVED', name: 'FICTIONAL Company' },
      kind: 'CURRENT',
    });
    expect(JSON.stringify(answer)).not.toContain(ADDRESS);
    expect(calls).toEqual({ decide: 1, links: 0, recipients: [], release: 0 });

    const missing = yield* counterpartyInvitationAssessmentAnswer(
      request,
      services(noCalls(), { facts: facts(noCalls(), { approvedCompanyName: () => Effect.succeedNone }) }),
    );
    expect(missing).toMatchObject({ invitingCompanyName: { kind: 'MISSING' }, kind: 'CURRENT' });
  }),
);

it.effect('answers a contact that is not the occurrence proof as a mismatch without reading anything', () =>
  Effect.gen(function* crossedReferences() {
    const calls = noCalls();
    const crossed = { ...request, contactProofReference: request.proofReference };
    const other = yield* Schema.decodeUnknownEffect(CounterpartyInvitationReleaseRequestSchema)({
      ...(yield* Schema.encodeEffect(CounterpartyInvitationReleaseRequestSchema)(crossed)),
      contactProofReference: 'proof-two',
    });
    const mismatch = { kind: 'REFUSED', reason: 'BINDING_MISMATCH' };
    expect(yield* counterpartyInvitationAssessmentAnswer(other, services(calls))).toEqual(mismatch);
    expect(yield* counterpartyInvitationReleaseAnswer(other, services(calls))).toEqual(mismatch);
    expect(calls).toEqual(noCalls());
  }),
);

/** The asking Read as the Shell signed it; without a handoff, as a Shell that does not trace one yet signs it. */
const signedOperation = (
  invitationHandoff?: RegisteredGatewayInvitationHandoff,
  workloadKey = 'commerce.customer-context.communications-invitation-release',
): OperationalScope => {
  const run = '80000000-0000-4000-8000-000000000001';
  const workload = {
    admissionInvocationId: run,
    bindingIncarnation: '80000000-0000-4000-8000-000000000002',
    claimId: 'fictional-claim',
    declarationKey: 'commerce.customer-context.counterparty-invitation-release.read',
    entrypointKey: 'commerce.customer-context.api.counterparty-invitation-release',
    jobKey: 'communications.core.message-handoff',
    legalEntityId: owner.legalEntityId,
    legalEntityScope: 'required',
    originalOwnerBindingIncarnation: '80000000-0000-4000-8000-000000000003',
    originalPrincipalId: '80000000-0000-4000-8000-000000000004',
    originalWorkloadBindingIncarnation: '80000000-0000-4000-8000-000000000005',
    originalWorkloadKey: 'communications.core.handoff-relay',
    runReference: run,
    schemaVersion: '1',
    sourceAppId: 'communications',
    sourceBuildMarker: 'fixture-build',
    sourceMode: 'worker',
    workerKey: 'communications.core.prepare-message-handoff',
    workerModuleKey: 'communications.core',
    workloadKey,
  };
  const principal = trustVerifiedGatewayPrincipalContext(
    Schema.decodeSync(TrustedPrincipalContextSchema)({
      authContextRef: `job:communications.core.message-handoff:run:${run}`,
      authMethod: 'system',
      principalId: operation.principalId,
      tenantId: owner.tenantId,
    }),
    'a'.repeat(64),
    undefined,
    undefined,
    Schema.decodeUnknownSync(RegisteredGatewayWorkloadSchema)(
      invitationHandoff === undefined ? workload : { ...workload, invitationHandoff },
    ),
  );
  return preserveSystemPrincipalContextTrust(principal, {
    ...principal,
    correlationId: operation.correlationId,
    legalEntityId: owner.legalEntityId,
  });
};

const unexpectedTransaction = () => Effect.die('an untied contact must never reach the release transaction');

it.effect('both registered Reads ask Party Registry after commit and stop before release on a lost company tie', () =>
  Effect.gen(function* partyAfterCommit() {
    const calls = noCalls();
    const remote = facts(calls, {
      contactTied: () => refuseInsideDatabaseTransaction('module-transport', 'company tie').pipe(Effect.as(false)),
      originalAddress: () =>
        refuseInsideDatabaseTransaction('module-transport', 'original address').pipe(
          Effect.as(Option.some(Redacted.make(ADDRESS))),
        ),
    });
    const assessment = signedOperation(undefined, 'commerce.customer-context.communications-invitation-assessment');
    const release = signedOperation();
    const assessmentKey = counterpartyInvitationAssessmentRead.descriptor.readKey;
    const releaseKey = counterpartyInvitationReleaseRead.descriptor.readKey;
    const loadAssessment = yield* getReadStages(counterpartyInvitationAssessmentRead)(request, {
      readKey: assessmentKey,
      scope: assessment,
      transaction: unexpectedTransaction,
    });
    const loadRelease = yield* getReadStages(counterpartyInvitationReleaseRead)(request, {
      readKey: releaseKey,
      scope: release,
      transaction: unexpectedTransaction,
    });
    const finishAssessment = yield* loadAssessment(services(calls, { facts: remote, operation: assessment })).pipe(
      insideDatabaseTransaction(assessmentKey),
    );
    const finishRelease = yield* loadRelease(services(calls, { facts: remote, operation: release })).pipe(
      insideDatabaseTransaction(releaseKey),
    );
    const refused = { evidence: { resultCount: 0 }, result: { kind: 'REFUSED', reason: 'CONTACT_NOT_TIED' } };
    expect(yield* finishAssessment).toEqual(refused);
    expect(yield* finishRelease).toEqual(refused);
    expect(calls).toEqual({ decide: 2, links: 0, recipients: [], release: 0 });
  }).pipe(
    Effect.provideService(CommerceAuthSha256, makeCommerceAuthSha256(globalThis.crypto)),
    Effect.provideService(CounterpartyInvitationProofSealer, unavailableCounterpartyInvitationProofSealer()),
  ),
);

it.effect('releases under a signed handoff only what that handoff is for, and opens nothing otherwise (#2380)', () =>
  Effect.gen(function* handoffBound() {
    const handoff = {
      intentId: request.binding.intentId,
      issueActionInvocationId: request.issueActionInvocationId,
      proofReference: request.proofReference,
    };
    const other = '90000000-0000-4000-8000-000000000001';
    for (const change of [{ intentId: other }, { issueActionInvocationId: other }, { proofReference: other }]) {
      const calls = noCalls();
      const signed = services(calls, { operation: signedOperation({ ...handoff, ...change }) });
      expect(yield* counterpartyInvitationReleaseAnswer(request, signed)).toEqual({
        kind: 'REFUSED',
        reason: 'BINDING_MISMATCH',
      });
      expect(calls).toEqual(noCalls());
    }
    // the exact handoff, and the workload of a Shell that signs none yet
    for (const signed of [signedOperation(handoff), signedOperation()]) {
      const answer = yield* counterpartyInvitationReleaseAnswer(request, services(noCalls(), { operation: signed }));
      expect(answer.kind).toBe('RELEASED');
    }
  }),
);

it.effect(
  'rechecks authority and the original delivery binding after contact verification before recording a recipient',
  () =>
    Effect.gen(function* changedDuringLookup() {
      const calls = noCalls();
      const loaded = yield* loadCounterpartyInvitation(request, services(calls));
      expect(loaded).not.toHaveProperty('sealed');
      expect(loaded).not.toHaveProperty('release');
      for (const changed of [
        { kind: 'REFUSED' as const, reason: 'REVOKED' as const },
        { kind: 'UNCONFIRMED' as const },
        { ...released, deliveryReference: 'another-contact' },
        { ...released, deliveryMethod: 'APPROVED_RECIPIENT_DISCOVERY' as const },
        { ...released, contactRule: 'PARTY_READ' as const },
      ]) {
        const answer = yield* releaseInvitation(request, loaded, (use) =>
          use(services(calls, { release: () => Effect.succeed(changed) })),
        );
        expect(answer).toEqual(changed.kind === 'RELEASED' ? { kind: 'REFUSED', reason: 'BINDING_MISMATCH' } : changed);
      }
      expect(calls.recipients).toEqual([]);
      expect(calls.links).toBe(0);
    }),
);

it.effect('records the address a proof is released to before composing its link, and releases nothing else', () =>
  Effect.gen(function* recordedRecipient() {
    const calls = noCalls();
    expect((yield* counterpartyInvitationReleaseAnswer(request, services(calls))).kind).toBe('RELEASED');
    expect(calls.recipients).toStrictEqual([[PROOF, ADDRESS]]);
    for (const outcome of ['CONFLICT', 'NOT_FOUND'] as const) {
      const refused = noCalls();
      const answer = yield* counterpartyInvitationReleaseAnswer(
        request,
        services(refused, { recordRecipient: () => Effect.succeed(outcome) }),
      ).pipe(Effect.result);
      expect(isUnavailable(answer), outcome).toBe(true);
      expect(refused.links, outcome).toBe(0);
    }
  }),
);

it.effect('releases the echoed binding, the original address and the link for a Current proof only', () =>
  Effect.gen(function* release() {
    const answer = yield* counterpartyInvitationReleaseAnswer(request, services(noCalls()));
    if (answer.kind !== 'RELEASED') {
      return yield* Effect.die('The Current proof was not released');
    }
    expect(answer).toMatchObject({
      binding: request.binding,
      invitationId: request.invitationId,
      invitingCompanyName: 'FICTIONAL Company',
      proofReference: request.proofReference,
    });
    expect(Redacted.value(answer.endpoint)).toBe(ADDRESS);
    expect(Redacted.value(answer.claimLink)).toBe(LINK);

    for (const stopped of [
      { kind: 'UNCONFIRMED' as const },
      { kind: 'REFUSED' as const, reason: 'REVOKED' as const },
    ]) {
      const calls = noCalls();
      const stoppedServices = services(calls, {
        decide: () => Effect.succeed(stopped),
        release: () => Effect.succeed(stopped),
      });
      expect(yield* counterpartyInvitationReleaseAnswer(request, stoppedServices)).toEqual(stopped);
      expect(yield* counterpartyInvitationAssessmentAnswer(request, stoppedServices)).toEqual(stopped);
      expect(calls.links).toBe(0);
    }
    return yield* Effect.void;
  }),
);

it.effect('refuses for good an address that is proven not Current, and states a missing claim link or name', () =>
  Effect.gen(function* proven() {
    const gone = services(noCalls(), { facts: facts(noCalls(), { originalAddress: () => Effect.succeedNone }) });
    const refusal = { kind: 'REFUSED', reason: 'CONTACT_NOT_CURRENT' };
    expect(yield* counterpartyInvitationAssessmentAnswer(request, gone)).toEqual(refusal);
    expect(yield* counterpartyInvitationReleaseAnswer(request, gone)).toEqual(refusal);

    const unconfigured = services(noCalls(), {
      facts: facts(noCalls(), { claimLinkConfigured: () => Effect.succeed(false) }),
    });
    expect(yield* counterpartyInvitationAssessmentAnswer(request, unconfigured)).toMatchObject({
      claimLinkTemplate: 'MISSING',
      kind: 'CURRENT',
    });
    expect(yield* counterpartyInvitationAssessmentAnswer(request, services(noCalls()))).toMatchObject({
      claimLinkTemplate: 'CONFIGURED',
    });
  }),
);

const ownerDown = () =>
  Effect.fail(new CounterpartyAccessUnavailable({ code: 'counterparty_access_unavailable', reason: 'FICTIONAL' }));

it.effect('is unavailable, releasing nothing, when any owner part is missing, down or unusable', () =>
  Effect.gen(function* failClosed() {
    const broken: readonly Overrides[] = [
      { facts: Option.none() },
      { release: ownerDown },
      { facts: facts(noCalls(), { originalAddress: ownerDown }) },
      { facts: facts(noCalls(), { approvedCompanyName: () => Effect.succeedNone }) },
      { facts: facts(noCalls(), { approvedCompanyName: ownerDown }) },
      { facts: facts(noCalls(), { claimLink: ownerDown }) },
      // an address is never sent padded or with a control character
      { facts: facts(noCalls(), { originalAddress: () => Effect.succeedSome(Redacted.make(`${ADDRESS}\n`)) }) },
      { facts: facts(noCalls(), { claimLink: () => Effect.succeed(Redacted.make('')) }) },
    ];
    for (const overrides of broken) {
      const answer = yield* counterpartyInvitationReleaseAnswer(request, services(noCalls(), overrides)).pipe(
        Effect.result,
      );
      expect(isUnavailable(answer)).toBe(true);
    }
    // a deployment that composes no owner port cannot even assess
    const unassessed = yield* counterpartyInvitationAssessmentAnswer(
      request,
      services(noCalls(), { facts: Option.none() }),
    ).pipe(Effect.result);
    expect(isUnavailable(unassessed)).toBe(true);
  }),
);

const leaky = () => Effect.die(new Error(`${ADDRESS} ${LINK}`));
// a port that throws before it returns its program, as a URL constructor over the proof would
const throwing = (): never => {
  throw new Error(`${ADDRESS} ${LINK}`);
};

const spanExit = (span: Tracer.NativeSpan) =>
  Match.value(span.status).pipe(
    Match.tag('Ended', ({ exit }) => String(exit)),
    Match.orElse(() => ''),
  );

it.effect('ends a defect of an owner port before any span closes, keeping nothing it carried', () =>
  Effect.gen(function* containedDefect() {
    const spans: Tracer.NativeSpan[] = [];
    const recording = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const defective: readonly Overrides[] = [
      { facts: facts(noCalls(), { originalAddress: leaky }) },
      { facts: facts(noCalls(), { approvedCompanyName: leaky }) },
      { facts: facts(noCalls(), { claimLink: leaky }) },
      { release: leaky },
      { facts: facts(noCalls(), { claimLink: throwing }) },
      { release: throwing },
    ];
    for (const overrides of defective) {
      const answer = yield* counterpartyInvitationReleaseAnswer(request, services(noCalls(), overrides)).pipe(
        Effect.result,
        Effect.provideService(Tracer.Tracer, recording),
      );
      expect(isUnavailable(answer)).toBe(true);
      expect(JSON.stringify(answer)).not.toContain(ADDRESS);
    }
    expect(spans.length).toBeGreaterThan(0);
    for (const span of spans) {
      const ended = JSON.stringify([[...span.attributes], span.events, spanExit(span)]);
      expect(ended).not.toContain(ADDRESS);
      expect(ended).not.toContain(PROOF);
    }
  }),
);

it.effect('encodes both answers into the published wire form a consumer decodes back', () =>
  Effect.gen(function* wireForm() {
    const assessed = yield* counterpartyInvitationAssessmentAnswer(request, services(noCalls()));
    const assessmentWire = yield* Schema.encodeEffect(CounterpartyInvitationAssessmentResponseSchema)(assessed);
    expect(assessmentWire).toMatchObject({ expiresAt: '2026-12-10T09:00:00.000Z', kind: 'CURRENT' });

    const answer = yield* counterpartyInvitationReleaseAnswer(request, services(noCalls()));
    const wire = yield* Schema.encodeEffect(CounterpartyInvitationReleaseResponseSchema)(answer);
    expect(wire).toMatchObject({ claimLink: LINK, endpoint: ADDRESS, kind: 'RELEASED' });
    const decoded = yield* Schema.decodeEffect(CounterpartyInvitationReleaseResponseSchema)(wire);
    expect(decoded.kind === 'RELEASED' && Redacted.value(decoded.claimLink)).toBe(LINK);
  }),
);

it.effect('refuses for good a contact that no longer belongs to the company, releasing and opening nothing', () =>
  Effect.gen(function* untied() {
    const calls = noCalls();
    const left = services(calls, { facts: facts(calls, { contactTied: () => Effect.succeed(false) }) });
    const refusal = { kind: 'REFUSED', reason: 'CONTACT_NOT_TIED' };
    expect(yield* counterpartyInvitationAssessmentAnswer(request, left)).toEqual(refusal);
    expect(yield* counterpartyInvitationReleaseAnswer(request, left)).toEqual(refusal);
    // no claim link is composed, so no address, link or proof is in the answer
    expect(calls.links).toBe(0);
    // a tie Party Registry could not answer is unavailable, never a refusal and never a release
    const down = services(noCalls(), { facts: facts(noCalls(), { contactTied: ownerDown }) });
    expect(Exit.isFailure(yield* Effect.exit(counterpartyInvitationReleaseAnswer(request, down)))).toBe(true);
    expect(Exit.isFailure(yield* Effect.exit(counterpartyInvitationAssessmentAnswer(request, down)))).toBe(true);
  }),
);

/** A Current proof admitted by `contactRule`, whose contact is tied to no company. */
const untied = (calls: Calls, asked: string[], contactRule: 'COMPANY_TIE' | 'PARTY_READ') =>
  services(calls, {
    decide: () => Effect.succeed({ ...releasable, contactRule }),
    facts: facts(calls, {
      contactTied: () =>
        Effect.sync(() => {
          asked.push('tie');
          return false;
        }),
    }),
    release: () => Effect.succeed({ ...released, contactRule }),
  });

it.effect(
  'asks the company tie only of a proof the company rule admitted; staff-admitted proofs keep the read rule (T2-9)',
  () =>
    Effect.gen(function* tieByRule() {
      const staffAsked: string[] = [];
      const staff = untied(noCalls(), staffAsked, 'PARTY_READ');
      expect(yield* counterpartyInvitationAssessmentAnswer(request, staff)).toMatchObject({ kind: 'CURRENT' });
      expect((yield* counterpartyInvitationReleaseAnswer(request, staff)).kind).toBe('RELEASED');
      expect(staffAsked).toEqual([]);

      const portalAsked: string[] = [];
      const portal = untied(noCalls(), portalAsked, 'COMPANY_TIE');
      const notTied = { kind: 'REFUSED', reason: 'CONTACT_NOT_TIED' };
      expect(yield* counterpartyInvitationAssessmentAnswer(request, portal)).toEqual(notTied);
      expect(yield* counterpartyInvitationReleaseAnswer(request, portal)).toEqual(notTied);
      expect(portalAsked).toEqual(['tie', 'tie']);
    }),
);

const TIE_CONTACT = '80000000-0000-4000-8000-000000000001';
const TIE_COUNTERPARTY = '80000000-0000-4000-8000-000000000002';
const tieRequest = Schema.decodeUnknownSync(CounterpartyInvitationReleaseRequestSchema)({
  ...Schema.encodeSync(CounterpartyInvitationReleaseRequestSchema)(request),
  counterpartyId: TIE_COUNTERPARTY,
});
const tieReference = `${TIE_CONTACT}:1`;
/** A portal-admitted proof whose contact is a real Contact Point revision, so its tie is asked of Party Registry. */
const tieAsked = (contactTied: CounterpartyInvitationMessageFactsService['contactTied']) =>
  services(noCalls(), {
    decide: () =>
      Effect.succeed({
        ...releasable,
        sealBinding: {
          ...releasable.sealBinding,
          counterpartyResourceId: TIE_COUNTERPARTY,
          deliveryReference: tieReference,
        },
      }),
    facts: facts(noCalls(), { contactTied }),
    release: () => Effect.succeed({ ...released, deliveryReference: tieReference }),
  });

/** Party Registry's link Read at a fake HTTP peer, answering every ask with `answer`. */
const partyRegistryAnswering = (answer: () => Response) => {
  const asked: string[] = [];
  const fetch: typeof globalThis.fetch = (input, init) => {
    asked.push(new URL(new Request(input, init).url).pathname);
    return Promise.resolve(answer());
  };
  return { asked, fetch };
};
const forbidden = () =>
  Response.json(
    {
      _tag: 'ContactPointCounterpartyLinkForbiddenProblem',
      detail: 'FICTIONAL refusal of the asking Read',
      status: 403,
      title: 'Forbidden',
      type: 'about:blank',
    },
    { headers: { 'content-type': 'application/problem+json' }, status: 403 },
  );
const notTied = () => Response.json({ outcome: 'NOT_TIED' });

/**
 * The deployed `contactTied` fact over the real Party Registry client, under an already issued authority: the transport
 * seam is read when the fact is asked, so it is provided around each ask.
 */
const deployedTie = (peer: ReturnType<typeof partyRegistryAnswering>) =>
  Effect.scoped(
    Layer.build(counterpartyInvitationMessageFactsLive.pipe(Layer.provide(NodeCrypto.layer))).pipe(
      Effect.map(Context.get(CounterpartyInvitationMessageFacts)),
    ),
  ).pipe(
    Effect.map(
      ({ contactTied }): CounterpartyInvitationMessageFactsService['contactTied'] =>
        (binding) =>
          contactTied(binding).pipe(
            Effect.provideService(
              InvitationContactTieTransportOverride,
              Option.some((tie, asking) =>
                readContactTieUnder(
                  {
                    apiBaseUrl: 'https://party.fixture.test/party-registry-api',
                    authorization: 'Bearer FICTIONAL-tie-authority',
                    compositionRevision: 'd'.repeat(64),
                  },
                  tie,
                  asking,
                ).pipe(Effect.provideService(FetchHttpClient.Fetch, peer.fetch)),
              ),
            ),
          ),
    ),
  );

it.effect(
  'keeps a release retryable when Party Registry refuses the tie Read itself (403), never CONTACT_NOT_TIED',
  () =>
    Effect.gen(function* refusedTieRead() {
      const refusing = partyRegistryAnswering(forbidden);
      const contactTied = yield* deployedTie(refusing);
      const answer = yield* counterpartyInvitationReleaseAnswer(tieRequest, tieAsked(contactTied)).pipe(Effect.result);
      expect(isUnavailable(answer)).toBe(true);
      expect(refusing.asked).toStrictEqual(['/party-registry-api/reads/contact-point-counterparty-link']);

      // the same transport does refuse for good once Party Registry answers that the contact is not tied
      const answering = partyRegistryAnswering(notTied);
      const untiedRelease = yield* counterpartyInvitationReleaseAnswer(
        tieRequest,
        tieAsked(yield* deployedTie(answering)),
      );
      expect(untiedRelease).toEqual({ kind: 'REFUSED', reason: 'CONTACT_NOT_TIED' });
    }),
);
