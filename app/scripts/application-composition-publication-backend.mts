import { Context, Effect, Option } from 'effect';
import type { Connection } from 'effect/sql/SqlConnection';
import type { CoreDatabaseExecutor, CoreTransaction } from '../packages/core-runtime/src/db/types.ts';
import { ApplicationCompositionAuthorityError } from '../packages/core-runtime/src/modules/application-composition-authority.ts';

export const PUBLICATION_LOCK_KEY = "hashtextextended('ontos.application-composition-publication', 0)";
export const backend = Context.Service<{ readonly connection: Connection }>('ApplicationCompositionPublicationBackend');
const unavailable = (reason: string) =>
  new ApplicationCompositionAuthorityError({ code: 'application_composition_authority_unavailable', reason });
export const publicationBackend = Effect.gen(function* requireBackend() {
  const reserved = yield* Effect.serviceOption(backend);
  if (Option.isNone(reserved)) {
    return yield* unavailable('Application Composition publication session ended');
  }
  return reserved.value;
});

// Effect SQL increments the supplied depth before starting a transaction. The reserved
// session is idle (depth -1), so Drizzle opens a real depth-zero BEGIN/COMMIT, not a
// savepoint. PgClient.reserve pins a physical socket; a dead pin cannot reconnect.
const BEFORE_BEGIN = -1;
export const authorityTransaction = <A, E, R>(
  executor: CoreDatabaseExecutor,
  operation: (transaction: CoreTransaction) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* transactOnLockHolder() {
    const { connection } = yield* publicationBackend;
    const { transactionService } = executor.$client;
    if (Option.isSome(yield* Effect.serviceOption(transactionService))) {
      return yield* unavailable('Application Composition publication cannot borrow a transaction');
    }
    return yield* executor
      .transaction((transaction) =>
        Effect.gen(function* requirePublicationLock() {
          const [held] = yield* connection.executeValues(
            `select exists (
        select 1 from pg_locks where pid = pg_backend_pid() and locktype = 'advisory'
          and granted and mode = 'ExclusiveLock' and objsubid = 1
          and classid::bigint = ((${PUBLICATION_LOCK_KEY} >> 32) & 4294967295)
          and objid::bigint = (${PUBLICATION_LOCK_KEY} & 4294967295)
      )`,
            [],
          );
          if (held?.[0] !== true) {
            return yield* unavailable('Application Composition publication lock lost');
          }
          return yield* operation(transaction);
        }),
      )
      .pipe(
        Effect.updateContext((context: Context.Context<R>) =>
          Context.add(context, transactionService, [connection, BEFORE_BEGIN]),
        ),
      );
  });
