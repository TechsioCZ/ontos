#!/usr/bin/env node
import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { Effect, Layer } from 'effect';
import { Command } from 'effect/cli';

import {
  changeCoreMediaIngestEnrollment,
  changeCoreMediaOwnUploadMetadataEnrollment,
} from '../packages/core-runtime/src/access/workloads/storefront-client-enrollment-store.ts';
import { dedicatedWorkloadCommand } from './dedicated-workload-command.mts';

/*
 * The operator command that lets one `integration` or `service` Principal upload Core Media with its own managed API
 * key, and ends it (#1443). `ingest` grants or ends the Core workload `core.media.ingest`; `own-upload-metadata` grants
 * or ends `core.media.own-upload-metadata`, which reads the safe metadata of that same Principal's uploads only. The two
 * are independent, and one Principal may hold both. The command writes the binding only: the Principal and its key are
 * made first with `POST /auth/identity/principals` and `POST /auth/identity/api-keys/managed`.
 */

const cli = Command.make('core-media-integration').pipe(
  Command.withSubcommands([
    dedicatedWorkloadCommand({
      change: changeCoreMediaIngestEnrollment,
      name: 'ingest',
      registerDescription: 'Let one integration or service Principal upload Core Media',
      revokeDescription: 'End the upload: the Principal reserves and confirms no further asset',
    }),
    dedicatedWorkloadCommand({
      change: changeCoreMediaOwnUploadMetadataEnrollment,
      name: 'own-upload-metadata',
      registerDescription: 'Let one integration or service Principal read the metadata of its own uploads',
      revokeDescription: 'End the reading of its own upload metadata',
    }),
  ]),
);

export const main = Command.run({ version: '1.0.0' })(cli);

if (import.meta.main) {
  NodeRuntime.runMain(
    Layer.build(Layer.effectDiscard(main).pipe(Layer.provide(NodeServices.layer))).pipe(Effect.scoped),
  );
}
