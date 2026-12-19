import { OperationContextUnavailable, TrustedPrincipalContextSchema } from '@app/core-runtime';
import type {
  ActionHandlerContext,
  ActionServiceFactory,
  ActionServicePreflight,
  ActionServicePreparationContext,
} from '@app/core-runtime';
import { DateTime, Effect, Predicate, Schema } from 'effect';
import { MerchandisePermissionDenied } from '../../shared/actions/apply-command.ts';
import type { MerchandiseCommandPayload } from '../../shared/actions/apply-command.ts';
import { AKROS_LEGAL_ENTITY_ID } from '../../shared/actions/command-guard.ts';
import { billingVies } from '../services/billing-vies.ts';
import { merchandiseStaffTarget } from '../services/merchandise-staff-index.service.ts';
import { persistenceService, prepareCommandTax, prepareMerchandiseCommand } from '../services/persistence.service.ts';

export const domainEvents = {} as const;

type Services = Effect.Success<ReturnType<typeof persistenceService>>;
/** What the handler and its permission preflight need from the Action host. */
type Requirements = Effect.Services<ReturnType<typeof prepareMerchandiseCommand>>;
export const handleApplyCommand = Effect.fn('Merchandise.handleApplyCommand')(function* handleApplyCommand(
  payload: MerchandiseCommandPayload,
  context: ActionHandlerContext<typeof domainEvents, Services>,
) {
  // A demo reset replaces the company: every record before it is withdrawn or written again after it.
  const reset = Predicate.isTagged(payload.command, 'ResetDemoData');
  const before = reset ? yield* context.services.staffIds : undefined;
  const result = yield* context.services.apply(payload.command, payload.expectedRevision, context.actionInvocationId);
  const after = reset ? yield* context.services.staffIds : merchandiseStaffTarget(payload.command, result.entityIds);
  yield* context.services.writeStaffEntries(
    before === undefined
      ? after
      : {
          orderIds: [...before.orderIds, ...after.orderIds],
          productIds: [...before.productIds, ...after.productIds],
        },
  );
  return result;
});

const samePrincipal = Schema.toEquivalence(TrustedPrincipalContextSchema);
const PREPARED_GRANTS_TTL_MS = 30_000;

/** Core has admitted the exact narrow Action. Keep the decoded command bound to this invocation and transaction. */
export const prepareApplyCommandServices = Effect.fn('Merchandise.prepareApplyCommandServices')(
  function* prepareApplyCommandServices(payload: MerchandiseCommandPayload, context: ActionServicePreparationContext) {
    if (Predicate.isTagged(payload.command, 'ResetDemoData') && context.scope.legalEntityId !== AKROS_LEGAL_ENTITY_ID) {
      return yield* new MerchandisePermissionDenied({
        code: 'merchandise_permission_denied',
        reason: 'Demo reset is available only in its original demo company',
      });
    }
    const preparedAt = yield* DateTime.now;
    yield* prepareMerchandiseCommand(payload.command, context.scope);
    const { command } = payload;
    const vies =
      Predicate.isTagged(command, 'PlaceStorefrontOrder') &&
      command.dryRun !== true &&
      command.billingCompany?.dic !== undefined
        ? yield* billingVies(command.billingCompany.dic, context.scope)
        : undefined;
    const tax = yield* prepareCommandTax(payload.command, context.scope, context.transaction);
    const factory: ActionServiceFactory<Services, Requirements> = Effect.fn('Merchandise.revalidatePreparedGrants')(
      function* revalidatePreparedGrants(transaction, scope, compositionRevision) {
        const age = DateTime.toEpochMillis(yield* DateTime.now) - DateTime.toEpochMillis(preparedAt);
        if (
          age < 0 ||
          age >= PREPARED_GRANTS_TTL_MS ||
          !samePrincipal(scope, context.scope) ||
          scope.tenantId !== context.scope.tenantId ||
          scope.legalEntityId !== context.scope.legalEntityId ||
          scope.correlationId !== context.scope.correlationId ||
          compositionRevision !== context.compositionRevision
        ) {
          return yield* new OperationContextUnavailable({
            code: 'operation_context_unavailable',
            reason: 'Prepared merchandise permissions expired or belong to another operation',
          });
        }
        return yield* persistenceService(transaction, {
          prepared: { actionInvocationId: context.actionInvocationId, payload, tax, vies },
          scope,
        });
      },
    );
    return factory;
  },
) satisfies ActionServicePreflight<
  MerchandiseCommandPayload,
  Services,
  MerchandisePermissionDenied | Effect.Error<ReturnType<typeof prepareMerchandiseCommand>>,
  Requirements
>;
