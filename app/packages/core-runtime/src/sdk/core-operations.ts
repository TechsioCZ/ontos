/**
 * `@app/core-runtime/sdk/core`: Core's own operations, referenced exactly like a vertical's. A module
 * calls them through the same `call`, covered by a requirement in its own manifest whose
 * `provider.moduleId` is the Core module (such a requirement declares no `callers`). Core runs them
 * in-process with the execution's own principal, under each operation's own access decision and field
 * groups.
 *
 * Schemas and data only, never a server registration: the read that answers each operation lives with
 * its domain and uses these schemas, and Core pairs the two in `coreOperationRegistrations`
 * (`modules/module-operation-execution.ts`).
 */
import { Schema } from 'effect';

import { AssetCurrentRequestSchema, AssetCurrentResponseSchema } from '../media/current-contract.ts';
import { AssetPublicUseRequestSchema, AssetPublicUseResponseSchema } from '../media/public-use-contract.ts';
import { LegalEntityRefSchema } from '../resources/legal-entity.ts';
import { CoreOperationRouteSchema, ModuleOperationRouteSchema } from './index.ts';
import type { CallSchema, OperationProvider, OperationRef } from './index.ts';

const coreOperation = <RequestSchema extends CallSchema, ResponseSchema extends CallSchema>(input: {
  readonly provider: OperationProvider;
  readonly request: RequestSchema;
  readonly response: ResponseSchema;
}): OperationRef<RequestSchema, ResponseSchema> =>
  Object.freeze({
    kind: 'read' as const,
    provider: Object.freeze({ ...input.provider }),
    request: input.request,
    response: input.response,
    route: CoreOperationRouteSchema.make({}),
  });

/**
 * A Core operation the SHELL HOST serves to modules over the module route (#1443 P2): its answer needs a credential
 * (the object store) that stays in the one deployment that holds it, so a consuming module host never runs it. It
 * is reached like a vertical's operation (delegated assertion of the requester, one Shell receiver); only the
 * route and the provider app differ, and `isShellHostedCoreProvider` names the closed set.
 */
const shellHostedOperation = <RequestSchema extends CallSchema, ResponseSchema extends CallSchema>(input: {
  readonly path: `/${string}`;
  readonly provider: OperationProvider;
  readonly request: RequestSchema;
  readonly response: ResponseSchema;
}): OperationRef<RequestSchema, ResponseSchema> =>
  Object.freeze({
    kind: 'read' as const,
    provider: Object.freeze({ ...input.provider }),
    request: input.request,
    response: input.response,
    route: ModuleOperationRouteSchema.make({ path: input.path }),
  });

/** The Shell deployment's topology app id: the audience of every Shell-hosted Core operation. */
export const SHELL_HOST_APP_ID = 'shell-super-app';

export const LegalEntityDetailRequestSchema = Schema.Struct({ legalEntityRef: LegalEntityRefSchema });
export const LegalEntityDetailResponseSchema = Schema.Struct({
  legalEntityRef: LegalEntityRefSchema,
  // Governed by the personal-data field group (O17, O84): a caller without the field grant receives
  // the identity and status without the sole-trader name.
  legalName: Schema.optionalKey(Schema.String),
  status: Schema.Literals(['active', 'suspended', 'archived']),
  /** What the company does, shown on Home; absent when the company provides no text. */
  welcome: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(400))),
});

/**
 * The country a Legal Entity is registered in, as an ISO 3166-1 alpha-2 code (#1958, #907-Q12): the one fact TAX takes
 * of the Selling Legal Entity as its tax place. It carries nothing else of the entity.
 */
export const LegalEntityRegistrationCountryRequestSchema = Schema.Struct({ legalEntityRef: LegalEntityRefSchema });
export const LegalEntityRegistrationCountryResponseSchema = Schema.Struct({
  legalEntityRef: LegalEntityRefSchema,
  registrationCountry: Schema.String.check(Schema.isPattern(/^[A-Z]{2}$/u)),
  /** Core's revision of the entity row the country was read from: the evidence reference of the place. */
  revision: Schema.String.check(Schema.isMinLength(1)),
});

/**
 * What Core's Outbox is doing with one delivery, in the published vocabulary of the delivery-state Read:
 * - WAITING: due now and not yet claimed by its worker;
 * - DEFERRED: waiting for a later retry or for the wake its worker asked for (`nextAttemptAt`);
 * - IN_PROGRESS: claimed by its worker;
 * - DEAD: its retries are spent; only an operator redrive or release moves it;
 * - COMPLETED: its worker finished it;
 * - RELEASED: an operator released it without running it again.
 */
export const OutboxDeliveryStateSchema = Schema.Literals([
  'WAITING',
  'DEFERRED',
  'IN_PROGRESS',
  'DEAD',
  'COMPLETED',
  'RELEASED',
]);
export type OutboxDeliveryState = typeof OutboxDeliveryStateSchema.Type;

/** The most subjects one delivery-state Read names, and the most deliveries one page answers. */
export const OUTBOX_DELIVERY_STATE_MAX_SUBJECTS = 50;
export const OUTBOX_DELIVERY_STATE_MAX_PAGE_SIZE = 100;

