/**
 * Prints the deployment contract of each named vertical, derived from its sources by the real generator. A
 * process of its own, because the generator imports the owners natively and a test bundle does not.
 */
import path from 'node:path';

import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { Effect, Schema, Stdio, Stream } from 'effect';
import { Argument, Command } from 'effect/cli';

import { OntosModuleDeploymentContractSchema } from '../../../packages/core-runtime/src/modules/manifest.ts';
import { deriveOntosModuleDeploymentContract } from '../../generate-ontos-module-contract.mts';

const workspaceRoot = path.resolve(import.meta.dirname, '../../..');

const command = Command.make(
  'derive-module-contracts',
  { verticals: Argument.String('vertical').pipe(Argument.variadic()) },
  ({ verticals }) =>
    Effect.gen(function* printContracts() {
      const stdio = yield* Stdio.Stdio;
      const contracts = yield* Effect.forEach(
        verticals,
        (vertical) => deriveOntosModuleDeploymentContract({ vertical, workspaceRoot }),
        { concurrency: 1 },
      );
      const encoded = yield* Schema.encodeEffect(
        Schema.fromJsonString(Schema.Array(OntosModuleDeploymentContractSchema)),
      )(contracts);
      yield* Stream.run(Stream.make(encoded), stdio.stdout());
    }),
);

NodeRuntime.runMain(Command.run(command, { version: '1.0.0' }).pipe(Effect.provide(NodeServices.layer)));
