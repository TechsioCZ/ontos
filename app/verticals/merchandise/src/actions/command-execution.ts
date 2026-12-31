import { OperationContextUnavailable, TrustedPrincipalContextSchema, preparedFactsChanged } from '@app/core-runtime';
import type {
  ActionHandlerContext,
  ActionServiceFactory,
  ActionServicePreflight,
  ActionServicePreparationContext,
  ActionTenantLockPreparation,
} from '@app/core-runtime';
import { DateTime, Effect, Option, Predicate, Schema } from 'effect';
import { MerchandisePermissionDenied } from '../../shared/actions/apply-command.ts';
import type { MerchandiseCommandPayload } from '../../shared/actions/apply-command.ts';
import { AKROS_LEGAL_ENTITY_ID } from '../../shared/actions/command-guard.ts';
import { billingVies } from '../services/billing-vies.ts';
import { merchandiseStaffTarget } from '../services/merchandise-staff-index.service.ts';
import { prepareProductImage } from '../services/product-media.ts';
import { lockUnchangedHead } from '../services/merchandise-store.ts';
import {
  isSourceImport,
  persistenceService,
  planSourceImport,
  prepareCommandTax,
  prepareMerchandiseCommand,
} from '../services/persistence.service.ts';
import type { SourceImportPlan } from '../services/persistence.service.ts';

export const domainEvents = {} as const;

type Services = Effect.Success<ReturnType<typeof persistenceService>>;
/** What the handler and its permission preflight need from the Action host. */
type Requirements = Effect.Services<ReturnType<typeof prepareMerchandiseCommand>>;
const isUnchangedUpsert = Schema.is(
  Schema.Struct({ sourceUpsert: Schema.Struct({ outcome: Schema.Literal('UNCHANGED') }) }),
);
export const handleApplyCommand = Effect.fn('Merchandise.handleApplyCommand')(function* handleApplyCommand(
  payload: MerchandiseCommandPayload,
  context: ActionHandlerContext<typeof domainEvents, Services>,
) {
  // A demo reset replaces the company: every record before it is withdrawn or written again after it.
  const reset = Predicate.isTagged(payload.command, 'ResetDemoData');
  const before = reset ? yield* context.services.staffIds : undefined;
  const result = yield* context.services.apply(payload.command, payload.expectedRevision, context.actionInvocationId);
  // A source upsert that changed nothing left every entry as the write that last changed the record wrote it.
  const changedIds = isUnchangedUpsert(result) ? [] : result.entityIds;
  const after = reset ? yield* context.services.staffIds : merchandiseStaffTarget(payload.command, changedIds);
  yield* context.services.writeStaffEntries(
    before === undefined
      ? after
      : {
          orderIds: [...before.orderIds, ...after.orderIds],
          productIds: [...before.productIds, ...after.productIds],
        },
  );
  // A repeated ERP copy: open Back Office pages have nothing to load again.
  if (context.services.importWritesNothing && context.changedNothingShown !== undefined) {
    yield* context.changedNothingShown;
  }
  return result;
});

const samePrincipal = Schema.toEquivalence(TrustedPrincipalContextSchema);
const PREPARED_GRANTS_TTL_MS = 30_000;

const catalogUnavailable = (cause: unknown) =>
  Object.defineProperty(
    new OperationContextUnavailable({
      code: 'operation_context_unavailable',
      reason: 'The catalog could not be read for this import',
    }),
    'cause',
    { enumerable: false, value: cause },
  );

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
    const image =
      Predicate.isTagged(command, 'ChangeProductImages') &&
      (Predicate.isTagged(command.change, 'Stage') || Predicate.isTagged(command.change, 'Upload'))
        ? yield* prepareProductImage(context, command.change, {
            expectedRevision: payload.expectedRevision,
            expectedUpdatedAt: command.expectedUpdatedAt,
            productId: command.id,
          })
        : undefined;
    const services = Effect.fn('Merchandise.revalidatePreparedGrants')(function* revalidatePreparedGrants(
      plan: SourceImportPlan | undefined,
      ...[transaction, scope, compositionRevision]: Parameters<ActionServiceFactory<Services, Requirements>>
    ) {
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
      const { legalEntityId, tenantId } = scope;
      if (
        plan !== undefined &&
        (legalEntityId === undefined ||
          !(yield* lockUnchangedHead(transaction, { legalEntityId, tenantId }, plan.rowVersion).pipe(
            Effect.mapError(catalogUnavailable),
          )))
      ) {
        return yield* preparedFactsChanged();
      }
      const prepared = { actionInvocationId: context.actionInvocationId, image, payload, tax, vies };
      return yield* persistenceService(transaction, {
        prepared: plan === undefined ? prepared : { ...prepared, plan },
        scope,
      });
    });
    const beforeTenantLock: ActionTenantLockPreparation<Services, Requirements> = Effect.fn(
      'Merchandise.planBeforeTenantLock',
    )(function* planBeforeTenantLock(reader, scope) {
      const { actionInvocationId } = context;
      const plan = yield* planSourceImport(reader, scope, { actionInvocationId, payload, tax }).pipe(
        Effect.mapError(catalogUnavailable),
      );
      return (...input: Parameters<ActionServiceFactory<Services, Requirements>>) =>
        services(Option.getOrUndefined(plan), ...input);
    });
    const factory: ActionServiceFactory<Services, Requirements> = Object.assign(
      (...input: Parameters<ActionServiceFactory<Services, Requirements>>) => services(undefined, ...input),
      // Imports alone plan ahead, whoever sends them, a person too. Every other command goes straight to the lock.
      isSourceImport(command) ? { beforeTenantLock } : {},
    );
    return factory;
  },
) satisfies ActionServicePreflight<
  MerchandiseCommandPayload,
  Services,
  | MerchandisePermissionDenied
  | Effect.Error<ReturnType<typeof prepareMerchandiseCommand>>
  | Effect.Error<ReturnType<typeof prepareProductImage>>,
  Requirements
>;
