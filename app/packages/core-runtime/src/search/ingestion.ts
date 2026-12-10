import { Context, Effect, Layer, Option, Schema } from 'effect';
import type { OutboxWorkerHandlerContext } from '../outbox/definition.ts';
import { isVerifiedOutboxWorkerHandlerContext } from '../outbox/definition.ts';

import { CoreSearchIngestionRegistry } from './ingestion-registry.ts';
import {
  CoreSearchModuleIdSchema,
  CoreSearchProjectionInvalid,
  CoreSearchProjectionMutationSchema,
  CoreSearchProjectionMutationIdentitySchema,
  CoreSearchProjectionStore,
  validateCoreSearchProjectionWorkerContext,
} from './projection.ts';
import type { CoreSearchProjectionStoreService } from './projection.ts';

const PARTY_REGISTRY_MODULE_KEY = 'party.registry' as const;
const tenantIdSchema = Schema.String.check(Schema.isUUID()).pipe(Schema.brand('TenantId'));
type UnparsedCoreSearchIngestionObservation = typeof Schema.Unknown.Type;
type CoreSearchProjectionMutationSink = Pick<CoreSearchProjectionStoreService, 'apply' | 'applyChange' | 'invalidate'>;

export const CORE_SEARCH_PARTY_LIFECYCLE_TOPICS = [
  'party.registry.party-created.v1',
  'party.registry.party-updated.v1',
  'party.registry.party-archived.v1',
  'party.registry.party-unarchived.v1',
  'party.registry.party-fact-corrected.v1',
  'party.registry.official-identifier-added.v1',
  'party.registry.official-identifier-updated.v1',
  'party.registry.official-identifier-ended.v1',
  'party.registry.contact-point-added.v1',
  'party.registry.contact-point-updated.v1',
  'party.registry.contact-point-ended.v1',
  'party.registry.counterparty-created.v1',
  'party.registry.counterparty-role-added.v1',
  'party.registry.counterparty-role-ended.v1',
  'party.registry.search-rebuild-requested.v1',
] as const;
export type CoreSearchPartyLifecycleTopic = (typeof CORE_SEARCH_PARTY_LIFECYCLE_TOPICS)[number];

export const CORE_SEARCH_PARTY_PROJECTOR_WORKER_KEYS = [
  'party.registry.project-party-created-to-search',
  'party.registry.project-party-updated-to-search',
  'party.registry.project-party-archived-to-search',
  'party.registry.project-party-unarchived-to-search',
  'party.registry.project-party-fact-corrected-to-search',
  'party.registry.project-official-identifier-added-to-search',
  'party.registry.project-official-identifier-updated-to-search',
  'party.registry.project-official-identifier-ended-to-search',
  'party.registry.project-contact-point-added-to-search',
  'party.registry.project-contact-point-updated-to-search',
  'party.registry.project-contact-point-ended-to-search',
  'party.registry.project-counterparty-created-to-search',
  'party.registry.project-counterparty-role-added-to-search',
  'party.registry.project-counterparty-role-ended-to-search',
  'party.registry.rebuild-search',
] as const;
export type CoreSearchPartyProjectorWorkerKey = (typeof CORE_SEARCH_PARTY_PROJECTOR_WORKER_KEYS)[number];

const registrationKeySchema = Schema.String.check(
  Schema.isMinLength(3),
  Schema.isMaxLength(200),
  Schema.isPattern(/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/u),
).pipe(Schema.brand('CoreSearchIngestionKey'));
const topicSchema = registrationKeySchema;
const workerKeySchema = registrationKeySchema.pipe(Schema.brand('CoreSearchWorkerKey'));
const versionSchema = Schema.String.check(Schema.isPattern(/^[1-9]\d*$/u));

export const CoreSearchIngestionObservationSchema = Schema.Struct({
  consumerModuleKey: CoreSearchModuleIdSchema,
  mutation: CoreSearchProjectionMutationSchema,
  producerModuleKey: CoreSearchModuleIdSchema,
  projectionVersion: versionSchema,
  tenantId: tenantIdSchema,
  topic: topicSchema,
  workerKey: workerKeySchema,
});
const CoreSearchIngestionEnvelopeSchema = Schema.Struct({
  consumerModuleKey: CoreSearchModuleIdSchema,
  mutation: Schema.Unknown,
  producerModuleKey: CoreSearchModuleIdSchema,
  projectionVersion: Schema.Unknown,
  tenantId: tenantIdSchema,
  topic: topicSchema,
  workerKey: workerKeySchema,
});
export type CoreSearchIngestionObservation = typeof CoreSearchIngestionObservationSchema.Type;

export interface CoreSearchIngestionRegistration {
  readonly consumerModuleKey: string;
  readonly producerModuleKey: string;
  readonly topic: string;
  readonly workerKey: string;
}

export const CORE_SEARCH_INGESTION_REGISTRATIONS: readonly CoreSearchIngestionRegistration[] = Object.freeze(
  CORE_SEARCH_PARTY_LIFECYCLE_TOPICS.flatMap((topic, index) => {
    const workerKey = CORE_SEARCH_PARTY_PROJECTOR_WORKER_KEYS[index];
    return workerKey === undefined
      ? []
      : [
          Object.freeze({
            consumerModuleKey: PARTY_REGISTRY_MODULE_KEY,
            producerModuleKey: PARTY_REGISTRY_MODULE_KEY,
            topic,
            workerKey,
          }),
        ];
  }),
);

