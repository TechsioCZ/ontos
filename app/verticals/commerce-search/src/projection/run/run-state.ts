import type { CatalogSearchBasis } from '@app/catalog-selection-contracts/catalog-search-basis';
import { defineScopedRoutine } from '@app/core-runtime';
import type { ScopedRoutineInvoker, ScopedRoutineParameter } from '@app/core-runtime';
import { Effect, Schema } from 'effect';

import { runRoutines } from './routines.sql.ts';

const define = <
  Row extends Schema.ConstraintDecoder<object>,
  const Parameters extends readonly ScopedRoutineParameter[],
>(
  definition: { readonly name: string; readonly parameters: Parameters; readonly routineKey: string },
  resultSchema: Row,
) =>
  defineScopedRoutine({
    name: definition.name,
    ownerModuleKey: 'commerce.search',
    parameters: definition.parameters,
    resultSchema,
    routineKey: definition.routineKey,
    schema: 'commerce_search',
  });

const applied = Schema.Struct({ applied: Schema.Literal(true) });
const definitions = {
  claimRunnerLease: define(runRoutines.claimRunnerLease, applied),
  claimSliceRun: define(
    runRoutines.claimSliceRun,
    Schema.Struct({ runId: Schema.String.pipe(Schema.brand('ProjectionRunId')) }),
  ),
  finishRun: define(runRoutines.finishRun, applied),
  nextSliceVersion: define(runRoutines.nextSliceVersion, Schema.Struct({ version: Schema.String })),
  promoteLane: define(runRoutines.promoteLane, applied),
  recordRunPage: define(runRoutines.recordRunPage, applied),
  requestLane: define(runRoutines.requestLane, applied),
  retireSlice: define(runRoutines.retireSlice, applied),
  sealLane: define(runRoutines.sealLane, applied),
  upsertSlicePlan: define(
    runRoutines.upsertSlicePlan,
    Schema.Struct({ sliceId: Schema.String.pipe(Schema.brand('DiscoverySliceId')) }),
  ),
};

export const claimRunnerLease = (invoker: ScopedRoutineInvoker, input: { leaseDurationMs: number; runnerId: string }) =>
  invoker.invoke(definitions.claimRunnerLease, [input.runnerId, input.leaseDurationMs]);

export const nextSliceVersion = (invoker: ScopedRoutineInvoker, input: { sliceId: string }) =>
  invoker.invoke(definitions.nextSliceVersion, [input.sliceId]);

export const recordRunPage = (
  invoker: ScopedRoutineInvoker,
  input: {
    cursorAfter: object | null;
    documentCount: number;
    fingerprint: string;
    pageIndex: number;
    runId: string;
    runnerId: string;
  },
) =>
  invoker.invoke(definitions.recordRunPage, [
    input.runId,
    input.pageIndex,
    input.cursorAfter,
    input.fingerprint,
    input.documentCount,
    input.runnerId,
  ]);

const isSealRevision = Schema.is(
  Schema.String.check(
    Schema.isPattern(/^(?:0|[1-9]\d{0,18})$/u),
    Schema.makeFilter((value) => value.length < 19 || value <= '9223372036854775807'),
  ),
);

export const sealLane = (
  invoker: ScopedRoutineInvoker,
  input: {
    analyzerIdentity: string;
    attributeRoleBindings: Readonly<Record<string, string>>;
    catalogBasis: CatalogSearchBasis;
    classificationBasis: string;
    coverageDigest: string;
    coverageSetId: string;
    expectedSealRevision: string;
    laneId: string;
    policyEpoch: string;
    runnerId: string;
    sliceBasisKey: string;
    validFrom: string;
    validUntil: string;
  },
) =>
  isSealRevision(input.expectedSealRevision)
    ? invoker.invoke(definitions.sealLane, [
        input.laneId,
        input.catalogBasis,
        input.coverageSetId,
        input.coverageDigest,
        input.sliceBasisKey,
        input.policyEpoch,
        input.classificationBasis,
        input.validFrom,
        input.validUntil,
        input.analyzerIdentity,
        input.runnerId,
        input.expectedSealRevision,
        input.attributeRoleBindings,
      ])
    : Effect.succeed([]);

export const promoteLane = (
  invoker: ScopedRoutineInvoker,
  input: { attributeRoleBindings: Readonly<Record<string, string>>; laneId: string },
) => invoker.invoke(definitions.promoteLane, [input.laneId, input.attributeRoleBindings]);

export const makeRunState = (invoker: ScopedRoutineInvoker) => ({
  claimRunnerLease: (input: Parameters<typeof claimRunnerLease>[1]) => claimRunnerLease(invoker, input),
  claimSliceRun: (input: {
    generationKey: string;
    laneId: string;
    leaseDurationMs: number;
    rebuildVersion: string;
    runId: string;
    runnerId: string;
  }) =>
    invoker.invoke(definitions.claimSliceRun, [
      input.laneId,
      input.runId,
      input.generationKey,
      input.rebuildVersion,
      input.runnerId,
      input.leaseDurationMs,
    ]),
  finishRun: (input: { runId: string; runnerId: string; status: 'ABANDONED' | 'ACTIVATED' }) =>
    invoker.invoke(definitions.finishRun, [input.runId, input.runnerId, input.status]),
  nextSliceVersion: (input: Parameters<typeof nextSliceVersion>[1]) => nextSliceVersion(invoker, input),
  promoteLane: (input: Parameters<typeof promoteLane>[1]) => promoteLane(invoker, input),
  recordRunPage: (input: Parameters<typeof recordRunPage>[1]) => recordRunPage(invoker, input),
  requestLane: (input: {
    attributeRoleBindings: Readonly<Record<string, string>>;
    laneId: string;
    profileFingerprint: string;
    sliceId: string;
  }) =>
    invoker.invoke(definitions.requestLane, [
      input.sliceId,
      input.laneId,
      input.profileFingerprint,
      input.attributeRoleBindings,
    ]),
  retireSlice: (input: { sliceId: string }) => invoker.invoke(definitions.retireSlice, [input.sliceId]),
  sealLane: (input: Parameters<typeof sealLane>[1]) => sealLane(invoker, input),
  upsertSlicePlan: (input: {
    languageTag: string;
    marketId: string;
    plannedFrom: object;
    sliceId: string;
    storefrontAppId: string;
  }) =>
    invoker.invoke(definitions.upsertSlicePlan, [
      input.sliceId,
      input.storefrontAppId,
      input.marketId,
      input.languageTag,
      input.plannedFrom,
    ]),
});
