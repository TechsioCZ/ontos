import { Effect, Option, Schema } from 'effect';
import type { DateTime } from 'effect';
import type { AcceptedPurchase } from '../../shared/domain/accepted-purchase.ts';
import type { OrderRef } from '../../shared/resources/order.ts';

interface AcceptedRecord {
  readonly acceptedAt: DateTime.Utc;
  readonly bundle: { readonly purchase: AcceptedPurchase };
  readonly orderNumber: string;
  readonly orderRef: OrderRef;
}

type Subject = { readonly legalEntityId: string; readonly profileId: string; readonly tenantId: string } & (
  | { readonly kind: 'RETAIL' }
  | { readonly counterpartyId: string; readonly kind: 'COUNTERPARTY' }
);
const HistoryView = Schema.Literals(['LIST', 'ARCHIVE', 'DETAIL_AUTHORIZATION', 'DETAIL', 'REPEAT']);
type View = typeof HistoryView.Type;

interface Candidate {
  readonly acceptedAt: DateTime.Utc;
  readonly orderRef: OrderRef;
  readonly subject: Subject;
  readonly submittedByPrincipalId: string;
}

/** D43 supplies the current binding/access, permission, privacy and evaluated
 * visibility result for this exact principal, record and view. Restricted
 * records require an explicit grant covering the entire requested projection. */
type Authorize<E, R> = (request: Candidate & { readonly principalId: string; readonly view: View }) => Effect.Effect<
  | { readonly outcome: 'DENIED' | 'INDETERMINATE' | 'MISSING' | 'CUSTOMER_HIDDEN' }
  | {
      readonly evidenceRef: string;
      readonly observedAt: DateTime.Utc;
      readonly outcome: 'VISIBLE';
      readonly scope: 'RETAIL' | 'OWN_ORDERS' | 'ALL_COUNTERPARTY_ORDERS';
      readonly sourceRevision: string;
      readonly state: 'CUSTOMER_VISIBLE' | 'CUSTOMER_RESTRICTED';
    },
  E,
  R
>;

const intent = (line: AcceptedPurchase['lines'][number]) => {
  const ref = (type: string, resourceId: string) => ({
    moduleId: 'commerce.catalog',
    resourceId,
    resourceType: `commerce.catalog.${type}`,
    tenantId: line.product.tenantId,
  });
  const revision = (type: string, source: { readonly id: string; readonly revision: number }) => ({
    revision: String(source.revision),
    sourceRef: ref(type, source.id),
  });
  const [first] = line.configuration;
  const contentRevision = line.packageOption && revision('package-definition', line.packageOption.content);
  return {
    catalogSelection: {
      configuration:
        first === undefined
          ? { kind: 'NONE' as const }
          : {
              definitionRevision: revision('configuration-definition', first.definition),
              kind: 'CONFIGURED' as const,
              value: Object.fromEntries(
                line.configuration.map(({ choiceKey, unit, value }) => [
                  choiceKey,
                  unit === undefined ? value : { unit, value },
                ]),
              ),
            },
      productRef: ref('product', line.product.id),
      variantRef: ref('variant', line.variant.id),
      ...(line.packageOption &&
        contentRevision && {
          packageOption: {
            contentRevision,
            packageOptionRef: ref('package-option', line.packageOption.option.id),
          },
        }),
      ...(line.set === undefined
        ? { variantKind: 'ATOMIC' as const }
        : { setCompositionRevision: revision('set-composition', line.set.composition), variantKind: 'SET' as const }),
    },
    requestedQuantity: {
      unitRef: ref('unit', line.unit),
      value: line.quantity,
      ...(contentRevision && { packageContentBasis: contentRevision }),
    },
    sourceLineRef: line.lineId,
  };
};

/** Internal projection over scoped, validated v2 records in owner order.
 * Owner failures stay in the Effect error channel, including on list reads. */