/** Legacy Core-owned Party topics and the topics explicitly declared by the current owner host. */
export const runtimeSearchIngestionRegistrations = Effect.serviceOption(CoreSearchIngestionRegistry).pipe(
  Effect.map((declared) => [...CORE_SEARCH_INGESTION_REGISTRATIONS, ...Option.getOrElse(declared, () => [])]),
);

const invalid = (reason: string, cause?: unknown): CoreSearchProjectionInvalid => {
  if (cause === undefined) {
    return new CoreSearchProjectionInvalid({
      code: 'core_search_projection_invalid',
      reason,
    });
  }
  return new CoreSearchProjectionInvalid({
    cause,
    code: 'core_search_projection_invalid',
    reason,
  });
};

export interface CoreSearchIngestionService {
  readonly ingest: (
    input: UnparsedCoreSearchIngestionObservation,
    context: OutboxWorkerHandlerContext,
  ) => ReturnType<CoreSearchProjectionStoreService['apply']>;
}

/** Core-owned consumer seam for registered post-commit lifecycle observations. */
export class CoreSearchIngestion extends Context.Service<CoreSearchIngestion, CoreSearchIngestionService>()(
  '@app/core-runtime/search/ingestion/CoreSearchIngestion',
) {}

export const makeCoreSearchIngestion = (
  store: CoreSearchProjectionMutationSink,
  registrations: readonly CoreSearchIngestionRegistration[] = CORE_SEARCH_INGESTION_REGISTRATIONS,
): CoreSearchIngestionService => ({
  ingest: Effect.fn('makeCoreSearchIngestion.ingest')(function* ingestVerifiedObservation(
    input: UnparsedCoreSearchIngestionObservation,
    context: OutboxWorkerHandlerContext,
  ) {
    const observation = yield* Schema.decodeUnknownEffect(CoreSearchIngestionEnvelopeSchema, {
      onExcessProperty: 'error',
    })(input).pipe(Effect.mapError((cause) => invalid('Core Search ingestion identity envelope is invalid', cause)));
    const identity = yield* Schema.decodeUnknownEffect(CoreSearchProjectionMutationIdentitySchema)(
      observation.mutation,
    ).pipe(Effect.mapError((cause) => invalid('Core Search ingestion mutation identity is invalid', cause)));
    if (identity.projection === undefined) {
      yield* validateCoreSearchProjectionWorkerContext(context, {
        moduleId: observation.producerModuleKey,
        tenantId: observation.tenantId,
      });
    } else if (
      !isVerifiedOutboxWorkerHandlerContext(context) ||
      !/^[a-f0-9]{64}$/u.test(context.compositionRevision) ||
      context.tenantId !== observation.tenantId ||
      context.producerModuleKey !== observation.producerModuleKey
    ) {
      return yield* invalid('Core Search ingestion requires its verified registered source observation');
    }
    const registered = registrations.some(
      (registration) =>
        registration.consumerModuleKey === observation.consumerModuleKey &&
        registration.producerModuleKey === observation.producerModuleKey &&
        registration.topic === observation.topic &&
        registration.workerKey === observation.workerKey,
    );
    const ref = identity.kind === 'upsert' ? identity.document.ref : identity.ref;
    if (
      !registered ||
      ref.tenantId !== observation.tenantId ||
      (identity.projection === undefined
        ? ref.moduleId !== observation.producerModuleKey
        : identity.projection.writerModuleKey !== observation.consumerModuleKey) ||
      context.consumerModuleKey !== observation.consumerModuleKey ||
      context.topic !== observation.topic ||
      context.workerKey !== observation.workerKey
    ) {
      return yield* invalid('Core Search ingestion identity does not match its post-commit observation');
    }
    if (identity.projection !== undefined) {
      // The store owns the only full mutation decode, after its durable authenticated fence.
      yield* store.applyChange(
        {
          changeKey: context.domainEventId,
          expectedProjectionVersion: observation.projectionVersion,
          mutation: observation.mutation,
        },
        context,
      );
      return yield* Effect.void;
    }
    const complete = yield* Schema.decodeUnknownEffect(CoreSearchIngestionObservationSchema, {
      onExcessProperty: 'error',
    })(input).pipe(Effect.mapError((cause) => invalid('Core Search ingestion observation is invalid', cause)));
    const mutationVersion =
      complete.mutation.kind === 'upsert'
        ? complete.mutation.document.projectionVersion
        : complete.mutation.projectionVersion;
    if (mutationVersion !== complete.projectionVersion) {
      return yield* invalid('Core Search ingestion version does not match its post-commit observation');
    }
    return yield* store.apply(complete.mutation, context);
  }),
});

export const CoreSearchIngestionLive = Layer.effect(
  CoreSearchIngestion,
  Effect.gen(function* makeCoreSearchIngestionLive() {
    const store = yield* CoreSearchProjectionStore;
    return makeCoreSearchIngestion(store, yield* runtimeSearchIngestionRegistrations);
  }),
);
