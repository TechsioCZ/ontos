import { NodeCrypto } from '@effect/platform-node';
import { DateTime, Effect, Layer, Option, Redacted, Ref } from 'effect';

import { commercePortalAuthPlatformCryptoLive } from '../../api/portal-auth/deployment.ts';
import type { PortalAuthIssuanceRef } from '../../shared/portal-auth-communications.ts';
import { unavailableCommunicationOutcomeReaderLayer } from '../../src/portal-auth/communications/communication-outcome-reader.ts';
import { declaredEmailRouteLayer } from '../../src/portal-auth/communications/email-route.ts';
import { verificationReplayLayer } from '../../src/portal-auth/communications/verification-replay.ts';
import { CommercePortalAuthCommunicationStore } from '../../src/portal-auth/communications/communication-store.ts';
import type {
  ClaimedCommunicationRequest,
  IssuanceSettlement,
  PortalAuthCommunicationStoreService,
  StoredIssuance,
} from '../../src/portal-auth/communications/communication-store.ts';
import { PortalAuthCommunicationUnavailable } from '../../src/portal-auth/communications/communication-unavailable.ts';
import type { HeldIssuance, PortalAuthIssuance } from '../../src/portal-auth/communications/issuance.ts';
import { protectedHandoffLayer } from '../../src/portal-auth/communications/protected-handoff.ts';
import type {
  IssuanceLedgerProbe,
  ProtectedHandoffService,
} from '../../src/portal-auth/communications/protected-handoff.ts';
import { protectedValueSealerLayer } from '../../src/portal-auth/communications/protected-value.ts';
import { portalAuthCommunicationRequest } from '../../src/portal-auth/communications/request.ts';

/**
 * TEST-ONLY, LABELLED DOUBLE of Auth's PostgreSQL communication store (`portal-auth-communication-store.ts`), for unit tests that
 * cannot reach PostgreSQL. It keeps the same contract: one `record` writes the issuance, its request and the supersession
 * together or not at all; a lease is the only thing that lets a relay end a row. The native PostgreSQL behaviour (locking, two
 * relays, rollback) is proven by the integration suite, never by this double.
 */

interface OutboxRow {
  readonly attempts: number;
  readonly availableAt: DateTime.Utc;
  readonly issuanceRef: PortalAuthIssuanceRef;
  readonly lastFailure: Option.Option<string>;
  readonly leaseExpiresAt: Option.Option<DateTime.Utc>;
  readonly leaseOwner: Option.Option<string>;
  readonly outcome: Option.Option<string>;
  readonly request: string;
  readonly state: string;
  /** The body the source worker first submitted (T3-17): pinned once, never replaced. */
  readonly submittedRequest: Option.Option<string>;
  readonly tenantId: string;
}

export interface CommunicationStoreDouble {
  /** The next `record` fails before anything is written: the double of a rolled-back Auth transaction. */
  readonly failNextRecord: Ref.Ref<boolean>;
  readonly issuances: Ref.Ref<ReadonlyMap<string, StoredIssuance>>;
  readonly outbox: Ref.Ref<ReadonlyMap<string, OutboxRow>>;
  /** The template content digest each (issuance, intent)'s first protected release pinned, keyed `issuanceRef|intentId`. */
  readonly releasedContent: Ref.Ref<ReadonlyMap<string, string>>;
  readonly service: PortalAuthCommunicationStoreService;
}

const holdsRequestOf = (tenantId: Option.Option<string>) => (rows: ReadonlyMap<string, OutboxRow>) => {
  const tenants = Array.from(rows.values(), (row) => row.tenantId);
  return Option.match(tenantId, {
    onNone: () => tenants.length > 0,
    onSome: (tenant) => tenants.includes(tenant),
  });
};

const settled = (stored: StoredIssuance, state: IssuanceSettlement): StoredIssuance =>
  Option.isSome(stored.settled) ? stored : { ...stored, sealedValue: Option.none(), settled: Option.some(state) };
const cleared = (stored: StoredIssuance): StoredIssuance => ({ ...stored, sealedValue: Option.none() });

const leasedRow = (rows: ReadonlyMap<string, OutboxRow>, issuanceRef: string, leaseOwner: string) =>
  Option.fromNullishOr(rows.get(issuanceRef)).pipe(
    Option.filter((row) => row.state === 'PENDING' && Option.contains(row.leaseOwner, leaseOwner)),
  );

