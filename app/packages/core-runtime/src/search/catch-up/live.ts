import { Effect, Layer } from 'effect';
import { CoreDatabase } from '../../db/client.ts';
import { DatabaseIdentityEnrollmentContext } from '../../db/database-identities.ts';
import type { CoreTransaction } from '../../db/types.ts';
import { lockApplicationCompositionAuthority } from '../../modules/application-composition-authority.ts';
import { coreSearchCatchUpPersistence, coreSearchTransactionRunner } from '../persistence.ts';
import type { CoreSearchPersistenceDatabase, CoreSearchProjectionDeployment } from '../persistence.ts';
import { validateCoreSearchProjectionWriter } from '../projection.ts';
import type { CoreSearchProjectionRegistration } from '../projection.ts';
import { coreSearchStructuredEnvironment } from '../structured/persistence.ts';
import { admitCoreSearchCatchUpCommand } from './admission.ts';
import { activateCoveredGenerationTransaction } from './activate.ts';
import {
  CoreSearchCatchUpStore,
  CoreSearchCoveredActivationSchema,
  CoreSearchCoveredChangeSchema,
  CoreSearchStagingPatchSchema,
} from './contracts.ts';
import type { CoreSearchCatchUpStoreService } from './contracts.ts';
import { applyCoveredChangeTransaction } from './covered-change.ts';
import { patchStagedGenerationTransaction } from './stage-patch.ts';

export const makePostgresCoreSearchCatchUpStore = (
  database: CoreSearchPersistenceDatabase,
  deployment: CoreSearchProjectionDeployment,
): CoreSearchCatchUpStoreService => {
  const { registrations } = deployment;
  const persistence = coreSearchCatchUpPersistence(registrations, deployment);
  const { runOwnedTransaction } = coreSearchTransactionRunner(database);
  const runWorkerTransaction = <Value, Failure>(
    revision: string,
    body: (transaction: CoreTransaction) => Effect.Effect<Value, Failure>,
  ) =>
    runOwnedTransaction((transaction) =>
      lockApplicationCompositionAuthority(transaction, revision, 'worker').pipe(
        Effect.mapError(persistence.unavailable),
        Effect.andThen(() => body(transaction)),
      ),
    );
  const activate = activateCoveredGenerationTransaction(persistence);
  const apply = applyCoveredChangeTransaction(persistence);
  const patch = patchStagedGenerationTransaction(persistence);
  const activateCovered: CoreSearchCatchUpStoreService['activateCovered'] = Effect.fn(
    'CoreSearchCatchUp.activateCovered',
  )(function* activateCovered(input, context) {
    const command = yield* admitCoreSearchCatchUpCommand(CoreSearchCoveredActivationSchema, input);
    yield* validateCoreSearchProjectionWriter(registrations, command.projection, command, context);
    return yield* runWorkerTransaction(context.compositionRevision, (transaction) =>
      activate(transaction, command, context),
    );
  });
  const applyCoveredChange: CoreSearchCatchUpStoreService['applyCoveredChange'] = Effect.fn(
    'CoreSearchCatchUp.applyCoveredChange',
  )(function* applyCoveredChange(input, context) {
    const command = yield* admitCoreSearchCatchUpCommand(CoreSearchCoveredChangeSchema, input);
    const [mutation] = command.mutations;
    const ref = mutation.kind === 'upsert' ? mutation.document.ref : mutation.ref;
    yield* validateCoreSearchProjectionWriter(registrations, mutation.projection, ref, context);
    return yield* runWorkerTransaction(context.compositionRevision, (transaction) =>
      apply(transaction, command, context),
    );
  });
  const patchStaging: CoreSearchCatchUpStoreService['patchStaging'] = Effect.fn('CoreSearchCatchUp.patchStaging')(
    function* patchStaging(input, context) {
      const command = yield* admitCoreSearchCatchUpCommand(CoreSearchStagingPatchSchema, input);
      yield* validateCoreSearchProjectionWriter(registrations, command.projection, command, context);
      return yield* runWorkerTransaction(context.compositionRevision, (transaction) => patch(transaction, command));
    },
  );
  return Object.freeze({ activateCovered, applyCoveredChange, patchStaging });
};

export const makeCoreSearchCatchUpLive = (
  registrations: readonly CoreSearchProjectionRegistration[],
): Layer.Layer<CoreSearchCatchUpStore, never, CoreDatabase | DatabaseIdentityEnrollmentContext> =>
  Layer.effect(
    CoreSearchCatchUpStore,
    Effect.gen(function* makeCatchUpStore() {
      const database = yield* CoreDatabase;
      const enrollment = yield* DatabaseIdentityEnrollmentContext;
      const structured = yield* coreSearchStructuredEnvironment();
      return makePostgresCoreSearchCatchUpStore(database, { ...structured, enrollment, registrations });
    }),
  );
