/*
 * The production ports of an owner deployment's mandate dispatch (O75, O80, P6): the shipped approvals
 * composition over this process's pool, with the transaction-bound reads a mandate claim and a parked
 * proposal need.
 *
 * A deployment composes `actionMandateDispatchLayer` over these beside `makeActionRuntimeLive`; without
 * them the runtime keeps refusing proposals and mandate requests. The layer stays dependency
 * transparent, so the application root closes the graph.
 */
import { Effect, Layer } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { CoreDatabase } from '../../db/client.ts';
import type { CoreTransaction } from '../../db/types.ts';
import { AccessChangesStore } from '../changes/persistence/store.ts';
import { AccessPrincipalKindSource } from '../enforcement/actor.ts';
import { callerTransactions, requestTransactions } from '../intent/persistence.ts';
import { TenantIntentLoader, joinedTenantIntentLoader } from '../intent/tenant-intent-loader.ts';
import { MandateDispatchPorts } from './action-mandate-dispatch.ts';
import { ApprovalStore, joinedDrizzleApprovalStore } from './drizzle-store.ts';
import { FrozenCommands } from './frozen-command.ts';
import { liveMandateDispatchPorts } from './live-composition.ts';
import type { LiveApprovalServices } from './live-composition.ts';
import { liveApprovalsService } from './service.ts';

const mandateDispatchPorts = Effect.gen(function* liveMandateDispatchPortsEffect() {
  const database = yield* CoreDatabase;
  const crypto = yield* SecureRandom.SecureRandom;
  const frozenCommands = yield* FrozenCommands;
  const records = yield* ApprovalStore;
  const changes = yield* AccessChangesStore;
  const intent = yield* TenantIntentLoader;
  const principalKinds = yield* AccessPrincipalKindSource;
  // The claim and the parked proposal read every authority fact in the owner's own transaction (O75).
  const joined = (transaction: CoreTransaction): LiveApprovalServices => ({
    crypto,
    intent: joinedTenantIntentLoader(transaction),
    join: joined,
    loadRelease: () => changes.loadPublishedCatalog(transaction),
    records: joinedDrizzleApprovalStore({ frozenCommands, transaction }, crypto),
    transactions: callerTransactions(transaction),
  });
  const services: LiveApprovalServices = {
    crypto,
    intent,
    join: joined,
    loadRelease: () => changes.loadPublishedCatalog(),
    records,
    transactions: requestTransactions(database),
  };
  return liveMandateDispatchPorts({
    approvalsFor: (scope) => liveApprovalsService(services, scope),
    database,
    frozenCommands,
    principalKinds,
  });
});

export const MandateDispatchPortsLive = Layer.effect(MandateDispatchPorts, mandateDispatchPorts);
