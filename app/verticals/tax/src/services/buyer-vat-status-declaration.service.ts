import type { OperationalScope } from '@app/core-runtime';
import { and, eq } from 'drizzle-orm';
import { DateTime, Effect, Match, Schema } from 'effect';

import type {
  ImportBuyerVatStatusPayload,
  ImportBuyerVatStatusResult,
} from '../../shared/actions/buyer-vat-status-import.ts';
import { BuyerVatStatusSchema, BuyerVatStatusSourceSchema } from '../../shared/actions/buyer-vat-status-declaration.ts';
import type {
  BuyerVatStatusSource,
  DeclareBuyerVatStatusPayload,
  DeclareBuyerVatStatusResult,
} from '../../shared/actions/buyer-vat-status-declaration.ts';
import { taxBuyerVatStatusDeclarations } from '../database/schema.ts';
import { buyerVatStatusAt, evaluateBuyerVatStatusIntent } from '../domain/buyer-vat-status-timeline.ts';
import type {
  BuyerVatStatusAt,
  BuyerVatStatusIntent,
  BuyerVatStatusRevision,
} from '../domain/buyer-vat-status-timeline.ts';
import { buyerVatStatusSourceHandovers } from './buyer-vat-status-source-authority.ts';
import { taxMeaningFingerprint } from './tax-governance-fingerprint.ts';
import {
  conflict,
  lockTaxScopeKey,
  mutation,
  query,
  staleBasis,
  trustedInvocation,
  unavailable,
} from './tax-governance-persistence.ts';
import type {
  GovernanceConflict,
  GovernanceStale,
  GovernedInvocation,
  PersistenceUnavailable,
  ScopedTransaction,
} from './tax-governance-persistence.ts';

const MODULE_KEY = 'commerce.tax' as const;
const DECLARATION_RESOURCE_TYPE = 'commerce.tax.buyer-vat-status-declaration' as const;

export const buyerVatStatusDeclarationRef = (tenantId: string, resourceId: string) => ({
  moduleId: MODULE_KEY,
  resourceId,
  resourceType: DECLARATION_RESOURCE_TYPE,
  tenantId,
});

type DeclarationRow = typeof taxBuyerVatStatusDeclarations.$inferSelect;
type Invocation<Payload> = Payload & GovernedInvocation;

/** What the Action audits besides the typed result. */
export interface BuyerVatStatusDeclarationOutcome {
  readonly audit: Readonly<{ changed: boolean; meaningFingerprint: string; resourceId: string; resourceType: string }>;
  readonly result: DeclareBuyerVatStatusResult;
}

/** One stored revision as an operator or a test reads the history, with its provenance. */
export interface BuyerVatStatusHistoryRow {
  readonly declaredBy: string;
  readonly evidenceNoteRef: string;
  readonly kind: 'DECLARED' | 'WITHDRAWN';
  readonly recordedAt: DateTime.Utc;
  readonly revision: number;
  /** Who stated the revision; the period of the source it belongs to follows from `recordedAt`. */
  readonly source: BuyerVatStatusSource;
  readonly status: 'NON_PAYER' | 'VAT_PAYER' | undefined;
  readonly validFrom: DateTime.Utc | undefined;
  readonly validTo: DateTime.Utc | undefined;
}

export interface BuyerVatStatusDeclarations {
  readonly declare: (
    input: Invocation<DeclareBuyerVatStatusPayload>,
  ) => Effect.Effect<BuyerVatStatusDeclarationOutcome | GovernanceConflict | GovernanceStale, PersistenceUnavailable>;
  readonly history: (
    counterpartyRef: string,
  ) => Effect.Effect<readonly BuyerVatStatusHistoryRow[], PersistenceUnavailable>;
  readonly importStatus: (
    payload: ImportBuyerVatStatusPayload,
    input: GovernedInvocation,
  ) => Effect.Effect<
    | { readonly audit: BuyerVatStatusDeclarationOutcome['audit']; readonly result: ImportBuyerVatStatusResult }
    | GovernanceConflict,
    PersistenceUnavailable
  >;
  /**
   * The Counterparty's declared VAT status at an instant, for the Selling Legal Entity in scope only, from the single
   * source the tenant configuration names for that instant (#2395).
   */
  readonly statusAt: (
    counterpartyRef: string,
    instant: DateTime.Utc,
  ) => Effect.Effect<BuyerVatStatusAt, PersistenceUnavailable>;
}