const isDue = (now: DateTime.Utc) => (row: OutboxRow) =>
  row.state === 'PENDING' &&
  DateTime.isLessThanOrEqualTo(row.availableAt, now) &&
  Option.match(row.leaseExpiresAt, { onNone: () => true, onSome: (until) => DateTime.isLessThanOrEqualTo(until, now) });

const isExpiredHeld = (now: DateTime.Utc) => (stored: StoredIssuance) =>
  Option.isSome(stored.sealedValue) && DateTime.isLessThanOrEqualTo(stored.issuance.expiresAt, now);

const supersededBy = (incoming: PortalAuthIssuance) => (stored: StoredIssuance) =>
  stored.issuance.flow === incoming.flow && stored.issuance.providerSubjectId === incoming.providerSubjectId;

const entryOf = (row: OutboxRow) => [row.issuanceRef, row] as const;
const withRow = (rows: ReadonlyMap<string, OutboxRow>, row: OutboxRow) => new Map([...rows, [row.issuanceRef, row]]);

const freshRow = (input: {
  readonly issuanceRef: PortalAuthIssuanceRef;
  readonly now: DateTime.Utc;
  readonly request: string;
  readonly tenantId: string;
}): OutboxRow => ({
  attempts: 0,
  availableAt: input.now,
  issuanceRef: input.issuanceRef,
  lastFailure: Option.none(),
  leaseExpiresAt: Option.none(),
  leaseOwner: Option.none(),
  outcome: Option.none(),
  request: input.request,
  state: 'PENDING',
  submittedRequest: Option.none(),
  tenantId: input.tenantId,
});

const recordFailure = () => Effect.fail(new PortalAuthCommunicationUnavailable({ operation: 'issuance-record' }));

