import type { CommunicationRequestEncoded } from '@app/communications-contracts/communication-request';
import { Context, DateTime, Effect, HashMap, Layer, Option, Ref, Schema } from 'effect';
import type { Redacted } from 'effect';

import { withSafeCause } from '../../../api/portal-auth/provider/safe-failure.ts';
import { portalAuthOwnerRenderedSlotOf } from '../../../shared/portal-auth-communications.ts';
import type { PortalAuthEmailFlow, PortalAuthIssuanceRef } from '../../../shared/portal-auth-communications.ts';
import { CommercePortalAuthCommunicationStore } from './communication-store.ts';
import type { StoredIssuance } from './communication-store.ts';
import { PortalAuthCommunicationUnavailable } from './communication-unavailable.ts';
import type { HeldIssuance, IssuanceCurrentness, PortalAuthIssuance } from './issuance.ts';
import { PortalAuthIssuanceStateUnavailable } from './issuance-state-unavailable.ts';
import { OwnerSlotStop } from './owner-slot-stop.ts';
import { CommercePortalAuthProtectedValueSealer } from './protected-value.ts';
import { releasableIntentsOf } from './request-relay.ts';
import { storedRequestOf } from './request.ts';

/**
 * The PROTECTED Auth handoff (ADR-0022): the one place that holds the secret of an issuance between the moment the
 * provider issues it and the moment Auth completes the owner-rendered slot of an approved message.
 *
 * D2: the protected side lives in Auth's own database, SEALED under the realm secret (`protected-value.ts`), so every Auth
 * process of the deployment answers the same way: the instance that issued, another instance and a restarted one all complete
 * the slot while Auth's Current lifecycle says the issuance is usable, and all of them stop once it is not. It is never a token
 * ledger: Auth's own recovery ledger stays the authority on the issuance (the ledger probe below), the sealed value only lives
 * until the issuance expires, is spent, superseded or decided not to be sent, and is then cleared. The single way out is
 * `release`, which answers only for the exact issuance of the named account and flow, only for that flow's own owner-rendered
 * slot and only while Current: the original address and the secret together, from one reading of the lifecycle.
 * Nothing is ever reproduced or reissued here; an issuance whose value is gone or does not open is a truthful stop.
 *
 * D1: `hold` writes the issuance and its Communication Request into the Auth-local outbox in ONE Auth transaction, so the
 * request exists exactly when the issuance does; the relay (`request-relay.ts`) submits it after that commit.
 */

/**
 * What Auth's own ledger says about a held issuance now, as the real distinct state its rows prove: a spent issuance is CONSUMED,
 * an expired one EXPIRED, a replaced one SUPERSEDED, and one its rows no longer say anything about NOT_RESUMABLE (never REVOKED:
 * the ledger holds no revocation, only Auth's own `settle` does). A flow without a ledger answers CURRENT and relies on expiry
 * and settlement.
 */
export type IssuanceLedgerProbe = (
  held: HeldIssuance,
) => Effect.Effect<
  'CONSUMED' | 'CURRENT' | 'EXPIRED' | 'NOT_RESUMABLE' | 'SUPERSEDED',
  PortalAuthIssuanceStateUnavailable
>;

/** The provider-issuance context the enrollment gateway reserves BEFORE it asks the provider to issue, so the callback can name the issuance. */
export interface IssuanceReservation {
  readonly enrollmentOwnerInvocationId?: string;
  readonly issuanceRef: PortalAuthIssuanceRef;
}

/** What Auth reads of one issuance at once: its safe facts, its Current state and, only while Current, its original address. */
export interface IssuanceAssessment {
  readonly endpoint: Option.Option<Redacted.Redacted>;
  /** Absent when Auth holds no such issuance at all. */
  readonly issuance: Option.Option<PortalAuthIssuance>;
  readonly state: IssuanceCurrentness;
}

/** What Auth releases of one Current issuance: never kept, logged or stored by the caller. */
export interface ReleasedIssuance {
  readonly endpoint: Redacted.Redacted;
  readonly issuance: PortalAuthIssuance;
  readonly secret: Redacted.Redacted;
}

