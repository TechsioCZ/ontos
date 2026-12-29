import { ActionRuntime, ReadRuntime, loadDatabaseConnectionPair, DATABASE_POOLS } from '@app/core-runtime';
import type {
  ActionCoreError,
  ActionRegistration,
  DomainEventContractMap,
  ReadCoreError,
  ReadRegistration,
} from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeCoreDatabase } from '@app/core-runtime/db/client';
import type { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { Context, Effect, Layer, Predicate, Redacted } from 'effect';
import type { Schema, Scope } from 'effect';
import type { SecureRandom } from 'effect/crypto';
import { randomUUID } from 'node:crypto';

import { contentRegistration } from '../../vertical.registration.ts';
import { contentStaffWritersLive, provisionContentStaffCorpus } from './staff-corpus.fixture.ts';

/** The audit evidence rows Content recorded with one outcome. */
export const auditsWithOutcome = <Audit extends { readonly evidenceJson: unknown }>(
  audits: readonly Audit[],
  outcome: 'APPLIED' | 'NOT_PUBLISHED' | 'STALE' | 'UNCHANGED',
) =>
  audits.filter(
    ({ evidenceJson }) => Predicate.hasProperty(evidenceJson, 'outcome') && evidenceJson.outcome === outcome,
  );

type LiveFixture = Effect.Success<ReturnType<typeof makeLiveOperationFixture>>;

export interface ContentActions {
  /** The Core audit, invocation, event and outbox rows of this Tenant, read as the administrator. */
  readonly evidence: ReturnType<LiveFixture['evidence']>;
  /** The next Action commits, but its caller learns nothing about the outcome. */
  readonly loseNextAcknowledgement: () => void;
  /** The Principal every Action and read of this fixture runs as. */
  readonly principalId: string;
  /** Runs one governed read as the fixture's manager, through Core's read runtime. */
  readonly read: <
    InputSchema extends Schema.ConstraintDecoder<unknown>,
    ResultSchema extends Schema.ConstraintDecoder<unknown>,
    Owner extends string,
    Services,
    HandlerError,
    Requirements,
    DomainErrorSchema extends Schema.ConstraintDecoder<{ readonly _tag: string }>,
  >(
    registration: ReadRegistration<
      InputSchema,
      ResultSchema,
      Owner,
      Services,
      HandlerError,
      Requirements,
      DomainErrorSchema
    >,
    input: InputSchema['Encoded'],
  ) => Effect.Effect<
    ResultSchema['Type'],
    ReadCoreError | DomainErrorSchema['Type'],
    Exclude<Requirements, Layer.Success<LiveFixture['layer']>> | SecureRandom.SecureRandom
  >;
  /** The next Action runs, but its transaction fails right before commit. */
  readonly rollBackNextAction: () => void;
  /** Runs one Action as the fixture's manager. A fresh idempotency key unless a retry names one. */
  readonly run: <
    PayloadSchema extends Schema.ConstraintDecoder<unknown>,
    ResultSchema extends Schema.ConstraintDecoder<unknown>,
    DomainErrorSchema extends Schema.ConstraintDecoder<{ readonly _tag: string }>,
    DomainEvents extends DomainEventContractMap,
    Owner extends string,
    Services,
    Requirements,
  >(
    registration: ActionRegistration<
      PayloadSchema,
      ResultSchema,
      DomainErrorSchema,
      DomainEvents,
      Owner,
      Services,
      Requirements
    >,
    payload: PayloadSchema['Encoded'],
    idempotencyKey?: string,
  ) => Effect.Effect<
    ResultSchema['Type'],
    ActionCoreError | DomainErrorSchema['Type'],
    Exclude<Requirements, Layer.Success<LiveFixture['layer']> | CoreSearchStaffWriters> | SecureRandom.SecureRandom
  >;
  readonly tenantId: string;
}

/**
 * One Tenant with Content active, and the production Action runtime over native PostgreSQL as the runtime role. The
 * access gate is scripted to allow: permissions are proved at the HTTP and SpiceDB seam.
 */
type ContentActionsRequirements = Effect.Services<ReturnType<typeof makeLiveOperationFixture>> | Scope.Scope;

const acquireContentActions = Effect.fn('ContentTest.actions')(function* contentActions() {
  const connections = yield* loadDatabaseConnectionPair();
  const fixture = yield* Effect.acquireRelease(
    makeLiveOperationFixture({
      access: 'allowed',
      adminConnectionString: Redacted.make(connections.admin.connectionString),
      authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      compositionRevision: 'a'.repeat(64),
      moduleKeys: ['commerce.content'],
      ownerRegistration: contentRegistration,
      runtimeConnectionString: Redacted.make(connections.runtime.connectionString),
    }),
    (value) => value.close().pipe(Effect.orDie),
  );
  const admin = yield* makeCoreDatabase(connections.admin, DATABASE_POOLS.operator);
  yield* provisionContentStaffCorpus(admin, fixture.tenantId);
  /** The fixture's runtime with the staff writers the production host binds to Content. */
  const layer = Layer.merge(fixture.layer, contentStaffWritersLive);
  const run: ContentActions['run'] = (registration, payload, idempotencyKey) =>
    Effect.scoped(
      Effect.gen(function* runContentAction() {
        const services = yield* Layer.build(layer);
        const key = idempotencyKey ?? randomUUID();
        const runtime = Context.get(services, ActionRuntime);
        return yield* runtime
          .runAction({
            payload,
            principal: fixture.manager,
            registration,
            savedReply: 'answer',
            transport: { correlationId: 'content-action-tests', idempotencyKey: key },
          })
          .pipe(Effect.provideContext(services));
      }),
    );
  const read: ContentActions['read'] = (registration, input) =>
    Effect.scoped(
      Effect.gen(function* runContentRead() {
        const services = yield* Layer.build(fixture.layer);
        const runtime = Context.get(services, ReadRuntime);
        return yield* runtime
          .runRead({
            input,
            principal: fixture.manager,
            registration,
            transport: { correlationId: 'content-read-tests', targetModuleKey: 'commerce.content' },
          })
          .pipe(Effect.provideContext(services));
      }),
    );
  const actions: ContentActions = {
    evidence: fixture.evidence(admin.executor),
    loseNextAcknowledgement: () => fixture.faultNextTransaction('lost-ack'),
    principalId: fixture.manager.principalId,
    read,
    rollBackNextAction: () => fixture.faultNextTransaction('rollback'),
    run,
    tenantId: fixture.tenantId,
  };
  return actions;
});

export const makeContentActions = (): Effect.Effect<ContentActions, never, ContentActionsRequirements> =>
  acquireContentActions().pipe(Effect.orDie);