/** A fresh, empty double. */
export const makeCommunicationStoreDouble = (): CommunicationStoreDouble => {
  const issuances = Ref.makeUnsafe<ReadonlyMap<string, StoredIssuance>>(new Map());
  const outbox = Ref.makeUnsafe<ReadonlyMap<string, OutboxRow>>(new Map());
  const failNextRecord = Ref.makeUnsafe(false);
  const releasedContent = Ref.makeUnsafe<ReadonlyMap<string, string>>(new Map());

  const updateIssuance = (issuanceRef: string, update: (stored: StoredIssuance) => StoredIssuance) =>
    Ref.update(issuances, (all) =>
      Option.match(Option.fromNullishOr(all.get(issuanceRef)), {
        onNone: () => all,
        onSome: (stored) => new Map([...all, [issuanceRef, update(stored)]]),
      }),
    );

  const claimDue: PortalAuthCommunicationStoreService['claimDue'] = ({
    leaseMillis,
    leaseOwner,
    limit,
    now,
    tenantId,
  }) =>
    Effect.gen(function* claim() {
      const due = [...(yield* Ref.get(outbox)).values()]
        .filter((row) => row.tenantId === tenantId)
        .filter(isDue(now))
        .slice(0, limit);
      const leaseExpiresAt = Option.some(DateTime.add(now, { milliseconds: leaseMillis }));
      const claimed = due.map((row) => ({
        ...row,
        attempts: row.attempts + 1,
        leaseExpiresAt,
        leaseOwner: Option.some(leaseOwner),
      }));
      yield* Ref.update(outbox, (rows) => new Map([...rows, ...claimed.map(entryOf)]));
      const all = yield* Ref.get(issuances);
      return claimed.map((row): ClaimedCommunicationRequest => ({
        attempts: row.attempts,
        expiresAt: all.get(row.issuanceRef)?.issuance.expiresAt ?? DateTime.makeUnsafe(0),
        issuanceRef: row.issuanceRef,
        request: row.request,
      }));
    });

  const complete: PortalAuthCommunicationStoreService['complete'] = ({
    forget,
    issuanceRef,
    leaseOwner,
    outcome,
    state,
  }) =>
    Effect.gen(function* completeRow() {
      const row = leasedRow(yield* Ref.get(outbox), issuanceRef, leaseOwner);
      if (Option.isNone(row)) {
        return false;
      }
      yield* Ref.update(outbox, (rows) =>
        withRow(rows, { ...row.value, leaseExpiresAt: Option.none(), leaseOwner: Option.none(), outcome, state }),
      );
      if (forget) {
        yield* updateIssuance(issuanceRef, cleared);
      }
      return true;
    });

  const record: PortalAuthCommunicationStoreService['record'] = ({
    issuance,
    now,
    request,
    sealedValue,
    supersede,
    tenantId,
  }) =>
    Effect.gen(function* recordIssuance() {
      const current = yield* Ref.get(issuances);
      if ((yield* Ref.getAndSet(failNextRecord, false)) || current.has(issuance.issuanceRef)) {
        return yield* recordFailure();
      }
      const superseded = supersede
        ? [...current.values()]
            .filter(supersededBy(issuance))
            .map((stored) => [stored.issuance.issuanceRef, settled(stored, 'SUPERSEDED')] as const)
        : [];
      const stored: StoredIssuance = { issuance, sealedValue: Option.some(sealedValue), settled: Option.none() };
      yield* Ref.set(issuances, new Map([...current, ...superseded, [issuance.issuanceRef, stored]]));
      return yield* Ref.update(outbox, (rows) =>
        withRow(rows, freshRow({ issuanceRef: issuance.issuanceRef, now, request, tenantId })),
      );
    });

  const release: PortalAuthCommunicationStoreService['release'] = ({ availableAt, failure, issuanceRef, leaseOwner }) =>
    Effect.gen(function* releaseRow() {
      const row = leasedRow(yield* Ref.get(outbox), issuanceRef, leaseOwner);
      if (Option.isNone(row)) {
        return false;
      }
      yield* Ref.update(outbox, (rows) =>
        withRow(rows, {
          ...row.value,
          availableAt,
          lastFailure: Option.some(failure),
          leaseExpiresAt: Option.none(),
          leaseOwner: Option.none(),
        }),
      );
      return true;
    });

  const recordDecision: PortalAuthCommunicationStoreService['recordDecision'] = ({
    forget,
    issuanceRef,
    outcome,
    state,
  }) =>
    Effect.gen(function* recordDecisionRow() {
      const row = Option.fromNullishOr((yield* Ref.get(outbox)).get(issuanceRef)).pipe(
        Option.filter((candidate) => candidate.state === 'PENDING' || candidate.state === 'RELAYED'),
      );
      if (Option.isSome(row)) {
        yield* Ref.update(outbox, (rows) =>
          withRow(rows, {
            ...row.value,
            lastFailure: Option.none(),
            leaseExpiresAt: Option.none(),
            leaseOwner: Option.none(),
            outcome,
            state,
          }),
        );
      }
      if (forget) {
        yield* updateIssuance(issuanceRef, cleared);
      }
      return Option.isSome(row);
    });

  const service: PortalAuthCommunicationStoreService = {
    claimDue,
    complete,
    decisionOf: (issuanceRef) =>
      Ref.get(outbox).pipe(
        Effect.map((rows) => Option.fromNullishOr(rows.get(issuanceRef)).pipe(Option.flatMap((row) => row.outcome))),
      ),
    find: (issuanceRef) => Ref.get(issuances).pipe(Effect.map((all) => Option.fromNullishOr(all.get(issuanceRef)))),
    forget: (issuanceRef) => updateIssuance(issuanceRef, cleared),
    forgetExpired: (now) =>
      Ref.modify(issuances, (all) => {
        const expired = [...all.values()].filter(isExpiredHeld(now));
        const replaced = expired.map((stored) => [stored.issuance.issuanceRef, cleared(stored)] as const);
        return [expired.length, new Map([...all, ...replaced])] as const;
      }),
    holdsRequest: (tenantId) => Ref.get(outbox).pipe(Effect.map(holdsRequestOf(tenantId))),
    pinReleasedContent: ({ intentId, issuanceRef, templateContentDigest }) =>
      Effect.gen(function* pin() {
        if (!(yield* Ref.get(issuances)).has(issuanceRef)) {
          return false;
        }
        const key = `${issuanceRef}|${intentId}`;
        return yield* Ref.modify(releasedContent, (pinned) => {
          const earlier = pinned.get(key);
          if (earlier !== undefined) {
            return [earlier === templateContentDigest, pinned] as const;
          }
          return [true, new Map([...pinned, [key, templateContentDigest]])] as const;
        });
      }),
    pinSubmittedRequest: ({ issuanceRef, request }) =>
      Ref.modify(outbox, (rows) => {
        const row = rows.get(issuanceRef);
        if (row === undefined) {
          return [Option.none<string>(), rows] as const;
        }
        const pinned = Option.orElseSome(row.submittedRequest, () => request);
        return [pinned, withRow(rows, { ...row, submittedRequest: pinned })] as const;
      }),
    record,
    recordDecision,
    release,
    settle: ({ issuanceRef, state }) => updateIssuance(issuanceRef, (stored) => settled(stored, state)),
    submittedRequestOf: (issuanceRef) =>
      Ref.get(outbox).pipe(
        Effect.map((rows) =>
          Option.fromNullishOr(rows.get(issuanceRef)).pipe(Option.flatMap((row) => row.submittedRequest)),
        ),
      ),
  };
  return { failNextRecord, issuances, outbox, releasedContent, service };
};

