import type { ActionHandlerContext, DomainEventContractMap, OperationalScope } from '@app/core-runtime';
import { trustedNow } from '@app/core-runtime';
import { BigDecimal, DateTime, Effect, Option } from 'effect';
import type {
  OpenCartReplacement,
  RepeatCartResult,
  RepeatCounterpartyOrderPayload,
  RepeatOrderActionResult,
  RepeatRetailOrderPayload,
} from '../../shared/domain/history-action-contracts.ts';
import {
  HistoryActionUnavailable,
  RepeatOrderConflict,
  RepeatOrderNoRepeatableLines,
} from '../../shared/domain/history-action-errors.ts';
import type { HistoryActionOwnerPorts } from '../../shared/domain/history-action-ports.ts';
import {
  repeatCartResult,
  RepeatCartOwner,
  unavailableHistoryActionOwnerPorts,
} from '../../shared/domain/history-action-ports.ts';
import type { HistoryOwnerUnavailable } from '../../shared/domain/history-errors.ts';
import { prepareRepeatOrder } from '../../shared/domain/history-composition.ts';
import type { RepeatOrderPreparationResult } from '../../shared/domain/history-contracts.ts';
import type { CustomerHistoryPorts } from '../../shared/domain/history-ports.ts';
import { CustomerHistoryPortsService, unavailableCustomerHistoryPorts } from '../../shared/domain/history-ports.ts';
import type { CustomerHistorySubject, HistoricalRecordRef } from '../../shared/domain/record-visibility-contracts.ts';
import { customerHistoryPortsForOperation } from '../history-production-services.ts';
import type { ProfileScopedRoutineInvoker } from '../persistence/profile-persistence.ts';

type HistoryActionContext = Pick<
  ActionHandlerContext<DomainEventContractMap, HistoryActionServices>,
  'actionInvocationId' | 'recordAuditEvidence' | 'recordDataAccess' | 'scope' | 'services'
>;
const moduleKey = 'commerce.customer-context' as const;
const cartModuleKey = 'commerce.cart' as const;
const cartResourceType = 'commerce.cart.cart' as const;

export interface HistoryActionServices {
  readonly history: CustomerHistoryPorts;
  readonly now: Effect.Effect<string>;
  readonly owners: HistoryActionOwnerPorts;
}

type RepeatCartCreation = Effect.Success<ReturnType<HistoryActionOwnerPorts['carts']['createFromHistoricalIntent']>>;
type CreatedRepeatCart = Exclude<RepeatCartCreation, { readonly outcome: 'CONFLICT' | 'NOTHING_INSERTED' }>;

/** Production service loader; the API host provides live or explicit fail-closed owner Layers. */
export const loadHistoryActionServices = Effect.fn('HistoryActions.loadHistoryActionServices')(function* loadServices(
  transaction: ProfileScopedRoutineInvoker,
  scope: OperationalScope,
) {
  const history = yield* Effect.serviceOption(CustomerHistoryPortsService);
  const carts = yield* Effect.serviceOption(RepeatCartOwner);
  const unavailableOwners = unavailableHistoryActionOwnerPorts();
  return {
    history: yield* customerHistoryPortsForOperation(
      Option.getOrElse(history, unavailableCustomerHistoryPorts),
      transaction,
      scope,
    ),
    now: trustedNow.pipe(Effect.orDie, Effect.map(DateTime.formatIso)),
    owners: {
      carts: Option.getOrElse(carts, () => unavailableOwners.carts),
    },
  } satisfies HistoryActionServices;
});

const ownerUnavailable = (error: HistoryOwnerUnavailable) =>
  new HistoryActionUnavailable({
    code: 'history_action_unavailable',
    ownerModuleId: error.ownerModuleId,
    reason: 'A required historical record owner is temporarily unavailable',
  });

const assertTrustedTenant = (tenantId: string, refs: readonly { readonly tenantId: string }[]) => {
  if (refs.some((ref) => ref.tenantId !== tenantId)) {
    return new RepeatOrderConflict({
      code: 'repeat_order_conflict',
      reason: 'The source Order and customer context must belong to the trusted Tenant',
    });
  }
  return Effect.void;
};

