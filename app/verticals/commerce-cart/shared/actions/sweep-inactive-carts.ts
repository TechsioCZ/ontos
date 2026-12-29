import { Schema } from 'effect';

/** The most OPEN Carts one sweep examines; a larger backlog is swept by running the Action again. */
export const SWEEP_INACTIVE_CARTS_MAX_BATCH = 100;
export const SWEEP_INACTIVE_CARTS_DEFAULT_BATCH = 50;

export const SweepInactiveCartsPayloadSchema = Schema.Struct({
  batchSize: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ maximum: SWEEP_INACTIVE_CARTS_MAX_BATCH, minimum: 1 })),
  ),
});
export type SweepInactiveCartsPayload = typeof SweepInactiveCartsPayloadSchema.Type;

export const SweepInactiveCartsResultSchema = Schema.Struct({
  /** Carts closed by this run, each on the exact revision that was evaluated. */
  closed: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** Carts past their boundary that changed or closed before this run could close them; left as they are. */
  changedConcurrently: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** Carts the run examined. */
  examined: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** Carts the run could not read, decode or close; each is left as it is and the run went on with the others. */
  failed: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** True when the batch was full: more Carts past their boundary may remain, so the Action may be run again. */
  more: Schema.Boolean,
});
