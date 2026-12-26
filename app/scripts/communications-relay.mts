#!/usr/bin/env node
import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { Effect, Layer } from 'effect';
import { Command } from 'effect/cli';

import {
  changeCommunicationsHandoffRelayEnrollment,
  changeInvitationRelayEnrollment,
  changePortalAuthRelayEnrollment,
} from '../packages/core-runtime/src/access/workloads/storefront-client-enrollment-store.ts';
import { dedicatedWorkloadCommand } from './dedicated-workload-command.mts';

/*
 * The operator command that makes one `integration` Principal a Communications relay of its Tenant, and ends it (#2379).
 * Each subcommand names one relay and binds or revokes exactly that relay's workloads, so no key is ever typed in. The
 * command writes the binding only: the Principal and its key are made first with `POST /auth/identity/principals` and
 * `POST /auth/identity/api-keys/managed`, and the key goes to the deployment variable of that relay.
 */

const operatorAudience = 'shell-super-app';
const cli = Command.make('communications-relay').pipe(
  Command.withSubcommands([
    dedicatedWorkloadCommand({
      change: changeCommunicationsHandoffRelayEnrollment,
      name: 'handoff',
      operatorAudience,
      registerDescription: 'Let one integration Principal queue the handoff of the messages Communications accepted',
      revokeDescription: 'End this Principal’s Communications handoff relay bindings',
    }),
    dedicatedWorkloadCommand({
      change: changePortalAuthRelayEnrollment,
      name: 'portal-auth',
      operatorAudience,
      registerDescription: 'Let one integration Principal pass the committed Portal Auth requests to Communications',
      revokeDescription: 'End this Principal’s Portal Auth relay bindings',
    }),
    dedicatedWorkloadCommand({
      change: changeInvitationRelayEnrollment,
      name: 'invitation',
      operatorAudience,
      registerDescription:
        'Let one integration Principal pass the committed Counterparty invitations to Communications',
      revokeDescription: 'End this Principal’s invitation relay bindings',
    }),
  ]),
);

export const main = Command.run({ version: '1.0.0' })(cli);

if (import.meta.main) {
  NodeRuntime.runMain(
    Layer.build(Layer.effectDiscard(main).pipe(Layer.provide(NodeServices.layer))).pipe(Effect.scoped),
  );
}