/** The Cart to replace is a Cart of the trusted Tenant and of the Cart owner, never a reference to anything else. */
const assertTrustedReplacement = (tenantId: string, replacement: OpenCartReplacement | undefined) => {
  if (
    replacement !== undefined &&
    (replacement.cartRef.tenantId !== tenantId ||
      replacement.cartRef.moduleId !== cartModuleKey ||
      replacement.cartRef.resourceType !== cartResourceType)
  ) {
    return new RepeatOrderConflict({
      code: 'repeat_order_conflict',
      reason: 'The Cart to replace must be a Cart of the trusted Tenant',
    });
  }
  return Effect.void;
};

const recordRepeatEvidence = Effect.fn('HistoryActionSupport.recordRepeatEvidence')(function* recordEvidence(
  context: HistoryActionContext,
  input: {
    readonly actionKind: 'REPEAT_COUNTERPARTY_ORDER' | 'REPEAT_RETAIL_ORDER';
    readonly result: RepeatOrderActionResult;
  },
) {
  yield* context.recordDataAccess({
    accessKind: 'read',
    queryHash: `repeat-source:${input.result.sourceOrderRef.moduleId}:${input.result.sourceOrderRef.resourceId}`,
    resultCount: 1,
    servingModuleKey: moduleKey,
    targetModuleKey: input.result.sourceOrderRef.moduleId,
    targetResourceId: input.result.sourceOrderRef.resourceId,
    targetResourceType: input.result.sourceOrderRef.resourceType,
  });
  yield* context.recordAuditEvidence({
    actionKind: input.actionKind,
    lineCount: input.result.lines.length,
    outcome: input.result.outcome,
    sourceOwnerModuleId: input.result.sourceOrderRef.moduleId,
    targetResourceId: input.result.cartRef.resourceId,
  });
});

const hasRepeatableLines = (prepared: RepeatOrderPreparationResult): boolean =>
  prepared.outcome !== 'NO_REPEATABLE_LINES' && prepared.lines.some((line) => line.status === 'REPEATABLE');

/**
 * A rule outage is not an absence: when nothing is repeatable and a line was skipped only because its Current rule
 * could not be read, the customer is told the check is unavailable, never that nothing can be repeated.
 */
const noRepeatableBecauseRuleUnavailable = (prepared: RepeatOrderPreparationResult): boolean =>
  prepared.lines.some((line) => line.status === 'SKIPPED' && line.reason === 'CURRENT_RULE_UNAVAILABLE');

/** The identity of the deliberate repeat: the one the public request carries, else the Action invocation that ran it. */
const repeatIdentityOf = (
  repeat: Pick<RepeatRetailOrderPayload, 'repeatPurchaseIntentId'>,
  actionInvocationId: string,
): string => repeat.repeatPurchaseIntentId ?? actionInvocationId;

const repeatCartCreationInput = (
  prepared: RepeatOrderPreparationResult,
  storefrontId: string,
  subject: CustomerHistorySubject,
  actionInvocationId: string,
  replaceOpenCart: OpenCartReplacement | undefined,
  repeat: Pick<RepeatRetailOrderPayload, 'cartResult' | 'repeatPurchaseIntentId'>,
) => {
  const input: Parameters<HistoryActionOwnerPorts['carts']['createFromHistoricalIntent']>[0] & {
    cartResult?: RepeatCartResult;
    replaceOpenCart?: OpenCartReplacement;
  } = {
    actionInvocationId,
    lines: prepared.lines,
    repeatPurchaseIntentId: repeatIdentityOf(repeat, actionInvocationId),
    sourceOrderRef: prepared.sourceOrderRef,
    storefrontId,
    subject,
  };
  if (replaceOpenCart !== undefined) {
    input.replaceOpenCart = replaceOpenCart;
  }
  if (repeat.cartResult !== undefined) {
    input.cartResult = repeat.cartResult;
  }
  return input;
};

