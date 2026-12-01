import { portalAuthOwnerSlotOf } from '@app/portal-auth-contracts/portal-auth-issuance';
import { PortalAuthProtectedReleaseResponseSchema } from '@app/portal-auth-contracts/portal-auth-protected-release';
import type {
  PortalAuthProtectedReleaseRequest,
  PortalAuthProtectedReleaseResponse,
} from '@app/portal-auth-contracts/portal-auth-protected-release';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OutboxWorkerHandlerContext } from '@app/core-runtime/outbox/worker';
import { Duration, Effect, Fiber, Predicate, Redacted, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import { approvedMessageTypes } from '../../src/domain/catalog/approved-registry.ts';
import { CommunicationDecisionRequestSchema } from '../../src/domain/catalog/decision-request.ts';
import { CommunicationResourceRefSchema } from '../../src/domain/catalog/vocabulary.ts';
import type { ProtectedReleaseRequest } from '../../src/domain/handoff/protected-release.ts';
import { ProtectedReleaseAnswer } from '../../src/domain/handoff/protected-release.ts';
import { releaseStopOf } from '../../src/domain/handoff/release-checks.ts';
import { templateContractOf } from '../../src/domain/catalog/template-contract.ts';
import { OriginalContactBindingSchema } from '../../src/domain/recipient/original-binding.ts';
import type { BoundEndpoint } from '../../src/domain/recipient/original-binding.ts';
import { OWNER_ASK_CONSUMERS } from '../../src/handoff/requirement-keys.ts';
import { actionOwnerCall, underOwnerCall, workerOwnerCall } from '../../src/integrations/owner-call.ts';
import type { OwnerCall } from '../../src/integrations/owner-call.ts';
import { portalAuthProtectedReleaseOver } from '../../src/integrations/portal-auth-owner.ts';
import type { PortalAuthReleaseTransport } from '../../src/integrations/portal-auth-owner.ts';
import { diagnostics, leaksIn } from '../support/diagnostics.ts';
import { FIXTURE_TENANT_ID } from './support/catalog-fixtures.ts';

import { fixtureScope } from './support/recipient-fixtures.ts';
/**
 * #1632, #1633: Communications' adapter of Auth's PUBLISHED protected release. It asks for exactly the one slot of the approved
 * type for the bound issuance and account, builds the released endpoint and recipient from what AUTH ECHOES (never from the
 * request), and refuses nothing itself: the D21 release checks compare. The transport here is SCRIPTED with answers decoded by
 * the published contract; Auth's own answer is proven in Auth's Read suites and end to end by the cross-owner suites.
 */

const AUTH = 'commerce.customer-context';
const SETTINGS = { checkTimeout: '5 seconds' } as const;
const ADDRESS = 'holder@example.test';
const SECRET = 'https://portal.example.test/reset/fictional-token';

const ref = Schema.decodeUnknownSync(CommunicationResourceRefSchema);
const contact = Schema.decodeUnknownSync(OriginalContactBindingSchema);
const issuanceRefOf = (resourceType: string, resourceId = 'pa-1') =>
  ref({ moduleId: AUTH, resourceId, resourceType: `${AUTH}.${resourceType}` });

const originalContact = contact({
  contactRef: issuanceRefOf('portal-auth-endpoint'),
  evidence: { kind: 'HISTORICAL_SNAPSHOT', snapshotRef: issuanceRefOf('portal-auth-issuance') },
});

const boundEndpoint: BoundEndpoint = {
  channel: 'email',
  contactRef: originalContact.contactRef,
  mask: 'h***@example.test',
  snapshotRef: issuanceRefOf('portal-auth-issuance'),
};

const typeOf = (flow: string) => {
  const type = approvedMessageTypes.find(({ purpose }) => purpose === `${AUTH}.portal-auth.${flow}`);
  if (type === undefined) {
    throw new Error(`no approved type of ${flow}`);
  }
  return type;
};

const releaseRequest = (
  flow: 'otp' | 'reset-password' | 'verify-email' = 'reset-password',
  overrides: Partial<ProtectedReleaseRequest> = {},
): ProtectedReleaseRequest => {
  const type = typeOf(flow);
  const decision = Schema.decodeUnknownSync(CommunicationDecisionRequestSchema)({
    occurrence: { occurrenceId: 'pa-1', revision: 1 },
    purpose: type.purpose,
    source: { moduleKey: AUTH },
    tenantId: FIXTURE_TENANT_ID,
  });
  return {
    binding: { attemptId: 'attempt-1', intentId: 'intent-1', templateContentDigest: 'digest-1' },
    boundEndpoint,
    occurrence: decision.occurrence,
    ownerSlots: templateContractOf(type).placeholders.flatMap(({ kind, name }) =>
      kind === 'owner-rendered' ? [name] : [],
    ),
    ownerValueNames: [],
    purpose: decision.purpose,
    recipientRef: issuanceRefOf('portal-auth-account', 'subject-1'),
    recipientScope: fixtureScope(),
    sourceModule: decision.source.moduleKey,
    tenantId: FIXTURE_TENANT_ID,
    typeId: type.typeId,
    ...overrides,
  };
};

const releasedWire = {
  binding: { attemptId: 'attempt-1', intentId: 'intent-1', templateContentDigest: 'digest-1' },
  endpoint: ADDRESS,
  issuanceRef: 'pa-1',
  kind: 'RELEASED',
  recipientSubjectId: 'subject-1',
  slot: 'reset_link',
  value: SECRET,
};
const wire = (overrides: Partial<typeof releasedWire> = {}) => ({ ...releasedWire, ...overrides });
const answered = Schema.decodeUnknownSync(PortalAuthProtectedReleaseResponseSchema);

const scripted = (answer: () => Effect.Effect<PortalAuthProtectedReleaseResponse, Error>) => {
  const asked: PortalAuthProtectedReleaseRequest[] = [];
  const transport: PortalAuthReleaseTransport = (question) =>
    Effect.suspend(() => {
      asked.push(question);
      return answer();
    });
  return { asked, transport };
};

const workerContext: OutboxWorkerHandlerContext = {
  attemptNumber: 1,
  claimId: 'claim-1',
  compositionRevision: 'a'.repeat(64),
  consumerModuleKey: 'communications.core',
  deliveryId: 'delivery-1',
  domainEventId: 'event-1',
  legalEntityScope: 'forbidden',
  messageId: 'message-1',
  producerModuleKey: 'communications.core',
  tenantId: FIXTURE_TENANT_ID,
  tenantSequenceNo: 1n,
  topic: 'communications.core.message-intent-prepared.v1',
  workerKey: 'communications.core.prepare-message-handoff',
};
const prepare = workerOwnerCall(workerContext, OWNER_ASK_CONSUMERS.PREPARE_HANDOFF);

const release = (transport: PortalAuthReleaseTransport, request = releaseRequest(), call: OwnerCall = prepare) =>
  portalAuthProtectedReleaseOver(SETTINGS, transport).release(request).pipe(underOwnerCall(call));

const stopOf = (released: Effect.Success<ReturnType<typeof release>>, asked = releaseRequest()) =>
  ProtectedReleaseAnswer.$is('Released')(released)
    ? releaseStopOf(released, { asked, boundEndpoint, originalContact, storedMask: boundEndpoint.mask })
    : undefined;

describe("Communications' adapter of Auth's protected release (#1632, #1633)", () => {
  it.effect.each(['verify-email', 'reset-password', 'otp'] as const)(
    'asks for %s exactly its own slot, for the bound issuance and account, with the attempt and content',
    (flow) =>
      Effect.gen(function* oneSlot() {
        const slot = portalAuthOwnerSlotOf(flow);
        const { asked, transport } = scripted(() => Effect.succeed(answered(wire({ slot }))));
        const released = yield* release(transport, releaseRequest(flow));
        expect(asked).toEqual([
          {
            binding: { attemptId: 'attempt-1', intentId: 'intent-1', templateContentDigest: 'digest-1' },
            flow,
            issuanceRef: 'pa-1',
            recipientSubjectId: 'subject-1',
            slot,
          },
        ]);
        expect(ProtectedReleaseAnswer.$is('Released')(released)).toBe(true);
        if (ProtectedReleaseAnswer.$is('Released')(released)) {
          expect([...released.ownerSlots.keys()]).toEqual([slot]);
          expect(released.ownerValues).toEqual({});
          expect(Redacted.value(released.endpoint.address)).toBe(ADDRESS);
          expect(JSON.stringify([released, [...released.ownerSlots]])).not.toContain(SECRET);
          expect(JSON.stringify(released)).not.toContain(ADDRESS);
        }
        expect(stopOf(released, releaseRequest(flow))).toBeUndefined();
      }),
  );

  it.effect('builds the endpoint and recipient from what Auth echoes, so D21 catches any other identity', () =>
    Effect.gen(function* echoes() {
      for (const [overrides, cause] of [
        [{ issuanceRef: 'pa-2' }, 'ENDPOINT_IDENTITY_CHANGED'],
        [{ recipientSubjectId: 'subject-2' }, 'RECIPIENT_IDENTITY_CHANGED'],
        [
          { binding: { attemptId: 'attempt-2', intentId: 'intent-1', templateContentDigest: 'digest-1' } },
          'PROTECTED_RELEASE_UNAVAILABLE',
        ],
        [{ slot: 'otp_code' }, 'RELEASE_SLOT_UNDECLARED'],
      ] as const) {
        const { transport } = scripted(() => Effect.succeed(answered(wire(overrides))));
        expect(stopOf(yield* release(transport))).toMatchObject({ cause });
      }
    }),
  );

  it.effect("gives D21 Auth's own refusal reason, never a value", () =>
    Effect.gen(function* refusals() {
      for (const reason of ['SOURCE_CONSUMED', 'SOURCE_REVOKED', 'SOURCE_STATE_INELIGIBLE'] as const) {
        const { transport } = scripted(() => Effect.succeed({ kind: 'REFUSED', reason }));
        expect(yield* release(transport)).toEqual(ProtectedReleaseAnswer.Refused({ reason }));
      }
    }),
  );

  it.effect('an outage, a failed answer and an owner past the deadline are unavailable, never a refusal', () =>
    Effect.gen(function* unavailable() {
      const down = scripted(() => Effect.fail(new Error(`owner down ${SECRET}`)));
      const failure = yield* Effect.flip(release(down.transport));
      expect(Predicate.isTagged('ProtectedReleaseUnavailable')(failure)).toBe(true);
      expect(JSON.stringify(failure)).not.toContain(SECRET);
      const slow = scripted(() => Effect.never);
      const fiber = yield* Effect.forkChild(Effect.flip(release(slow.transport)));
      yield* TestClock.adjust(Duration.seconds(6));
      expect(Predicate.isTagged('ProtectedReleaseUnavailable')(yield* Fiber.join(fiber))).toBe(true);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.live(
    'a defect of the transport or of the answer is contained before any span or log of the adapter holds it',
    () =>
      Effect.gen(function* defects() {
        const held = `${ADDRESS} ${SECRET}`;
        const throwingAnswer = (): PortalAuthProtectedReleaseResponse =>
          Object.defineProperty(answered(wire()), 'kind', {
            enumerable: true,
            get: (): never => {
              throw new Error(held);
            },
          });
        const transports: readonly PortalAuthReleaseTransport[] = [
          () => Effect.die(new Error(held)),
          () => {
            throw new Error(held);
          },
          () => Effect.sync(throwingAnswer),
        ];
        const seen = diagnostics();
        const failures = yield* seen.capture(
          Effect.forEach(transports, (transport) => Effect.flip(release(transport)), { concurrency: 1 }),
        );
        expect(failures.map((failure) => Predicate.isTagged('ProtectedReleaseUnavailable')(failure))).toEqual(
          transports.map(() => true),
        );
        expect(seen.spans.some((line) => line.startsWith('CommunicationsPortalAuthOwner.release'))).toBe(true);
        expect(leaksIn(['holder@', 'fictional-token'], [...seen.spans, ...seen.logs, ...seen.output])).toEqual([]);
        expect(seen.logs.join('\n')).toContain('PROTECTED_RELEASE_DEFECT');
      }),
  );

  it.effect("of two live reset links, never releases one for the other's occurrence", () =>
    Effect.gen(function* crossedReferences() {
      // Auth would release the second link: its bound endpoint is real, current and of the same account
      const { asked, transport } = scripted(() => Effect.succeed(answered(wire({ issuanceRef: 'pa-2' }))));
      const crossed = releaseRequest('reset-password', {
        boundEndpoint: {
          ...boundEndpoint,
          contactRef: issuanceRefOf('portal-auth-endpoint', 'pa-2'),
          snapshotRef: issuanceRefOf('portal-auth-issuance', 'pa-2'),
        },
      });
      expect(crossed.occurrence.occurrenceId).toBe('pa-1');
      const refused = yield* Effect.flip(release(transport, crossed));
      expect(Predicate.isTagged('ProtectedReleaseUnavailable')(refused)).toBe(true);
      expect(asked).toHaveLength(0);
    }),
  );

  it.effect('asks nobody without the authority of the prepare delivery, and nothing it cannot ask', () =>
    Effect.gen(function* neverAsked() {
      const { asked, transport } = scripted(() => Effect.succeed(answered(wire())));
      const withoutCall = portalAuthProtectedReleaseOver(SETTINGS, transport).release(releaseRequest());
      expect(Predicate.isTagged('ProtectedReleaseUnavailable')(yield* Effect.flip(withoutCall))).toBe(true);
      // the reconcile worker runs the same step but declares no release requirement, and neither does intake
      const intake = actionOwnerCall({
        ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
          authBindingId: '30000000-0000-4000-8000-000000000004',
          authContextRef: 'fixture:portal-auth-release',
          authenticationNamespaceId: 'core.staff',
          authMethod: 'session',
          principalId: '30000000-0000-4000-8000-000000000003',
          tenantId: FIXTURE_TENANT_ID,
        }),
        correlationId: 'fixture:portal-auth-release',
      });
      for (const call of [workerOwnerCall(workerContext, OWNER_ASK_CONSUMERS.RECONCILE_EVIDENCE), intake]) {
        const refused = yield* Effect.flip(release(transport, releaseRequest(), call));
        expect(Predicate.isTagged('ProtectedReleaseUnavailable')(refused)).toBe(true);
      }
      const otherSource = Schema.decodeUnknownSync(CommunicationDecisionRequestSchema)({
        occurrence: { occurrenceId: 'pa-1', revision: 1 },
        purpose: `${AUTH}.portal-auth.reset-password`,
        source: { moduleKey: 'fixture.source' },
        tenantId: FIXTURE_TENANT_ID,
      }).source.moduleKey;
      for (const request of [
        releaseRequest('reset-password', { sourceModule: otherSource }),
        releaseRequest('reset-password', { ownerSlots: [] }),
        releaseRequest('reset-password', { ownerSlots: ['reset_link', 'otp_code'] }),
        releaseRequest('reset-password', { ownerSlots: ['another_slot'] }),
      ]) {
        expect(Predicate.isTagged('ProtectedReleaseUnavailable')(yield* Effect.flip(release(transport, request)))).toBe(
          true,
        );
      }
      expect(asked).toHaveLength(0);
    }),
  );
});
