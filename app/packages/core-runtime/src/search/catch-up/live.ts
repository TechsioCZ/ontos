import { Effect, Layer, Schema } from 'effect';
import { CoreDatabase } from '../../db/client.ts';
import { coreSearchCatchUpPersistence, coreSearchTransactionRunner } from '../persistence.ts';
import type { CoreSearchPersistenceDatabase, CoreSearchProjectionDeployment } from '../persistence.ts';
import { validateCoreSearchProjectionWriter } from '../projection.ts';
import type { CoreSearchProjectionRegistration } from '../projection.ts';
import { coreSearchStructuredEnvironment } from '../structured/persistence.ts';
import { activateCoveredGenerationTransaction } from './activate.ts';
import {
  CoreSearchCatchUpStore,
  CoreSearchCoveredActivationSchema,
  CoreSearchCoveredChangeSchema,
  CoreSearchStagingPatchSchema,
} from './contracts.ts';
import type {
  CoreSearchCatchUpStoreService,
  CoreSearchCoveredActivation,
  CoreSearchCoveredChange,
  CoreSearchStagingPatch,
} from './contracts.ts';
import { applyCoveredChangeTransaction } from './covered-change.ts';
import { patchStagedGenerationTransaction } from './stage-patch.ts';

export const makePostgresCoreSearchCatchUpStore = (
  database: CoreSearchPersistenceDatabase,
  deployment: CoreSearchProjectionDeployment,
): CoreSearchCatchUpStoreService => {
  const { registrations } = deployment;
  const persistence = coreSearchCatchUpPersistence(registrations, deployment);
  const { runOwnedTransaction } = coreSearchTransactionRunner(database);
  const activate = activateCoveredGenerationTransaction(persistence);
  const apply = applyCoveredChangeTransaction(persistence);
  const patch = patchStagedGenerationTransaction(persistence);
  const strict = { onExcessProperty: 'error' } as const;
  const snapshot = (input: CoreSearchCoveredActivation | CoreSearchCoveredChange | CoreSearchStagingPatch) =>
    Effect.try({
      catch: (cause) => persistence.invalid('Core Search catch-up command must be cloneable boundary data', cause),
      try: () => structuredClone(input),
    });
  const activateCovered: CoreSearchCatchUpStoreService['activateCovered'] = Effect.fn(
    'CoreSearchCatchUp.activateCovered',
  )(function* activateCovered(input, context) {
    const detached = yield* snapshot(input);
    const command = yield* Schema.decodeUnknownEffect(
      CoreSearchCoveredActivationSchema,
      strict,
    )(detached).pipe(Effect.mapError((cause) => persistence.invalid('Invalid Core Search covered activation', cause)));
    yield* validateCoreSearchProjectionWriter(registrations, command.projection, command, context);
    return yield* runOwnedTransaction((transaction) => activate(transaction, command, context));
  });
  const applyCoveredChange: CoreSearchCatchUpStoreService['applyCoveredChange'] = Effect.fn(
    'CoreSearchCatchUp.applyCoveredChange',
  )(function* applyCoveredChange(input, context) {
    const detached = yield* snapshot(input);
    const command = yield* Schema.decodeUnknownEffect(
      CoreSearchCoveredChangeSchema,
      strict,
    )(detached).pipe(Effect.mapError((cause) => persistence.invalid('Invalid Core Search covered change', cause)));
    const { mutation } = command;
    const ref = mutation.kind === 'upsert' ? mutation.document.ref : mutation.ref;
    yield* validateCoreSearchProjectionWriter(registrations, mutation.projection, ref, context);
    return yield* runOwnedTransaction((transaction) => apply(transaction, command, context));
  });
  const patchStaging: CoreSearchCatchUpStoreService['patchStaging'] = Effect.fn('CoreSearchCatchUp.patchStaging')(
    function* patchStaging(input, context) {
      const detached = yield* snapshot(input);
      const command = yield* Schema.decodeUnknownEffect(
        CoreSearchStagingPatchSchema,
        strict,
      )(detached).pipe(Effect.mapError((cause) => persistence.invalid('Invalid Core Search staging patch', cause)));
      yield* validateCoreSearchProjectionWriter(registrations, command.projection, command, context);
      return yield* runOwnedTransaction((transaction) => patch(transaction, command));
    },
  );
  return Object.freeze({ activateCovered, applyCoveredChange, patchStaging });
};

export const makeCoreSearchCatchUpLive = (
  registrations: readonly CoreSearchProjectionRegistration[],
): Layer.Layer<CoreSearchCatchUpStore, never, CoreDatabase> =>
  Layer.effect(
    CoreSearchCatchUpStore,
    Effect.gen(function* makeCatchUpStore() {
      const database = yield* CoreDatabase;
      const structured = yield* coreSearchStructuredEnvironment();
      return makePostgresCoreSearchCatchUpStore(database, { ...structured, registrations });
    }),
  );