const sameRecordRef = (left: HistoricalRecordRef, right: HistoricalRecordRef): boolean =>
  left.moduleId === right.moduleId &&
  left.resourceId === right.resourceId &&
  left.resourceType === right.resourceType &&
  left.tenantId === right.tenantId;

const sameHistorySubject = (left: CustomerHistorySubject, right: CustomerHistorySubject): boolean =>
  left.kind === right.kind &&
  sameRecordRef(left.profileRef, right.profileRef) &&
  (left.kind !== 'COUNTERPARTY' ||
    (right.kind === 'COUNTERPARTY' && sameRecordRef(left.counterpartyRef, right.counterpartyRef)));

const hasTrustedRepeatCartRef = (
  created: CreatedRepeatCart,
  prepared: RepeatOrderPreparationResult,
  subject: CustomerHistorySubject,
  tenantId: string,
  repeatPurchaseIntentId: string,
): boolean =>
  created.cartRef.tenantId === tenantId &&
  created.cartRef.tenantId === prepared.sourceOrderRef.tenantId &&
  created.cartRef.tenantId === subject.profileRef.tenantId &&
  created.cartRef.moduleId === cartModuleKey &&
  created.cartRef.resourceType === cartResourceType &&
  created.repeatPurchaseIntentId === repeatPurchaseIntentId &&
  sameRecordRef(created.sourceOrderRef, prepared.sourceOrderRef) &&
  sameHistorySubject(created.subject, subject);

const sameDecimal = (left: string, right: string): boolean =>
  Option.match(Option.all([BigDecimal.fromString(left), BigDecimal.fromString(right)]), {
    onNone: () => false,
    onSome: ([first, second]) => BigDecimal.equals(first, second),
  });

/** Whether two Units are of one owner, type and Tenant. */
const sameUnitFamily = (left: HistoricalRecordRef, right: HistoricalRecordRef): boolean =>
  left.tenantId === right.tenantId && left.moduleId === right.moduleId && left.resourceType === right.resourceType;

/**
 * A changed line is admitted only with the Catalog Quantity Normalization's own evidence: the quantity requested is the
 * historical one, in its Unit, as an exact decimal, and a different quantity results in a Unit of the same owner and
 * type. Nothing else may change a repeated line.
 *
 * Limit: the evidence is what the Cart owner states. It carries no reference to the Normalization rule, so Customer
 * Context cannot check the resulting quantity against the Catalog; that needs a Normalization reference in the Cart
 * owner's answer and is recorded as a boundary gap, not decided here.
 */
const isEvidencedChange = (
  cartLine: Extract<CreatedRepeatCart['lines'][number], { readonly outcome: 'CHANGED' }>,
  prepared: Extract<RepeatOrderPreparationResult['lines'][number], { readonly status: 'REPEATABLE' }>,
): boolean =>
  sameDecimal(cartLine.requestedQuantity.amount, prepared.requestedQuantity.value) &&
  sameRecordRef(cartLine.requestedQuantity.unitRef, prepared.requestedQuantity.unitRef) &&
  sameUnitFamily(cartLine.resultingQuantity.unitRef, prepared.requestedQuantity.unitRef) &&
  BigDecimal.fromString(cartLine.resultingQuantity.amount).pipe(Option.isSome) &&
  !sameDecimal(cartLine.resultingQuantity.amount, cartLine.requestedQuantity.amount);

/** The Cart the owner closed is exactly the one the customer confirmed (same Cart, same revision), or none was asked. */
const closedTheConfirmedCart = (created: CreatedRepeatCart, confirmed: OpenCartReplacement | undefined): boolean => {
  const { closedCart } = created;
  if (confirmed === undefined) {
    return closedCart === undefined;
  }
  return (
    closedCart !== undefined &&
    sameRecordRef(closedCart.cartRef, confirmed.cartRef) &&
    closedCart.revision === confirmed.revision
  );
};

