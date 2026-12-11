/**
 * The canonical form of the contract an owner module declares: its requirements and its operation contracts. The
 * owner's own registration and the installed manifest of the active composition are each projected once, when they
 * are built, so every owner call compares two strings: equal projections are the same contract.
 */
import { Schema } from 'effect';
import type { Result } from 'effect';

import { copyOntosModuleRequirements } from './manifest.ts';
import { OntosModuleRequirementsSchema, OntosOperationContractSchema } from './module-dependency-contracts.ts';
import type { OntosModuleRequirements, OntosOperationContract } from './module-dependency-contracts.ts';

const canonicalEmptyRequirements = { coreCapabilities: [], intrinsic: [], operations: [], schemaVersion: '1' } as const;

const OwnerContractProjectionJson = Schema.fromJsonString(
  Schema.Struct({
    operations: Schema.Array(OntosOperationContractSchema),
    requirements: OntosModuleRequirementsSchema,
  }),
);

/** The canonical JSON of `requirements` and `operationContracts` (ordered by entrypoint key). */
export const ownerContractProjection = (
  requirements: OntosModuleRequirements | undefined,
  operationContracts: readonly OntosOperationContract[],
): Result.Result<string, Schema.SchemaError> =>
  Schema.encodeResult(OwnerContractProjectionJson)({
    operations: operationContracts.toSorted((a, b) =>
      a.entrypoint.entrypointKey.localeCompare(b.entrypoint.entrypointKey),
    ),
    requirements: copyOntosModuleRequirements(requirements ?? canonicalEmptyRequirements),
  });
