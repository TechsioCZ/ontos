#!/usr/bin/env node
import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { Effect, Layer } from 'effect';
import { Command } from 'effect/cli';

import { changePublicationIntegrationEnrollment } from '../packages/core-runtime/src/access/workloads/storefront-client-enrollment-store.ts';
import { dedicatedWorkloadCommand } from './dedicated-workload-command.mts';

/*
 * The operator command that makes one `integration` Principal the publication integration of its Tenant, and ends it
 * (#1722). The Channel Publication worker admits every refresh that asks owners with that Principal's managed API key.
 * It binds or revokes the Core workloads `commerce.channel-publication.owner-reads` and
 * `privacy.core.retention-classification-check`; while a binding is active Core lets the Principal act in every selling
 * legal entity of its Tenant, and in none afterwards.
 */

const cli = dedicatedWorkloadCommand({
  change: changePublicationIntegrationEnrollment,
  name: 'channel-publication-integration',
  registerDescription: "Make one integration Principal its Tenant's publication integration",
  revokeDescription: 'End the binding: the worker is admitted no further refresh with this Principal',
});

export const main = Command.run({ version: '1.0.0' })(cli);

if (import.meta.main) {
  NodeRuntime.runMain(
    Layer.build(Layer.effectDiscard(main).pipe(Layer.provide(NodeServices.layer))).pipe(Effect.scoped),
  );
}