const hasCompleteRepeatCartLines = (created: CreatedRepeatCart, prepared: RepeatOrderPreparationResult): boolean => {
  const expectedLineRefs = prepared.lines.map((line) => line.sourceLineRef).toSorted();
  const actualLineRefs = created.lines.map((line) => line.sourceLineRef).toSorted();
  return (
    actualLineRefs.length === expectedLineRefs.length &&
    actualLineRefs.every((lineRef, index) => lineRef === expectedLineRefs[index]) &&
    new Set(actualLineRefs).size === actualLineRefs.length &&
    prepared.lines.every((line) => {
      const cartLine = created.lines.find((candidate) => candidate.sourceLineRef === line.sourceLineRef);
      if (cartLine === undefined) {
        return false;
      }
      if (cartLine.outcome === 'CHANGED') {
        return line.status === 'REPEATABLE' && isEvidencedChange(cartLine, line);
      }
      return line.status === 'REPEATABLE' || cartLine.outcome === 'SKIPPED';
    })
  );
};

const createRepeatCart = Effect.fn('HistoryActions.createRepeatCart')(function* create(
  prepared: RepeatOrderPreparationResult,
  storefrontId: string,
  subject: CustomerHistorySubject,
  context: HistoryActionContext,
  replaceOpenCart: OpenCartReplacement | undefined,
  repeat: Pick<RepeatRetailOrderPayload, 'cartResult' | 'repeatPurchaseIntentId'>,
) {
  if (!hasRepeatableLines(prepared)) {
    if (noRepeatableBecauseRuleUnavailable(prepared)) {
      return yield* new HistoryActionUnavailable({
        code: 'history_action_unavailable',
        ownerModuleId: moduleKey,
        reason: 'A Current rule for a historical line cannot be read, so nothing can be repeated yet',
      });
    }
    return yield* new RepeatOrderNoRepeatableLines({
      code: 'repeat_order_no_repeatable_lines',
      reason: 'Current Cart and Catalog rules rejected every historical line',
    });
  }
  const created = yield* context.services.owners.carts.createFromHistoricalIntent(
    repeatCartCreationInput(prepared, storefrontId, subject, context.actionInvocationId, replaceOpenCart, repeat),
  );
  if (created.outcome === 'CONFLICT') {
    return yield* new RepeatOrderConflict({
      code: 'repeat_order_conflict',
      reason: 'The idempotency key is already bound to different repeat intent',
    });
  }
  if (created.outcome === 'NOTHING_INSERTED') {
    return yield* new RepeatOrderNoRepeatableLines({
      code: 'repeat_order_no_repeatable_lines',
      reason: 'The Cart owner inserted no historical line: no Cart was created and no OPEN Cart was closed',
    });
  }
  if (
    !hasTrustedRepeatCartRef(
      created,
      prepared,
      subject,
      context.scope.tenantId,
      repeatIdentityOf(repeat, context.actionInvocationId),
    )
  ) {
    return yield* new HistoryActionUnavailable({
      code: 'history_action_unavailable',
      ownerModuleId: cartModuleKey,
      reason: 'Cart owner returned a ResourceRef outside the trusted Cart and Tenant binding',
    });
  }
  if (!closedTheConfirmedCart(created, replaceOpenCart)) {
    return yield* new HistoryActionUnavailable({
      code: 'history_action_unavailable',
      ownerModuleId: cartModuleKey,
      reason: 'Cart owner closed a Cart other than the exact one the customer confirmed replacing',
    });
  }
  if (!hasCompleteRepeatCartLines(created, prepared)) {
    return yield* new HistoryActionUnavailable({
      code: 'history_action_unavailable',
      ownerModuleId: cartModuleKey,
      reason: 'Cart owner did not return one outcome for every historical source line',
    });
  }
  // A Cart reported as made with no inserted line contradicts itself: nothing is believed of that answer.
  if (!created.lines.some((line) => line.outcome === 'ADDED' || line.outcome === 'CHANGED')) {
    return yield* new HistoryActionUnavailable({
      code: 'history_action_unavailable',
      ownerModuleId: cartModuleKey,
      reason: 'Cart owner reported a Cart made without any inserted historical line',
    });
  }
  return repeatCartResult(prepared.sourceOrderRef, created);
});