/**
 * Whether Auth's own record lets one release serve the named intent with the named content: BOUND when Communications decided
 * that intent PENDING_HANDOFF for the issuance's request and the content is the one that intent's first release pinned (or this
 * is its first); FOREIGN_INTENT for any other intent; CONTENT_DIFFERS when an earlier release of the same intent served other
 * content. Auth binds the intent and the content only; which Delivery Attempt of a decided intent asks is Communications' own
 * to bind (Auth records no attempt).
 */
export const ReleaseBindingSchema = Schema.Literals(['BOUND', 'CONTENT_DIFFERS', 'FOREIGN_INTENT']);
export type ReleaseBinding = typeof ReleaseBindingSchema.Type;

export interface ProtectedHandoffService {
  /** The safe facts, state and original address of the issuance from ONE reading of Auth's lifecycle. */
  readonly assess: (
    issuanceRef: PortalAuthIssuanceRef,
  ) => Effect.Effect<IssuanceAssessment, PortalAuthIssuanceStateUnavailable>;
  /**
   * Checks the binding of one release against Auth's own record instead of echoing it. While Auth has not recorded
   * Communications' decision for the request yet, it cannot tell: unavailable (retryable), never a release. Delivery Attempt
   * ids are Communications' own; Auth records none, so an attempt is bound only through its intent.
   */
  readonly bindRelease: (input: {
    readonly intentId: string;
    readonly issuanceRef: PortalAuthIssuanceRef;
    readonly templateContentDigest: string;
  }) => Effect.Effect<ReleaseBinding, PortalAuthIssuanceStateUnavailable>;
  readonly currentness: (
    issuanceRef: PortalAuthIssuanceRef,
  ) => Effect.Effect<IssuanceCurrentness, PortalAuthIssuanceStateUnavailable>;
  /** Clears the protected side of the issuance: nothing can complete its slot any more. */
  readonly forget: (issuanceRef: PortalAuthIssuanceRef) => Effect.Effect<void, PortalAuthIssuanceStateUnavailable>;
  /**
   * Holds one issuance and records its Communication Request in the Auth-local outbox, atomically. `supersede` marks every
   * earlier issuance of the same flow and subject SUPERSEDED (a new link or code replaces it).
   */
  readonly hold: (
    held: HeldIssuance,
    options: {
      readonly request: CommunicationRequestEncoded;
      readonly supersede: boolean;
      readonly tenantId: string;
    },
  ) => Effect.Effect<void, PortalAuthCommunicationUnavailable>;
  /** The safe facts Auth tells Communications about the issuance; never the protected side. */
  readonly issuanceOf: (
    issuanceRef: PortalAuthIssuanceRef,
  ) => Effect.Effect<Option.Option<PortalAuthIssuance>, PortalAuthIssuanceStateUnavailable>;
  /**
   * The ORIGINAL address and the secret of the flow's own slot, only to the account and flow the issuance was made for and only
   * while it is Current. Never reproduced, never reissued, never extended: it changes nothing of the issuance.
   */
  readonly release: (input: {
    readonly flow: PortalAuthEmailFlow;
    readonly issuanceRef: PortalAuthIssuanceRef;
    readonly recipientSubjectId: string;
    readonly slot: string;
  }) => Effect.Effect<ReleasedIssuance, OwnerSlotStop | PortalAuthIssuanceStateUnavailable>;
  readonly reserve: (input: {
    readonly flow: PortalAuthEmailFlow;
    readonly providerSubjectId: string;
    readonly reservation: IssuanceReservation;
  }) => Effect.Effect<void>;
  /** Auth's own lifecycle event: the issuance was spent or revoked. */
  readonly settle: (input: {
    readonly issuanceRef: PortalAuthIssuanceRef;
    readonly state: 'CONSUMED' | 'REVOKED';
  }) => Effect.Effect<void, PortalAuthIssuanceStateUnavailable>;
  readonly takeReservation: (
    flow: PortalAuthEmailFlow,
    providerSubjectId: string,
  ) => Effect.Effect<Option.Option<IssuanceReservation>>;
}

export class CommercePortalAuthProtectedHandoff extends Context.Service<
  CommercePortalAuthProtectedHandoff,
  ProtectedHandoffService
>()('@app/commerce-customer-context/portal-auth/communications/protected-handoff/CommercePortalAuthProtectedHandoff') {}

const reservationKey = (flow: PortalAuthEmailFlow, providerSubjectId: string) => `${flow}|${providerSubjectId}`;