const decodeStatus = Schema.decodeUnknownEffect(BuyerVatStatusSchema);

const instantOf = (value: Date | null): DateTime.Utc | undefined =>
  value === null ? undefined : DateTime.makeUnsafe(value);

/** The row's `status` is DB-check-constrained to the vocabulary; decoded, never cast. A row outside the vocabulary
 * is an unavailable read, never a guessed value. */
const toRevision = (row: DeclarationRow): Effect.Effect<BuyerVatStatusRevision, PersistenceUnavailable> => {
  if (!Schema.is(BuyerVatStatusSourceSchema)(row.source)) {
    return Effect.fail(unavailable());
  }
  const { source } = row;
  const validFrom = instantOf(row.validFrom);
  const recordedAt = DateTime.makeUnsafe(row.recordedAt);
  if (row.kind === 'WITHDRAWN') {
    return Effect.succeed({ kind: 'WITHDRAWN', recordedAt, revision: row.revision, source });
  }
  if (row.kind !== 'DECLARED' || validFrom === undefined) {
    return Effect.fail(unavailable());
  }
  return decodeStatus(row.status).pipe(
    Effect.map((status): BuyerVatStatusRevision => ({
      kind: 'DECLARED',
      recordedAt,
      revision: row.revision,
      source,
      status,
      validFrom,
      validTo: instantOf(row.validTo),
    })),
    Effect.mapError(unavailable),
  );
};

const toHistoryRow = (row: DeclarationRow): Effect.Effect<BuyerVatStatusHistoryRow, PersistenceUnavailable> =>
  toRevision(row).pipe(
    Effect.map((revision) => ({
      declaredBy: row.actorPrincipalId,
      evidenceNoteRef: row.evidenceNoteRef,
      kind: revision.kind,
      recordedAt: revision.recordedAt,
      revision: row.revision,
      source: revision.source,
      status: revision.kind === 'DECLARED' ? revision.status : undefined,
      validFrom: revision.kind === 'DECLARED' ? revision.validFrom : undefined,
      validTo: revision.kind === 'DECLARED' ? revision.validTo : undefined,
    })),
  );

/** The stored fields of one intent: a declaration states its status and validity, a withdrawal states none. */
const intentFields = (input: DeclareBuyerVatStatusPayload) =>
  Match.value(input).pipe(
    Match.tag('declare', ({ status, validFrom, validTo }) => ({
      kind: 'DECLARED' as const,
      status,
      validFrom: DateTime.toDateUtc(validFrom),
      validTo: validTo === undefined ? null : DateTime.toDateUtc(validTo),
    })),
    Match.tag('withdraw', () => ({ kind: 'WITHDRAWN' as const, status: null, validFrom: null, validTo: null })),
    Match.exhaustive,
  );

const intentFingerprint = (input: DeclareBuyerVatStatusPayload): string => {
  const fields = intentFields(input);
  return taxMeaningFingerprint({
    counterpartyRef: input.counterpartyRef,
    evidenceNoteRef: input.evidenceNoteRef,
    expectedCurrentRevision: input.expectedCurrentRevision,
    intent: fields.kind,
    status: fields.status,
    validFrom: fields.validFrom === null ? null : DateTime.formatIso(DateTime.makeUnsafe(fields.validFrom)),
    validTo: fields.validTo === null ? null : DateTime.formatIso(DateTime.makeUnsafe(fields.validTo)),
  });
};

/** What the timeline rule evaluates: the intent without its attribution. */
const timelineIntentOf = (input: DeclareBuyerVatStatusPayload): BuyerVatStatusIntent =>
  Match.value(input).pipe(
    Match.tag('declare', ({ expectedCurrentRevision, validFrom, validTo }) => ({
      action: 'declare' as const,
      expectedCurrentRevision,
      validFrom,
      validTo,
    })),
    Match.tag('withdraw', ({ expectedCurrentRevision }) => ({ action: 'withdraw' as const, expectedCurrentRevision })),
    Match.exhaustive,
  );

