import { Context } from 'effect';
import type { Effect } from 'effect';

import type { PersistenceFailure } from '../database/persistence-failure.ts';

/**
 * Bring existing, unfinished deliveries of one worker due no later than `wakeAt`.
 *
 * The deliveries are addressed by what Core already stores: the tenant, the producer, the topic and the
 * consumer worker of their message, narrowed by exact equality of named top-level text members of the message payload. The
 * payload is the owner's own contract; Core only compares it, so the primitive stays module-agnostic.
 */
export interface OutboxWakeRequest {
  readonly consumerModuleKey: string;
  readonly payloadEquals: Readonly<Record<string, string>>;
  readonly producerModuleKey: string;
  readonly tenantId: string;
  readonly topic: string;
  readonly wakeAt: Date;
  readonly workerKey: string;
}

export interface OutboxWakeService {
  /**
   * Earliest wins: a delivery already due earlier keeps its due time. A pending delivery is moved in place.
   * A delivery claimed right now records the request as a due time after its claim instant, which its own
   * deferral keeps (see the repository settlement), so a wake that lands between the owner's last read and
   * its deferral is not overwritten. It never publishes a message and never creates a delivery.
   * Returns the number of deliveries whose due time changed.
   */
  readonly advance: (request: OutboxWakeRequest) => Effect.Effect<number, PersistenceFailure>;
}

/** Moves the due time of existing Outbox deliveries earlier; see `OutboxWakeService.advance`. */
export class OutboxWake extends Context.Service<OutboxWake, OutboxWakeService>()(
  '@app/core-runtime/outbox/wake/OutboxWake',
) {}
