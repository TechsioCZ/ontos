import { Schema } from 'effect';
import type { Effect } from 'effect';

import type { AccessDecision } from '../access/decision/contract.ts';
import type { GateInput } from '../access/enforcement/contract.ts';
import type { PreparedLinkedMediaImage } from '../media/media-image-store.ts';
import type { OperationalScope } from '../operations/context.ts';
import type { ActionCollectorError, ActionCoreError, ActionTransactionError } from './errors.ts';
import type { OperationContextUnavailable } from '../operations/errors.ts';
import type { ScopedTransactionExecutor } from '../db/scoped-transaction.ts';
import type {
  DataAccessEventInput,
  DeclaredDomainEvent,
  DomainEventContractMap,
  DomainEventReference,
  OutboxMessage,
  OutboxCompletionDeclaration,
} from './events.ts';
import {
  decodedStringBrand,
  nonEmptyString,
  TargetModuleKeySchema,
  TargetResourceIdSchema,
  transportIdentifier,
} from './string-schemas.ts';

const committedActionDomainRejection: unique symbol = Symbol('@app/core-runtime/actions/committed-domain-rejection');

class CommittedActionDomainRejectionStorage<DomainError extends { readonly _tag: string }> {
  readonly [committedActionDomainRejection] = true;
  readonly #domainError: DomainError;

  constructor(domainError: DomainError) {
    this.#domainError = domainError;
    Object.freeze(this);
  }

  static domainError<DomainError extends { readonly _tag: string }>(
    rejection: CommittedActionDomainRejectionStorage<DomainError>,
  ): DomainError {
    return rejection.#domainError;
  }
}

/**
 * Opaque successful handler value requesting that Core commit the Action transaction and then
 * raise the enclosed declared domain error to the caller.
 */
export type CommittedActionDomainRejection<DomainError extends { readonly _tag: string }> =
  CommittedActionDomainRejectionStorage<DomainError>;

export const commitActionThenReject = <DomainError extends { readonly _tag: string }>(
  domainError: DomainError,
): CommittedActionDomainRejection<DomainError> => new CommittedActionDomainRejectionStorage(domainError);

/** Internal Core runtime schema for the opaque committed-domain-rejection value. */
export const CommittedActionDomainRejectionSchema = Schema.instanceOf(CommittedActionDomainRejectionStorage);

/** Internal Core runtime accessor. The public package root intentionally does not export it. */
export const getCommittedActionDomainError = <DomainError extends { readonly _tag: string }>(
  rejection: CommittedActionDomainRejection<DomainError>,
): DomainError => CommittedActionDomainRejectionStorage.domainError(rejection);

export { TrustedPrincipalContextSchema } from './principal-context.ts';
export type { TrustedPrincipalContext } from './principal-context.ts';

const CorrelationIdSchema = decodedStringBrand(transportIdentifier, 'CorrelationId');
const IdempotencyKeySchema = decodedStringBrand(nonEmptyString, 'IdempotencyKey');
/** A mandate is only a lookup handle; possession never confers execution authority. */
const MandateIdSchema = decodedStringBrand(Schema.String.check(Schema.isUUID()), 'MandateId');
const TraceIdSchema = decodedStringBrand(transportIdentifier, 'TraceId');

export const ActionTransportMetadataSchema = Schema.Struct({
  correlationId: CorrelationIdSchema,
  idempotencyKey: Schema.optionalKey(IdempotencyKeySchema),
  /** Explicitly request approval; ordinary NEEDS_APPROVAL never creates a proposal. */
  intent: Schema.optionalKey(Schema.Literal('propose')),
  mandateId: Schema.optionalKey(MandateIdSchema),
  targetModuleKey: Schema.optionalKey(TargetModuleKeySchema),
  targetResourceId: Schema.optionalKey(TargetResourceIdSchema),
  targetResourceType: Schema.optionalKey(nonEmptyString),
  traceId: Schema.optionalKey(TraceIdSchema),
}).check(
  Schema.makeFilter((transport) =>
    transport.intent === 'propose' && transport.mandateId !== undefined
      ? [{ issue: 'A proposal intent cannot carry an execution mandate', path: ['mandateId'] }]
      : [],
  ),
);

export type ActionTransportMetadata = Schema.Schema.Type<typeof ActionTransportMetadataSchema>;

export interface ActionCollectorMethods<DomainEvents extends DomainEventContractMap> {
  readonly addDomainEvent: (
    event: DeclaredDomainEvent<DomainEvents>,
  ) => Effect.Effect<DomainEventReference, ActionCollectorError>;
  readonly addOutboxMessage: (
    domainEvent: DomainEventReference,
    message: OutboxMessage,
    completion?: OutboxCompletionDeclaration,
  ) => Effect.Effect<void, ActionCollectorError>;
  readonly recordAuditEvidence: (
    evidence: Readonly<Record<string, Schema.Schema.Type<typeof Schema.Json>>>,
  ) => Effect.Effect<void, ActionCollectorError>;
  readonly recordDataAccess: (event: DataAccessEventInput) => Effect.Effect<void, ActionCollectorError>;
}

/**
 * The access gate as an owner may ask it about its own request from inside its own transaction (O75). The runtime
 * supplies the request's scope and transaction instant: a handler names only the capability and the record, so it can
 * neither ask for another principal nor move its transaction to another scope.
 */
export type ActionOwnAccessQuestion = (
  question: Pick<GateInput, 'carrier' | 'legalEntityScope' | 'target'>,
) => Effect.Effect<AccessDecision>;

export interface ActionHandlerContext<
  DomainEvents extends DomainEventContractMap,
  Services = Readonly<Record<string, never>>,
> extends ActionCollectorMethods<DomainEvents> {
  readonly actionInvocationId: string;
  /**
   * Run by a handler that found, under its locks, that this invocation leaves all shown data as it was: the commit then
   * sends no live change. Every other commit is announced. Absent outside the Action runtime.
   */
  readonly changedNothingShown?: Effect.Effect<void>;
  /** The exact approved release rechecked by this owner's transaction before handler entry. */
  readonly compositionRevision: string;
  /** Absent where the runtime binds no gate; an owner that needs the gate fails closed. */
  readonly decideOwnAccess?: ActionOwnAccessQuestion;
  readonly scope: OperationalScope;
  readonly services: Services;
}

/** A short, composition-admitted SQL snapshot transaction. Never return transaction-bound services. */
export type ActionOwnerTransaction = <Value, Failure, Requirements>(
  use: (transaction: ScopedTransactionExecutor) => Effect.Effect<Value, Failure, Requirements>,
) => Effect.Effect<Value, Failure | ActionTransactionError | OperationContextUnavailable, Requirements>;

/** Invocation-local preparation runs after authorization and before the business transaction. */
export interface ActionServicePreparationContext {
  readonly actionInvocationId: string;
  /** Only the original mandate may adopt its verified proposal image. */
  readonly approvedImage?: { readonly mediaAssetId: string; readonly prepared: PreparedLinkedMediaImage };
  /** Before staging private image objects, require the current gate and owner overlay in a short
   * guarded snapshot. Absent outside the runtime: an upload must fail closed. Never permits a link. */
  readonly authorizeMediaStage?: Effect.Effect<void, ActionCoreError>;
  readonly compositionRevision: string;
  readonly scope: OperationalScope;
  readonly transaction: ActionOwnerTransaction;
}