export const orderCustomerHistory = <E, R>(
  records: readonly AcceptedRecord[],
  subject: Subject,
  principalId: string,
  authorize: Authorize<E, R>,
) => {
  const allowed = Effect.fn('Order.historyCandidate')(function* allowed(record: AcceptedRecord, view: View) {
    const {
      acceptedAt,
      bundle: { purchase },
      orderRef,
    } = record;
    const { buyer } = purchase;
    if (
      buyer.kind === 'GUEST' ||
      orderRef.tenantId !== subject.tenantId ||
      purchase.tenantId !== subject.tenantId ||
      purchase.legalEntityId !== subject.legalEntityId ||
      buyer.profileId !== subject.profileId ||
      buyer.kind !== subject.kind ||
      (buyer.kind === 'COUNTERPARTY' &&
        (subject.kind !== 'COUNTERPARTY' || buyer.counterpartyId !== subject.counterpartyId))
    ) {
      return Option.none<CandidateWithEvidence>();
    }
    const candidate = { acceptedAt, orderRef, subject, submittedByPrincipalId: buyer.principalId };
    const decision = yield* authorize({ ...candidate, principalId, view });
    if (
      decision.outcome !== 'VISIBLE' ||
      (buyer.kind === 'RETAIL'
        ? decision.scope !== 'RETAIL'
        : decision.scope !== 'ALL_COUNTERPARTY_ORDERS' &&
          (decision.scope !== 'OWN_ORDERS' || principalId !== buyer.principalId))
    ) {
      return Option.none<CandidateWithEvidence>();
    }
    const { evidenceRef, observedAt, sourceRevision } = decision;
    return Option.some({
      ...candidate,
      evidenceRef,
      freshness: { observedAt, sourceRevision, status: 'CURRENT' as const },
    });
  });
  const lookup = Effect.fn('Order.historyLookup')(function* lookup<A>(
    ref: OrderRef,
    view: 'DETAIL_AUTHORIZATION' | 'DETAIL' | 'REPEAT',
    project: (candidate: CandidateWithEvidence, record: AcceptedRecord) => A,
  ) {
    const record = records.find(
      (item) => item.orderRef.resourceId === ref.resourceId && item.orderRef.tenantId === ref.tenantId,
    );
    const missing = { outcome: 'NOT_FOUND' } as const;
    if (record === undefined) {
      return missing;
    }
    if (view === 'DETAIL' && Option.isNone(yield* allowed(record, 'DETAIL_AUTHORIZATION'))) {
      return missing;
    }
    const candidate = yield* allowed(record, view);
    if (Option.isNone(candidate)) {
      return missing;
    }
    return { outcome: 'FOUND', value: project(candidate.value, record) } as const;
  });
  const list = Effect.fn('Order.historyList')(function* list(view: 'LIST' | 'ARCHIVE', offset: number, limit: number) {
    const rows = yield* Effect.forEach(
      records,
      (record) =>
        allowed(record, view).pipe(
          Effect.map(Option.map((candidate) => ({ ...candidate, displayLabel: record.orderNumber }))),
        ),
      { concurrency: 1 },
    );
    const visible = rows.flatMap(Option.toArray);
    return { count: visible.length, items: visible.slice(offset, offset + limit) };
  });
  return {
    getCustomerFacingDetail: (ref: OrderRef) =>
      lookup(ref, 'DETAIL', (candidate, record) => ({ ...candidate, displayLabel: record.orderNumber })),
    getForHistoryDetailAuthorization: (ref: OrderRef) => lookup(ref, 'DETAIL_AUTHORIZATION', (candidate) => candidate),
    getForRepeat: (ref: OrderRef) =>
      lookup(ref, 'REPEAT', (candidate, record) => ({
        ...candidate,
        displayLabel: record.orderNumber,
        lines: record.bundle.purchase.lines.map(intent),
      })),
    list,
  };
};

interface CandidateWithEvidence extends Candidate {
  readonly evidenceRef: string;
  readonly freshness: {
    readonly observedAt: DateTime.Utc;
    readonly sourceRevision: string;
    readonly status: 'CURRENT';
  };
}