const recorded = (row: DeclarationRow, created: boolean): BuyerVatStatusDeclarationOutcome => ({
  audit: {
    changed: created,
    meaningFingerprint: row.intentFingerprint,
    resourceId: row.taxBuyerVatStatusDeclarationId,
    resourceType: DECLARATION_RESOURCE_TYPE,
  },
  result: {
    _tag: 'RECORDED',
    created,
    declarationRef: buyerVatStatusDeclarationRef(row.tenantId, row.taxBuyerVatStatusDeclarationId),
    revision: row.revision,
  },
});

/** A typed rejection; nothing is stored. The audit names the seller the rejection is about, like the seller regime. */
const rejected = (
  reason: Extract<DeclareBuyerVatStatusResult, { readonly _tag: 'DECLARATION_REJECTED' }>['reason'],
  fingerprint: string,
  legalEntityId: string,
): BuyerVatStatusDeclarationOutcome => ({
  audit: {
    changed: false,
    meaningFingerprint: fingerprint,
    resourceId: legalEntityId,
    resourceType: DECLARATION_RESOURCE_TYPE,
  },
  result: { _tag: 'DECLARATION_REJECTED', reason },
});

const buyerVatImportRefusal = Effect.fn('Tax.buyerVatImportRefusal')(function* checkSource(
  payload: ImportBuyerVatStatusPayload,
  input: GovernedInvocation,
) {
  const handovers = yield* buyerVatStatusSourceHandovers(input.tenantId);
  const now = DateTime.makeUnsafe(input.operationTime);
  const active = handovers.findLast(({ since }) => DateTime.isLessThanOrEqualTo(since, now));
  if (
    active?.source !== 'ERP_VIA_SYMMY' ||
    active.issuerId !== payload.issuerId ||
    active.sourceNamespace !== payload.sourceNamespace ||
    active.routeId !== payload.routeId
  ) {
    return 'SOURCE_NOT_AUTHORITATIVE';
  }
  if (DateTime.isLessThan(payload.observedAt, active.since) || DateTime.isGreaterThan(payload.observedAt, now)) {
    return 'OUTSIDE_SOURCE_PERIOD';
  }
  return null;
});

