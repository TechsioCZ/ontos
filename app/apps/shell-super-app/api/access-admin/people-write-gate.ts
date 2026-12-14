import { Context, Layer } from 'effect';

import type { AccessChangesWriteGate } from './write-gate.ts';
import { closedWriteGate } from './write-gate.ts';

/**
 * The gate of the "Lidé" writes, separate from the Novinky one so one surface's proof never opens the
 * other. They stay closed until a real-gate suite of their own proves them.
 */
export class AccessPeopleWriteAvailability extends Context.Service<
  AccessPeopleWriteAvailability,
  AccessChangesWriteGate
>()('@app/shell-super-app/api/access-admin/people-write-gate/AccessPeopleWriteAvailability') {}

export const AccessPeopleWritesClosedLive: Layer.Layer<AccessPeopleWriteAvailability> = Layer.succeed(
  AccessPeopleWriteAvailability,
  closedWriteGate,
);
