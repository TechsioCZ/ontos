#!/usr/bin/env node
/**
 * Lifts the AKROS shop's order numbers above those ABRA already holds. Run it after a restore or copy of the database:
 * ABRA is not rolled back with it, and Symmy takes a number ABRA already holds for an imported order, so a number given
 * out twice is an order that never reaches ABRA.
 *
 *   node scripts/zerops/order-number-floor.mts --series OBJ-2027- --abra-highest 57            prints what it would do
 *   node scripts/zerops/order-number-floor.mts --series OBJ-2027- --abra-highest 57 --apply
 *
 * `--abra-highest` is the highest number of that series this shop has in ABRA (`receivedorders.externalnumber`). The next
 * order is numbered above it and above every order stored here. A floor only rises (a database trigger refuses anything
 * else). Runs in the app container.
 */
import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { Config, Console, Effect, Layer, Schema } from 'effect';
import { Command, Flag } from 'effect/cli';
import { Reactivity } from 'effect/reactivity';

export class OrderNumberFloorRefused extends Schema.TaggedError<OrderNumberFloorRefused>()('OrderNumberFloorRefused', {
  reason: Schema.String,
}) {}
const refuse = (reason: string) => new OrderNumberFloorRefused({ reason });

/** One transaction holding the company row, as every order does, so no order is numbered in between. */
export const raiseOrderNumberFloor = Effect.fn('OrderNumberFloor.raise')(function* raiseOrderNumberFloor(input: {
  readonly abraHighest: number;
  readonly apply: boolean;
  readonly legalEntityId: string;
  readonly series: string;
}) {
  if (!/^OBJ-\d{4}-$/u.test(input.series)) {
    return yield* refuse('--series must be one year of order numbers, such as OBJ-2027-');
  }
  if (!Number.isSafeInteger(input.abraHighest) || input.abraHighest < 0) {
    return yield* refuse('--abra-highest must be a whole number, 0 when ABRA has none');
  }
  const numbered = `^${input.series}[0-9]+$`;
  const sql = yield* PgClient.PgClient;
  return yield* sql.withTransaction(
    Effect.gen(function* raise() {
      const heads = yield* sql<{ readonly floor: number; readonly tenantId: string }>`
        select tenant_id::text as "tenantId", coalesce((order_number_floors ->> ${input.series})::int, 0) as floor
        from demo_merchandise.catalog_heads where legal_entity_id = ${input.legalEntityId}::uuid for update`;
      const [head] = heads;
      if (head === undefined || heads.length > 1) {
        return yield* refuse(`the AKROS company has ${String(heads.length)} catalogs here instead of one`);
      }
      const [stored] = yield* sql<{ readonly highest: number }>`
        select coalesce(max(substring(number from ${input.series.length + 1}::int)::int), 0) as highest
        from demo_merchandise.orders
        where tenant_id = ${head.tenantId}::uuid and legal_entity_id = ${input.legalEntityId}::uuid
          and number ~ ${numbered}`;
      const floor = Math.max(head.floor, input.abraHighest);
      if (input.apply) {
        yield* sql`
          update demo_merchandise.catalog_heads
          set order_number_floors = order_number_floors || jsonb_build_object(${input.series}::text, ${floor}::int)
          where tenant_id = ${head.tenantId}::uuid and legal_entity_id = ${input.legalEntityId}::uuid`;
      }
      return { floor, next: Math.max(floor, stored?.highest ?? 0) + 1, previousFloor: head.floor };
    }),
  );
});

const command = Command.make(
  'order-number-floor',
  {
    abraHighest: Flag.Int('abra-highest'),
    apply: Flag.Boolean('apply').pipe(Flag.withDefault(false)),
    series: Flag.String('series'),
  },
  Effect.fn('OrderNumberFloor.run')(function* run(flags) {
    const legalEntityId = yield* Config.String('ONTOS_AKROS_STOREFRONT_LEGAL_ENTITY_ID');
    const { floor, next, previousFloor } = yield* raiseOrderNumberFloor({ ...flags, legalEntityId });
    return yield* Console.log(
      `${flags.apply ? 'recorded' : 'would record'}: floor of ${flags.series} ${String(previousFloor)} -> ${String(floor)}; the next order is ${flags.series}${String(next).padStart(4, '0')}`,
    );
  }),
);

const admin = Layer.effect(
  PgClient.PgClient,
  Effect.gen(function* admin() {
    return yield* PgClient.makeClient({ url: yield* Config.Redacted('DATABASE_ADMIN_URL') });
  }),
).pipe(Layer.provide(Reactivity.layer));

if (import.meta.main) {
  NodeRuntime.runMain(
    Command.run(command.pipe(Command.provide(admin)), { version: '1.0.0' }).pipe(
      Effect.scoped,
      Effect.tapError((failure) =>
        Console.error(
          `order number floor not recorded: ${Schema.is(OrderNumberFloorRefused)(failure) ? failure.reason : 'the database or a setting did not answer'}`,
        ),
      ),
      Effect.provide(NodeServices.layer),
    ),
  );
}