const OutboxSubjectResourceTypeSchema = Schema.String.check(
  Schema.isMaxLength(160),
  Schema.isPattern(/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/u),
);
/** The caller's own identity of one subject, as its domain event names it. */
export const OutboxSubjectResourceIdSchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(200),
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u),
).pipe(Schema.brand('OutboxSubjectResourceId'));
export const OutboxDeliveryIdSchema = Schema.String.check(Schema.isUUID()).pipe(Schema.brand('OutboxDeliveryId'));
export const OutboxMessageIdSchema = Schema.String.check(Schema.isUUID()).pipe(Schema.brand('OutboxMessageId'));
export const OutboxWorkerKeySchema = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)).pipe(
  Schema.brand('OutboxWorkerKey'),
);

/** Where the next page of a delivery-state Read starts: after this delivery, in the order the Read answers. */
export const OutboxDeliveryStateCursorSchema = Schema.Struct({
  enqueuedAt: Schema.DateTimeUtcFromString,
  outboxDeliveryId: OutboxDeliveryIdSchema,
});

/**
 * The delivery-state Read (#1660, #1672): the calling module's OWN Outbox deliveries of its OWN subjects of one
 * resource type, in the caller's Tenant. The caller names the subjects it already holds (at most
 * `OUTBOX_DELIVERY_STATE_MAX_SUBJECTS`), so a page is found through the subject index; `states` narrows it, and `cursor`
 * continues a page that holds more deliveries than `limit`. There is no form without named subjects: reading a whole type's
 * backlog needs a supporting index first. The module is never part of the request: Core binds the calling module (see
 * `coreOperations.outboxDeliveryState`).
 */
export const OutboxDeliveryStateRequestSchema = Schema.Struct({
  cursor: Schema.optionalKey(OutboxDeliveryStateCursorSchema),
  limit: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ maximum: OUTBOX_DELIVERY_STATE_MAX_PAGE_SIZE, minimum: 1 })),
  ),
  states: Schema.optionalKey(
    Schema.Array(OutboxDeliveryStateSchema).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(OutboxDeliveryStateSchema.literals.length),
    ),
  ),
  subjectResourceIds: Schema.Array(OutboxSubjectResourceIdSchema).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(OUTBOX_DELIVERY_STATE_MAX_SUBJECTS),
  ),
  subjectResourceType: OutboxSubjectResourceTypeSchema,
});

/**
 * One delivery, as facts only: which subject and which of the caller's workers, the state, how often it was tried and
 * since when. Never the payload, never the topic's data and never an error text.
 */
export const OutboxDeliveryFactSchema = Schema.Struct({
  attemptsCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** When the message was put in the Outbox: the age of the delivery. */
  enqueuedAt: Schema.DateTimeUtcFromString,
  /** When a WAITING or DEFERRED delivery may next be claimed. */
  nextAttemptAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
  /** The message and worker an operator names to redrive or release a DEAD delivery. */
  outboxDeliveryId: OutboxDeliveryIdSchema,
  outboxMessageId: OutboxMessageIdSchema,
  state: OutboxDeliveryStateSchema,
  /** When the delivery last changed. */
  stateSince: Schema.DateTimeUtcFromString,
  subjectResourceId: OutboxSubjectResourceIdSchema,
  topic: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  workerKey: OutboxWorkerKeySchema,
});
export type OutboxDeliveryFact = typeof OutboxDeliveryFactSchema.Type;

/** Oldest first; `nextCursor` is present exactly when more deliveries match. */
export const OutboxDeliveryStateResponseSchema = Schema.Struct({
  deliveries: Schema.Array(OutboxDeliveryFactSchema),
  nextCursor: Schema.optionalKey(OutboxDeliveryStateCursorSchema),
});

export const coreOperations = Object.freeze({
  /** Current V1 of Media Assets for a consumer's assignments (#1443): one entry per requested owner-qualified ref. */
  assetCurrent: shellHostedOperation({
    path: '/core/operations/asset-current',
    provider: { entrypointKey: 'core.media.api.asset-current', moduleId: 'core.media', schemaVersion: '1' },
    request: AssetCurrentRequestSchema,
    response: AssetCurrentResponseSchema,
  }),
  /** Which of a consumer's Media Assets the Tenant has published for anyone (D27): one entry per requested ref. */
  assetPublicUse: coreOperation({
    provider: { entrypointKey: 'core.media.api.asset-public-use', moduleId: 'core.media', schemaVersion: '1' },
    request: AssetPublicUseRequestSchema,
    response: AssetPublicUseResponseSchema,
  }),
  legalEntityDetail: coreOperation({
    provider: { entrypointKey: 'core.identity.api.legal-entity-detail', moduleId: 'core.identity', schemaVersion: '1' },
    request: LegalEntityDetailRequestSchema,
    response: LegalEntityDetailResponseSchema,
  }),
  legalEntityRegistrationCountry: coreOperation({
    provider: {
      entrypointKey: 'core.identity.api.legal-entity-registration-country',
      moduleId: 'core.identity',
      schemaVersion: '1',
    },
    request: LegalEntityRegistrationCountryRequestSchema,
    response: LegalEntityRegistrationCountryResponseSchema,
  }),
  /**
   * The state of the calling module's own Outbox deliveries (#1660, #1672). Core answers it in-process only and binds
   * the module of the calling operation itself, so a module reads nothing of another module or Tenant.
   */
  outboxDeliveryState: coreOperation({
    provider: { entrypointKey: 'core.outbox.api.delivery-state', moduleId: 'core.outbox', schemaVersion: '1' },
    request: OutboxDeliveryStateRequestSchema,
    response: OutboxDeliveryStateResponseSchema,
  }),
});

/** Every Core operation the Shell host serves to modules over the module route; all others run in-process. */
export const shellHostedCoreOperations = Object.freeze([coreOperations.assetCurrent]);