export const handleRepeatRetailOrder = Effect.fn('HistoryActions.handleRepeatRetailOrder')(function* repeatRetail(
  payload: RepeatRetailOrderPayload,
  context: HistoryActionContext,
) {
  yield* assertTrustedTenant(context.scope.tenantId, [payload.profileRef, payload.sourceOrderRef]);
  yield* assertTrustedReplacement(context.scope.tenantId, payload.replaceOpenCart);
  // The new Cart belongs to the Storefront the verified request came through; no Storefront means no Cart scope.
  const { trustedStorefrontId } = context.scope;
  if (trustedStorefrontId === undefined) {
    return yield* new RepeatOrderConflict({
      code: 'repeat_order_conflict',
      reason: 'A repeat purchase needs the trusted Storefront of the Cart it prepares',
    });
  }
  const now = yield* context.services.now;
  const prepared = yield* prepareRepeatOrder(context.services.history, {
    now,
    orderRef: payload.sourceOrderRef,
    principalId: context.scope.principalId,
    subject: { kind: 'RETAIL_PROFILE', profileRef: payload.profileRef },
  }).pipe(Effect.catchTag('HistoryOwnerUnavailable', (error) => error.pipe(ownerUnavailable, Effect.fail)));
  const result = yield* createRepeatCart(
    prepared,
    trustedStorefrontId,
    { kind: 'RETAIL_PROFILE', profileRef: payload.profileRef },
    context,
    payload.replaceOpenCart,
    payload,
  );
  yield* recordRepeatEvidence(context, { actionKind: 'REPEAT_RETAIL_ORDER', result });
  return result;
});

export const handleRepeatCounterpartyOrder = Effect.fn('HistoryActions.handleRepeatCounterpartyOrder')(
  function* repeatCounterparty(payload: RepeatCounterpartyOrderPayload, context: HistoryActionContext) {
    yield* assertTrustedTenant(context.scope.tenantId, [
      payload.counterpartyRef,
      payload.profileRef,
      payload.sourceOrderRef,
    ]);
    yield* assertTrustedReplacement(context.scope.tenantId, payload.replaceOpenCart);
    if (context.scope.trustedStorefrontId === undefined || context.scope.trustedStorefrontId !== payload.storefrontId) {
      return yield* new RepeatOrderConflict({
        code: 'repeat_order_conflict',
        reason: 'The requested Storefront does not match trusted gateway scope',
      });
    }
    const association = yield* context.services.history.counterpartyProfiles
      .current({ counterpartyRef: payload.counterpartyRef, profileRef: payload.profileRef })
      .pipe(Effect.catchTag('HistoryOwnerUnavailable', (error) => error.pipe(ownerUnavailable, Effect.fail)));
    if (association === 'INDETERMINATE') {
      return yield* new HistoryActionUnavailable({
        code: 'history_action_unavailable',
        ownerModuleId: moduleKey,
        reason: 'The Counterparty purchasing-profile association is indeterminate',
      });
    }
    if (association === 'ABSENT') {
      return yield* new RepeatOrderConflict({
        code: 'repeat_order_conflict',
        reason: 'The Counterparty is not currently associated with the purchasing profile',
      });
    }
    const now = yield* context.services.now;
    const prepared = yield* prepareRepeatOrder(context.services.history, {
      now,
      orderRef: payload.sourceOrderRef,
      principalId: context.scope.principalId,
      subject: {
        counterpartyRef: payload.counterpartyRef,
        kind: 'COUNTERPARTY',
        profileRef: payload.profileRef,
      },
    }).pipe(Effect.catchTag('HistoryOwnerUnavailable', (error) => error.pipe(ownerUnavailable, Effect.fail)));
    const result = yield* createRepeatCart(
      prepared,
      payload.storefrontId,
      { counterpartyRef: payload.counterpartyRef, kind: 'COUNTERPARTY', profileRef: payload.profileRef },
      context,
      payload.replaceOpenCart,
      payload,
    );
    yield* recordRepeatEvidence(context, { actionKind: 'REPEAT_COUNTERPARTY_ORDER', result });
    return result;
  },
);