export const buyerVatStatusDeclarationsForScope = (
  transaction: ScopedTransaction,
  scope: OperationalScope,
): BuyerVatStatusDeclarations => {
  const { tenantId } = scope;
  const legalEntityId = scope.legalEntityId ?? '';

  const byInvocation = (input: GovernedInvocation) =>
    query(
      transaction
        .select()
        .from(taxBuyerVatStatusDeclarations)
        .where(
          and(
            eq(taxBuyerVatStatusDeclarations.tenantId, input.tenantId),
            eq(taxBuyerVatStatusDeclarations.idempotencyKey, input.actionInvocationId),
          ),
        )
        .limit(1),
    );

  /** Every revision of one Counterparty of the trusted Selling Legal Entity, never another Counterparty's. */
  const revisionsOf = (counterpartyRef: string): Effect.Effect<readonly DeclarationRow[], PersistenceUnavailable> =>
    legalEntityId === ''
      ? Effect.succeed([])
      : query(
          transaction
            .select()
            .from(taxBuyerVatStatusDeclarations)
            .where(
              and(
                eq(taxBuyerVatStatusDeclarations.tenantId, tenantId),
                eq(taxBuyerVatStatusDeclarations.legalEntityId, legalEntityId),
                eq(taxBuyerVatStatusDeclarations.counterpartyRef, counterpartyRef),
              ),
            ),
        );

  const insert = Effect.fn('buyerVatStatusDeclaration.insert')(function* insertDeclaration(
    input: Invocation<DeclareBuyerVatStatusPayload>,
    fingerprint: string,
    revision: number,
  ) {
    const inserted = yield* mutation(
      transaction
        .insert(taxBuyerVatStatusDeclarations)
        .values({
          actionInvocationId: input.actionInvocationId,
          actorPrincipalId: input.actorPrincipalId,
          counterpartyRef: input.counterpartyRef,
          evidenceNoteRef: input.evidenceNoteRef,
          idempotencyKey: input.actionInvocationId,
          intentFingerprint: fingerprint,
          legalEntityId: input.legalEntityId,
          recordedAt: input.operationTime,
          revision,
          tenantId: input.tenantId,
          ...intentFields(input),
        })
        .returning(),
    );
    if ('kind' in inserted) {
      return inserted;
    }
    const [row] = inserted;
    return row === undefined ? yield* unavailable() : recorded(row, true);
  });

  const declare: BuyerVatStatusDeclarations['declare'] = Effect.fn('buyerVatStatusDeclaration.declare')(
    function* declareEffect(input) {
      if (!trustedInvocation(scope, input, [])) {
        return yield* unavailable();
      }
      const fingerprint = intentFingerprint(input);
      const [byInvocationRow] = yield* byInvocation(input);
      if (byInvocationRow !== undefined) {
        // A Core-invocation replay must carry the identical attribution and intent (#955 G).
        const matches =
          byInvocationRow.actorPrincipalId === input.actorPrincipalId &&
          byInvocationRow.legalEntityId === input.legalEntityId &&
          byInvocationRow.idempotencyKey === input.actionInvocationId &&
          byInvocationRow.intentFingerprint === fingerprint;
        return matches ? recorded(byInvocationRow, false) : conflict('IDEMPOTENCY_REUSED');
      }
      // Serializes every declare for this Counterparty so the CAS basis and the history rule cannot race.
      yield* lockTaxScopeKey(transaction, input, `BUYER_VAT_STATUS_DECLARATION:${input.counterpartyRef}`, 'exclusive');
      // The configured source authority and the history under the lock; one transaction serves one statement at a time.
      const { handovers, revisions } = yield* Effect.all(
        {
          handovers: buyerVatStatusSourceHandovers(input.tenantId),
          revisions: revisionsOf(input.counterpartyRef).pipe(
            Effect.flatMap((rows) => Effect.forEach(rows, toRevision, { concurrency: 1 })),
          ),
        },
        { concurrency: 1 },
      );
      const evaluation = evaluateBuyerVatStatusIntent({
        handovers,
        intent: timelineIntentOf(input),
        operationTime: DateTime.makeUnsafe(input.operationTime),
        revisions,
      });
      return yield* Match.value(evaluation).pipe(
        Match.when({ verdict: 'STALE_BASIS' }, () => Effect.succeed(staleBasis)),
        Match.when({ verdict: 'REJECTED' }, ({ reason }) =>
          Effect.succeed(rejected(reason, fingerprint, input.legalEntityId)),
        ),
        Match.when({ verdict: 'ACCEPTED' }, ({ revision }) => insert(input, fingerprint, revision)),
        Match.exhaustive,
      );
    },
  );

  const importStatus: BuyerVatStatusDeclarations['importStatus'] = Effect.fn('buyerVatStatusDeclaration.importStatus')(
    function* importStatusEffect(payload, input) {
      if (!trustedInvocation(scope, input, []) || input.actorPrincipalId !== scope.principalId) {
        return yield* unavailable();
      }
      const {
        counterpartyRef,
        issuerId,
        observedAt,
        routeId,
        sourceEffectId,
        sourceNamespace,
        sourceRecordId,
        sourceRevision,
        vatPayer,
      } = payload;
      const meaningFingerprint = taxMeaningFingerprint({ ...payload, observedAt: DateTime.formatIso(observedAt) });
      const refuse = (reason: string) => ({
        audit: {
          changed: false,
          meaningFingerprint,
          resourceId: input.legalEntityId,
          resourceType: DECLARATION_RESOURCE_TYPE,
        },
        result: { _tag: 'DECLARATION_REJECTED' as const, reason },
      });
      const success = (row: DeclarationRow, created: boolean) => ({
        audit: recorded(row, created).audit,
        result: {
          _tag: 'RECORDED' as const,
          created,
          revision: row.revision,
          sourceEffectSettlement: { changed: created, key: sourceEffectId },
        },
      });
      yield* lockTaxScopeKey(transaction, input, `BUYER_VAT_STATUS_DECLARATION:${counterpartyRef}`, 'exclusive');
      const [existing] = yield* byInvocation(input);
      if (existing !== undefined) {
        return existing.source === 'ERP_VIA_SYMMY' &&
          existing.legalEntityId === input.legalEntityId &&
          existing.actorPrincipalId === input.actorPrincipalId &&
          existing.intentFingerprint === meaningFingerprint
          ? success(existing, false)
          : conflict('IDEMPOTENCY_REUSED');
      }
      const rejection = yield* buyerVatImportRefusal(payload, input);
      if (rejection !== null) {
        return refuse(rejection);
      }
      const rows = yield* revisionsOf(counterpartyRef);
      if (
        rows.some(
          (row) =>
            row.source === 'ERP_VIA_SYMMY' &&
            (row.evidenceNoteRef === sourceEffectId ||
              (row.issuerId === issuerId &&
                row.sourceNamespace === sourceNamespace &&
                row.routeId === routeId &&
                row.sourceRecordId === sourceRecordId &&
                row.sourceRevision === sourceRevision)),
        )
      ) {
        return refuse('DUPLICATE_RECEIPT');
      }
      if (
        rows.some(
          (row) =>
            row.source === 'ERP_VIA_SYMMY' &&
            row.validFrom !== null &&
            row.validFrom.getTime() >= DateTime.toEpochMillis(observedAt),
        )
      ) {
        return refuse('STALE_RECEIPT');
      }
      if (!rows.toSorted((a, b) => a.revision - b.revision).every((row, index) => row.revision === index + 1)) {
        return refuse('CONFLICTING');
      }
      const inserted = yield* mutation(
        transaction
          .insert(taxBuyerVatStatusDeclarations)
          .values({
            actionInvocationId: input.actionInvocationId,
            actorPrincipalId: input.actorPrincipalId,
            counterpartyRef,
            evidenceNoteRef: sourceEffectId,
            idempotencyKey: input.actionInvocationId,
            intentFingerprint: meaningFingerprint,
            issuerId,
            kind: 'DECLARED',
            legalEntityId,
            recordedAt: input.operationTime,
            revision: rows.length + 1,
            routeId,
            source: 'ERP_VIA_SYMMY',
            sourceNamespace,
            sourceRecordId,
            sourceRevision,
            status: vatPayer ? 'VAT_PAYER' : 'NON_PAYER',
            tenantId,
            validFrom: DateTime.toDateUtc(observedAt),
          })
          .returning(),
      );
      if ('kind' in inserted) {
        return inserted;
      }
      const [row] = inserted;
      return row === undefined ? yield* unavailable() : success(row, true);
    },
  );

  const statusAt: BuyerVatStatusDeclarations['statusAt'] = Effect.fn('buyerVatStatusDeclaration.statusAt')(
    function* statusAtEffect(counterpartyRef, instant) {
      const { handovers, revisions } = yield* Effect.all(
        {
          handovers: buyerVatStatusSourceHandovers(tenantId),
          revisions: revisionsOf(counterpartyRef).pipe(
            Effect.flatMap((rows) => Effect.forEach(rows, toRevision, { concurrency: 1 })),
          ),
        },
        { concurrency: 1 },
      );
      return buyerVatStatusAt(revisions, instant, handovers);
    },
  );

  const history: BuyerVatStatusDeclarations['history'] = Effect.fn('buyerVatStatusDeclaration.history')(
    function* historyEffect(counterpartyRef) {
      const rows = yield* revisionsOf(counterpartyRef);
      return yield* Effect.forEach(
        rows.toSorted((left, right) => left.revision - right.revision),
        toHistoryRow,
        { concurrency: 1 },
      );
    },
  );

  return Object.freeze({ declare, history, importStatus, statusAt });
};

export const buyerVatStatusDeclarationServiceFactory = (transaction: ScopedTransaction, scope: OperationalScope) =>
  Effect.succeed(buyerVatStatusDeclarationsForScope(transaction, scope));
