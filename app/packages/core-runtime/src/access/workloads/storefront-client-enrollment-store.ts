import { Effect, Schema } from 'effect';

import { recoverSqlTransactionError } from '../../actions/repository.ts';
import type { CoreDatabaseExecutor, CoreTransaction } from '../../db/types.ts';
import {
  bindOperatorWorkloads,
  readOperatorEnrollmentFacts,
  recordOperatorEnrollment,
  revokeOperatorWorkloads,
} from './operator-enrollment-persistence.ts';
import type { OperatorEnrollmentAudit } from './operator-enrollment-persistence.ts';
import { operatorEnrollmentReceipt } from './operator-enrollment.ts';
import type { OperatorEnrollmentReceipt } from './operator-enrollment.ts';
import {
  StorefrontClientRefusalCodeSchema,
  communicationsHandoffRelayDecisions,
  coreMediaIngestDecisions,
  coreMediaOwnUploadMetadataDecisions,
  decidePublicationIntegrationRegistration,
  decidePublicationIntegrationRevocation,
  decideStorefrontClientRegistration,
  decideStorefrontClientRevocation,
  invitationRelayDecisions,
  portalAuthRelayDecisions,
} from './storefront-client-enrollment.ts';
import type { StorefrontClientRefusal } from './storefront-client-enrollment.ts';

/*
 * The operator's write of one Storefront Client's workload bindings (#1417), over the administrative database
 * connection: no runtime composition reaches it. One transaction locks the Principal's row, so two runs and a
 * Principal status change never interleave, decides from what it reads and records every change as an audit event
 * with the operator, the reason and the database login. Row security does not scope this connection, so every
 * statement names the Tenant.
 */

/** A refused run names why; with no refusals the facts or the write were unavailable. Neither changed anything. */
export class StorefrontClientEnrollmentError extends Schema.TaggedError<StorefrontClientEnrollmentError>()(
  'StorefrontClientEnrollmentError',
  {
    cause: Schema.optionalKey(Schema.Defect()),
    reason: Schema.String,
    refusals: Schema.Array(StorefrontClientRefusalCodeSchema),
  },
) {}

const unavailable = (cause: unknown) =>
  new StorefrontClientEnrollmentError({
    cause,
    reason: 'The workload enrollment could not be read or persisted; nothing was changed',
    refusals: [],
  });

const refused = (refusals: readonly StorefrontClientRefusal[]) =>
  new StorefrontClientEnrollmentError({
    reason: refusals.map(({ detail }) => detail).join('. '),
    refusals: refusals.map(({ code }) => code),
  });

export type StorefrontClientEnrollmentCommand = {
  readonly operator: string;
  readonly principalId: string;
  readonly reason: string;
  readonly tenantId: string;
} & (
  | { readonly action: 'register'; readonly identityProvider: boolean; readonly rebindRevoked: boolean }
  | { readonly action: 'revoke' }
);

export type StorefrontClientEnrollmentReceipt = OperatorEnrollmentReceipt;

type EnrollmentSubject = Pick<StorefrontClientEnrollmentCommand, 'operator' | 'principalId' | 'reason' | 'tenantId'>;

/** One audit event of the bindings a run changed, and the receipt of what the Principal holds after it. */
const recordChange = Effect.fn('StorefrontClientEnrollment.record')(function* record(
  transaction: CoreTransaction,
  command: EnrollmentSubject & { readonly action: 'register' | 'revoke' },
  subject: OperatorEnrollmentAudit['subject'],
  facts: Effect.Success<ReturnType<typeof readOperatorEnrollmentFacts>>,
  written: readonly { readonly bindingId: string; readonly workloadKey: string }[],
) {
  if (written.length > 0) {
    yield* recordOperatorEnrollment(transaction, {
      ...command,
      sessionUser: facts.sessionUser,
      subject,
      verb: command.action === 'register' ? 'registered' : 'revoked',
      written,
    }).pipe(Effect.mapError(unavailable));
  }
  return operatorEnrollmentReceipt(facts, command.action, written);
});

/** What a registration would bind now, decided from the Current facts and writing nothing; a refusal is the run's. */
export const previewStorefrontClientRegistration = Effect.fn('StorefrontClientEnrollment.preview')(function* preview(
  executor: CoreDatabaseExecutor,
  request: { readonly identityProvider: boolean; readonly principalId: string; readonly tenantId: string },
) {
  return yield* executor
    .transaction(
      Effect.fn('StorefrontClientEnrollment.previewInTransaction')(function* previewInTransaction(transaction) {
        const facts = yield* readOperatorEnrollmentFacts(transaction, request).pipe(Effect.mapError(unavailable));
        return yield* Effect.fromResult(
          decideStorefrontClientRegistration({ ...request, rebindRevoked: false }, facts),
        ).pipe(Effect.mapError(refused));
      }),
    )
    .pipe(
      recoverSqlTransactionError,
      Effect.catchTag('SqlError', (cause) => cause.pipe(unavailable, Effect.fail)),
    );
});

