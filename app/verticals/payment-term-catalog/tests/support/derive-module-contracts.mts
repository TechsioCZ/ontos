import { OntosModuleDeploymentContractSchema } from '@app/core-runtime';
import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { Console, Effect, Schema } from 'effect';

import { deriveOntosModuleDeploymentContract } from '../../../../scripts/generate-ontos-module-contract.mts';

/**
 * Prints the exact source-derived module contract document of each named vertical, one JSON text per line.
 * It runs in its own process because the derivation loads the owner registrations through the repository
 * scripts, which must share one Core module instance with them.
 */
const encode = Schema.encodeEffect(Schema.fromJsonString(OntosModuleDeploymentContractSchema));
const program = Effect.forEach(
  process.argv.slice(2),
  (vertical) =>
    deriveOntosModuleDeploymentContract({ vertical }).pipe(
      Effect.flatMap(encode),
      Effect.flatMap((document) => Console.log(document)),
    ),
  { concurrency: 1, discard: true },
);
NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)));
