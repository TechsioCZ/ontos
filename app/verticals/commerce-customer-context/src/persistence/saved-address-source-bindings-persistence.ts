import {
  defineScopedRoutine,
  OperationContextUnavailable,
  ReadHandlerNotFound,
  ReadHandlerUnavailable,
  ReadPermissionDenied,
  requireModuleOperation,
} from '@app/core-runtime';
import type { ReadServiceFactory } from '@app/core-runtime';
import { Effect, Schema } from 'effect';
import { SavedAddressSourceBindingsResponseSchema } from '@app/commerce-customer-context-contracts/saved-address-source-bindings';
import type {
  SavedAddressSourceBinding,
  SavedAddressSourceBindingsRequest,
  SavedAddressSourceBindingsResponse,
} from '@app/commerce-customer-context-contracts/saved-address-source-bindings';
import { CommerceSourceProcessingEligibility } from '../integrations/source-processing-eligibility.ts';

const PRIVACY_REQUIREMENT = 'commerce.customer-context.requirement.saved-address-source-bindings-privacy';
/** A profile holds few source addresses, and each in-flight Privacy check borrows one more pool connection. */
const PRIVACY_CONCURRENCY = 4;

const bindingsRoutine = defineScopedRoutine({
  name: 'read_saved_address_source_bindings',
  ownerModuleKey: 'commerce.customer-context',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'jsonb' },
  ],
  resultSchema: Schema.Struct({ outcome: Schema.String, result: Schema.Unknown }),
  routineKey: 'saved-address-source.bindings-read',
  schema: 'commerce_customer_context',
});
const storedBindingsSchema = Schema.Struct({
  addresses: SavedAddressSourceBindingsResponseSchema.members[0].fields.addresses,
});

const unavailable = (cause?: unknown) =>
  Object.defineProperty(
    new ReadHandlerUnavailable({
      code: 'read_handler_unavailable',
      reason: 'Current source Saved Addresses are unavailable',
    }),
    'cause',
    { value: cause },
  );

export interface SavedAddressSourceBindingsReadServices {
  readonly readBindings: (
    input: SavedAddressSourceBindingsRequest,
  ) => Effect.Effect<
    SavedAddressSourceBindingsResponse,
    ReadHandlerNotFound | ReadHandlerUnavailable | ReadPermissionDenied
  >;
}

export const savedAddressSourceBindingsReadServices: ReadServiceFactory<
  SavedAddressSourceBindingsReadServices,
  CommerceSourceProcessingEligibility
> = Effect.fn('SavedAddressSourceBindingsRead.services')(function* bindingsServices(transaction, scope) {
  const privacy = yield* CommerceSourceProcessingEligibility;
  if (scope.legalEntityId === undefined) {
    return yield* new OperationContextUnavailable({
      code: 'operation_context_unavailable',
      reason: 'Source Saved Address reads require a trusted Legal Entity',
    });
  }
  const checkPrivacy = (input: SavedAddressSourceBindingsRequest, binding: SavedAddressSourceBinding) =>
    privacy.check(
      scope,
      {
        operation: 'saved-address-source.current',
        source: {
          issuer: input.issuer,
          namespace: input.namespace,
          occurrenceId: input.occurrenceId,
          recordId: binding.recordId,
          recordType: input.recordType,
          routeRef: input.route.id,
        },
        target: {
          kind: input.profile.kind === 'RETAIL' ? 'RETAIL_CUSTOMER_PROFILE' : 'COUNTERPARTY_PURCHASING_PROFILE',
          resourceId: input.profile.profileRef.resourceId,
        },
      },
      PRIVACY_REQUIREMENT,
    );
  return {
    readBindings: Effect.fn('SavedAddressSourceBindingsRead.read')(function* readBindings(
      input: SavedAddressSourceBindingsRequest,
    ) {
      const [row] = yield* transaction
        .invoke(bindingsRoutine, [scope.principalId, input])
        .pipe(Effect.mapError(unavailable));
      if (row?.outcome === 'SOURCE_AUTHORITY_DENIED') {
        return yield* new ReadPermissionDenied({
          code: 'read_permission_denied',
          reason: 'Current source authority does not admit this Saved Address read',
        });
      }
      if (row?.outcome === 'NOT_FOUND') {
        return yield* new ReadHandlerNotFound({
          code: 'read_handler_not_found',
          reason: 'The profile is unavailable in the trusted scope',
        });
      }
      if (row?.outcome !== 'AVAILABLE') {
        return yield* unavailable();
      }
      const { addresses } = yield* Schema.decodeUnknownEffect(storedBindingsSchema, { onExcessProperty: 'error' })(
        row.result,
      ).pipe(Effect.mapError(unavailable));
      yield* requireModuleOperation(PRIVACY_REQUIREMENT).pipe(Effect.mapError(unavailable));
      return yield* Effect.forEach(addresses, (binding) => checkPrivacy(input, binding), {
        concurrency: PRIVACY_CONCURRENCY,
        discard: true,
      }).pipe(
        Effect.as({ _tag: 'AVAILABLE' as const, addresses }),
        Effect.catch((error) =>
          error.code === 'DENIED' ? Effect.succeed({ _tag: 'REFUSED' as const }) : error.pipe(unavailable, Effect.fail),
        ),
      );
    }),
  };
});