/** A FICTIONAL realm secret for the sealer; never a deployment value. */
export const FICTIONAL_REALM_SECRET = Redacted.make('fictional-portal-auth-realm-secret-for-tests-only-0123456789');

/** The store double and the REAL sealer over a fictional realm secret, as the protected handoff requires them. */
export const communicationStoreLayers = (store: PortalAuthCommunicationStoreService) =>
  Layer.merge(
    Layer.succeed(CommercePortalAuthCommunicationStore, store),
    protectedValueSealerLayer(FICTIONAL_REALM_SECRET).pipe(Layer.provide(NodeCrypto.layer)),
  );

/** A fresh store double per layer build (one per `Effect.provide`), with the real sealer. */
export const communicationStoreDoubleLayer = Layer.merge(
  Layer.sync(CommercePortalAuthCommunicationStore, () => makeCommunicationStoreDouble().service),
  protectedValueSealerLayer(FICTIONAL_REALM_SECRET).pipe(Layer.provide(NodeCrypto.layer)),
);

export const FICTIONAL_TENANT = '7e000000-0000-4000-8000-000000000001';

/**
 * The safe summary Auth records when Communications DECIDED the issuance's request with these intents PENDING_HANDOFF (the
 * relay's in-process decision, or the source worker's report): what a protected release is checked against.
 */
export const decidedOutcome = (intentIds: readonly string[]) =>
  JSON.stringify({
    decision: {
      intents: intentIds.map((intentId) => ({ intentId, status: 'PENDING_HANDOFF' })),
      kind: 'MESSAGE_INTENTS',
    },
    decisionId: 'fictional-decision',
    outcome: 'DECIDED',
    replayed: false,
    requestId: 'fictional-request',
  });

/** Records Communications' decision for the issuance's request in the double, as the source worker reports it. */
export const recordDecided = (
  store: PortalAuthCommunicationStoreService,
  issuanceRef: PortalAuthIssuanceRef,
  intentIds: readonly string[],
) =>
  DateTime.now.pipe(
    Effect.flatMap((now) =>
      store.recordDecision({
        forget: false,
        issuanceRef,
        now,
        outcome: Option.some(decidedOutcome(intentIds)),
        state: 'DECIDED',
      }),
    ),
  );

/** Holds an issuance the way the delivery does: together with its Communication Request, in the fictional Tenant. */
export const holdWithRequest = (handoff: ProtectedHandoffService, held: HeldIssuance, supersede: boolean) =>
  portalAuthCommunicationRequest(held.issuance, { tenantId: FICTIONAL_TENANT }).pipe(
    Effect.flatMap((request) => handoff.hold(held, { request, supersede, tenantId: FICTIONAL_TENANT })),
  );

/** The protected handoff over a fresh store double (one per `Effect.provide`). */
export const handoffOverDouble = (probe: IssuanceLedgerProbe) =>
  protectedHandoffLayer(probe).pipe(Layer.provide(communicationStoreDoubleLayer));

/**
 * The production replay rule of a `DIRECT` deployment that never held a Communications issuance: the declared route, an
 * empty handoff over the store double and the production-default unavailable outcome Read.
 */
export const directReplayRuleLayer = verificationReplayLayer.pipe(
  Layer.provide(
    Layer.mergeAll(
      declaredEmailRouteLayer('DIRECT'),
      handoffOverDouble(() => Effect.succeed('CURRENT')),
      unavailableCommunicationOutcomeReaderLayer,
      commercePortalAuthPlatformCryptoLive,
    ),
  ),
);