/**
 * Registers or revokes the Storefront Client's workload bindings. A run that finds the Principal as asked writes
 * nothing, and a refused run writes nothing.
 */
export const changeStorefrontClientEnrollment = Effect.fn('StorefrontClientEnrollment.change')(function* change(
  executor: CoreDatabaseExecutor,
  command: StorefrontClientEnrollmentCommand,
) {
  return yield* executor
    .transaction(
      Effect.fn('StorefrontClientEnrollment.changeInTransaction')(function* changeInTransaction(transaction) {
        const facts = yield* readOperatorEnrollmentFacts(transaction, command).pipe(Effect.mapError(unavailable));
        const written = yield* command.action === 'register'
          ? Effect.fromResult(decideStorefrontClientRegistration(command, facts)).pipe(
              Effect.mapError(refused),
              Effect.flatMap((missing) =>
                bindOperatorWorkloads(transaction, command, missing).pipe(Effect.mapError(unavailable)),
              ),
            )
          : Effect.fromResult(decideStorefrontClientRevocation(facts)).pipe(
              Effect.mapError(refused),
              Effect.flatMap((bindings) =>
                revokeOperatorWorkloads(transaction, command, bindings).pipe(Effect.mapError(unavailable)),
              ),
            );
        return yield* recordChange(transaction, command, 'storefront-client', facts, written);
      }),
    )
    .pipe(
      recoverSqlTransactionError,
      Effect.catchTag('SqlError', (cause) => cause.pipe(unavailable, Effect.fail)),
    );
});

export type DedicatedEnrollmentCommand = EnrollmentSubject &
  ({ readonly action: 'register'; readonly rebindRevoked: boolean } | { readonly action: 'revoke' });

/**
 * Registers or revokes the workloads of a dedicated machine Principal, under the same rules as a Storefront Client's:
 * one transaction, the Principal row locked, an audit event for every change and nothing written otherwise.
 */
const dedicatedEnrollment = (
  subject: Exclude<OperatorEnrollmentAudit['subject'], 'storefront-client'>,
  decide: {
    readonly register: typeof decidePublicationIntegrationRegistration;
    readonly revoke: typeof decidePublicationIntegrationRevocation;
  },
) =>
  Effect.fn('DedicatedWorkloadEnrollment.change')(function* change(
    executor: CoreDatabaseExecutor,
    command: DedicatedEnrollmentCommand,
  ) {
    return yield* executor
      .transaction(
        Effect.fn('DedicatedWorkloadEnrollment.changeInTransaction')(function* changeInTransaction(transaction) {
          const facts = yield* readOperatorEnrollmentFacts(transaction, command).pipe(Effect.mapError(unavailable));
          const written = yield* command.action === 'register'
            ? Effect.fromResult(decide.register(command, facts)).pipe(
                Effect.mapError(refused),
                Effect.flatMap((missing) =>
                  bindOperatorWorkloads(transaction, command, missing).pipe(Effect.mapError(unavailable)),
                ),
              )
            : Effect.fromResult(decide.revoke(facts)).pipe(
                Effect.mapError(refused),
                Effect.flatMap((bindings) =>
                  revokeOperatorWorkloads(transaction, command, bindings).pipe(Effect.mapError(unavailable)),
                ),
              );
          return yield* recordChange(transaction, command, subject, facts, written);
        }),
      )
      .pipe(
        recoverSqlTransactionError,
        Effect.catchTag('SqlError', (cause) => cause.pipe(unavailable, Effect.fail)),
      );
  });

/** The workload binding of the integration that admits the refreshes of one Tenant's publications (#1722). */
export const changePublicationIntegrationEnrollment = dedicatedEnrollment('channel-publication-integration', {
  register: decidePublicationIntegrationRegistration,
  revoke: decidePublicationIntegrationRevocation,
});

/** The upload workload of a machine Principal of one Tenant (#1443). */
export const changeCoreMediaIngestEnrollment = dedicatedEnrollment('core-media-integration', coreMediaIngestDecisions);

/** The workload with which such a machine reads the safe metadata of its own uploads. */
export const changeCoreMediaOwnUploadMetadataEnrollment = dedicatedEnrollment(
  'core-media-integration',
  coreMediaOwnUploadMetadataDecisions,
);

/** The relay that queues the handoff of every message Communications accepted for one Tenant (#2379). */
export const changeCommunicationsHandoffRelayEnrollment = dedicatedEnrollment(
  'communications-handoff-relay',
  communicationsHandoffRelayDecisions,
);

/** The relay that passes Portal Auth's committed requests on for the realm's Tenant. */
export const changePortalAuthRelayEnrollment = dedicatedEnrollment(
  'portal-auth-communication-relay',
  portalAuthRelayDecisions,
);

/** The relay that passes one Tenant's committed Counterparty invitations on. */
export const changeInvitationRelayEnrollment = dedicatedEnrollment(
  'invitation-communication-relay',
  invitationRelayDecisions,
);