const RECORD_OPERATION = 'issuance-record';
/** The closed flow label of a release Auth cannot bind yet: its request's decision is not recorded. */
const BINDING_FLOW = 'release-binding';

const issuanceOfStored = (stored: StoredIssuance) => stored.issuance;
const endpointOfHeld = (held: HeldIssuance) => held.endpoint;

/** One reading of a stored issuance: its safe facts, its Current state and its protected side only while Current. */
interface IssuanceReading {
  readonly held: Option.Option<HeldIssuance>;
  readonly issuance: Option.Option<PortalAuthIssuance>;
  readonly state: IssuanceCurrentness;
}
const heldWith =
  (issuance: PortalAuthIssuance) =>
  (value: Pick<HeldIssuance, 'endpoint' | 'ledgerToken' | 'secret'>): HeldIssuance => ({ ...value, issuance });

/**
 * The handoff over Auth's store. `ledgerProbe` is Auth's own Current-state reader of its ledger. The provider-issuance
 * reservation stays in this process on purpose: it only spans one provider call of one request (the enrollment gateway reserves,
 * the provider's callback in the same request takes it), so it holds no issuance and nothing to resume.
 */
const makeProtectedHandoff = Effect.fn('CommercePortalAuthProtectedHandoff.make')(function* makeProtectedHandoffEffect(
  ledgerProbe: IssuanceLedgerProbe,
) {
  const store = yield* CommercePortalAuthCommunicationStore;
  const sealer = yield* CommercePortalAuthProtectedValueSealer;

  /** The held issuance of a stored row, when its protected side is still there and opens. */
  const heldOfStored = (stored: StoredIssuance) =>
    Option.match(stored.sealedValue, {
      onNone: () => Effect.succeedNone,
      onSome: (sealed) => sealer.open(stored.issuance, sealed).pipe(Effect.map(Option.map(heldWith(stored.issuance)))),
    });
  const reservations = yield* Ref.make(HashMap.empty<string, IssuanceReservation>());

  /** The usable held issuance, or the state that stops it. */
  const usable = Effect.fn('CommercePortalAuthProtectedHandoff.usable')(function* usableIssuance(
    issuanceRef: PortalAuthIssuanceRef,
  ): Effect.fn.Return<IssuanceReading, PortalAuthIssuanceStateUnavailable> {
    const stored = yield* store.find(issuanceRef);
    if (Option.isNone(stored)) {
      return { held: Option.none(), issuance: Option.none(), state: 'NOT_RESUMABLE' };
    }
    const issuance = Option.some(stored.value.issuance);
    const stopped = (state: IssuanceCurrentness): IssuanceReading => ({ held: Option.none(), issuance, state });
    if (Option.isSome(stored.value.settled)) {
      return stopped(stored.value.settled.value);
    }
    const now = yield* DateTime.now;
    if (!DateTime.isGreaterThan(stored.value.issuance.expiresAt, now)) {
      return stopped('EXPIRED');
    }
    const held = yield* heldOfStored(stored.value);
    if (Option.isNone(held)) {
      return stopped('NOT_RESUMABLE');
    }
    const state = yield* ledgerProbe(held.value);
    return state === 'CURRENT' ? { held, issuance, state } : stopped(state);
  });

  const currentness = (issuanceRef: PortalAuthIssuanceRef) =>
    usable(issuanceRef).pipe(Effect.map(({ state }) => state));

  const hold = Effect.fn('CommercePortalAuthProtectedHandoff.hold')(function* holdIssuance(
    incoming: HeldIssuance,
    options: {
      readonly request: CommunicationRequestEncoded;
      readonly supersede: boolean;
      readonly tenantId: string;
    },
  ) {
    const [sealedValue, request] = yield* Effect.all(
      [
        sealer.seal(incoming),
        storedRequestOf(options.request).pipe(
          Effect.mapError((cause) =>
            withSafeCause(new PortalAuthCommunicationUnavailable({ operation: RECORD_OPERATION }), cause),
          ),
        ),
      ],
      { concurrency: 1 },
    );
    const now = yield* DateTime.now;
    yield* store.record({
      issuance: incoming.issuance,
      now,
      request,
      sealedValue,
      supersede: options.supersede,
      tenantId: options.tenantId,
    });
  });

  const assess = (issuanceRef: PortalAuthIssuanceRef) =>
    usable(issuanceRef).pipe(
      Effect.map(({ held, issuance, state }): IssuanceAssessment => ({
        endpoint: held.pipe(Option.map(endpointOfHeld)),
        issuance,
        state,
      })),
    );

  const release = Effect.fn('CommercePortalAuthProtectedHandoff.release')(function* releaseIssuance(input: {
    readonly flow: PortalAuthEmailFlow;
    readonly issuanceRef: PortalAuthIssuanceRef;
    readonly recipientSubjectId: string;
    readonly slot: string;
  }): Effect.fn.Return<ReleasedIssuance, OwnerSlotStop | PortalAuthIssuanceStateUnavailable> {
    if (portalAuthOwnerRenderedSlotOf(input.flow) !== input.slot) {
      return yield* new OwnerSlotStop({ reason: 'SLOT_NOT_DECLARED' });
    }
    const { held, issuance, state } = yield* usable(input.issuanceRef);
    // whose issuance it is comes first: nothing about another account's or flow's issuance is told, not even its state
    if (Option.exists(issuance, ({ providerSubjectId }) => providerSubjectId !== input.recipientSubjectId)) {
      return yield* new OwnerSlotStop({ reason: 'FOREIGN_RECIPIENT' });
    }
    if (Option.exists(issuance, ({ flow }) => flow !== input.flow)) {
      return yield* new OwnerSlotStop({ reason: 'SLOT_NOT_DECLARED' });
    }
    if (state !== 'CURRENT') {
      return yield* new OwnerSlotStop({ reason: state });
    }
    if (Option.isNone(held)) {
      return yield* new OwnerSlotStop({ reason: 'NOT_RESUMABLE' });
    }
    return { endpoint: held.value.endpoint, issuance: held.value.issuance, secret: held.value.secret };
  });

  const bindRelease = Effect.fn('CommercePortalAuthProtectedHandoff.bindRelease')(function* bindReleaseOf(input: {
    readonly intentId: string;
    readonly issuanceRef: PortalAuthIssuanceRef;
    readonly templateContentDigest: string;
  }): Effect.fn.Return<ReleaseBinding, PortalAuthIssuanceStateUnavailable> {
    const intents = releasableIntentsOf(yield* store.decisionOf(input.issuanceRef));
    if (Option.isNone(intents)) {
      return yield* new PortalAuthIssuanceStateUnavailable({ flow: BINDING_FLOW });
    }
    if (!intents.value.includes(input.intentId)) {
      return 'FOREIGN_INTENT';
    }
    const now = yield* DateTime.now;
    const pinned = yield* store.pinReleasedContent({
      intentId: input.intentId,
      issuanceRef: input.issuanceRef,
      now,
      templateContentDigest: input.templateContentDigest,
    });
    return pinned ? 'BOUND' : 'CONTENT_DIFFERS';
  });

  return {
    assess,
    bindRelease,
    currentness,
    forget: store.forget,
    hold,
    issuanceOf: (issuanceRef) => Effect.map(store.find(issuanceRef), Option.map(issuanceOfStored)),
    release,
    reserve: ({ flow, providerSubjectId, reservation }) =>
      Ref.update(reservations, (all) => all.pipe(HashMap.set(reservationKey(flow, providerSubjectId), reservation))),
    settle: store.settle,
    takeReservation: (flow, providerSubjectId) =>
      Ref.modify(reservations, (all) => {
        const key = reservationKey(flow, providerSubjectId);
        return [all.pipe(HashMap.get(key)), all.pipe(HashMap.remove(key))] as const;
      }),
  } satisfies ProtectedHandoffService;
});

export const protectedHandoffLayer = (ledgerProbe: IssuanceLedgerProbe) =>
  Layer.effect(CommercePortalAuthProtectedHandoff, makeProtectedHandoff(ledgerProbe));

/**
 * The handoff whose ledger probe is read from the deployment's own services (Auth's recovery ledger): the composition root names
 * where the probe comes from and the handoff is built over it. Every requirement of the probe stays visible.
 */
export const protectedHandoffLayerOverProbe = <Requirements>(
  probe: Effect.Effect<IssuanceLedgerProbe, never, Requirements>,
) => Layer.effect(CommercePortalAuthProtectedHandoff, probe.pipe(Effect.flatMap(makeProtectedHandoff)));
