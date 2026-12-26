import { randomUUID } from 'node:crypto';

import { Effect, Schema } from 'effect';
import { expect } from 'effect-rstest';

import type { Purchasable } from './cart-visibility-world.ts';
import type { World } from './commerce-storefront-world.ts';

/*
 * The Guest visitor of the composed pricing journeys (E29 #2000, #1906): the session its first add issued and the calls of
 * the Cart screen, through the real D24 route. Shared by the journey files; it decides nothing.
 */

export const LineId = Schema.String.pipe(Schema.brand('CartLineId'));
export const VariantId = Schema.String.pipe(Schema.brand('CatalogVariantId'));

const ReadSchema = Schema.Struct({
  amounts: Schema.optionalKey(
    Schema.Struct({
      lines: Schema.Array(Schema.Struct({ amount: Schema.String, lineId: LineId })),
      tax: Schema.optionalKey(Schema.Struct({ amount: Schema.String, kind: Schema.String })),
      termsRef: Schema.String,
      total: Schema.String,
    }),
  ),
  lines: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        lineId: LineId,
        preparation: Schema.Struct({ requestedAmount: Schema.String, resultingAmount: Schema.String }),
        quantity: Schema.Struct({ amount: Schema.String }),
        variantId: VariantId,
      }),
    ),
  ),
  readiness: Schema.optionalKey(
    Schema.Struct({
      blockers: Schema.Array(Schema.Struct({ code: Schema.String, outcome: Schema.optionalKey(Schema.String) })),
      state: Schema.String,
    }),
  ),
  state: Schema.String,
});
export const decodeRead = Schema.decodeUnknownSync(Schema.fromJsonString(ReadSchema));
const AmountsKeysSchema = Schema.Struct({ amounts: Schema.Record(Schema.String, Schema.Json) });
export const decodeAmountsKeys = Schema.decodeUnknownSync(Schema.fromJsonString(AmountsKeysSchema));
const SessionSchema = Schema.Struct({ guest: Schema.optionalKey(Schema.Struct({ guestSessionRef: Schema.String })) });
const decodeSession = Schema.decodeUnknownSync(Schema.fromJsonString(SessionSchema));
const EntrySchema = Schema.Struct({ entry: Schema.String, termsRef: Schema.optionalKey(Schema.String) });
export const decodeEntry = Schema.decodeUnknownSync(Schema.fromJsonString(EntrySchema));

export const CHOICES = 'carts/current/choices';

/** One Guest visitor of the composed world: the session its first add issued, and the calls of the Cart screen. */
export const visitor = (world: World, market: string, bearer: string) => {
  let session: string | null = null;
  const get = (path: string) =>
    world.storefrontCall({ bearer, guestSession: session ?? undefined, path: `${path}?${market}` });
  const post = (path: string, body: Schema.JsonObject, ifMatch?: string) =>
    world.storefrontCall({
      bearer,
      body,
      guestSession: session ?? undefined,
      idempotencyKey: randomUUID(),
      ifMatch,
      method: 'POST',
      path: `${path}?${market}`,
    });
  const remove = (lineId: string, ifMatch: string) =>
    world.storefrontCall({
      bearer,
      guestSession: session ?? undefined,
      idempotencyKey: randomUUID(),
      ifMatch,
      method: 'DELETE',
      path: `carts/current/lines/${lineId}?${market}`,
    });
  const add = (line: Purchasable, amount: string, intent: 'INDEPENDENT' | 'MERGE' = 'MERGE') =>
    Effect.gen(function* adding() {
      const answer = yield* post('carts/current/lines', {
        additions: [
          { intent, productId: line.productId, quantity: { amount, unitId: line.unitId }, variantId: line.variantId },
        ],
      });
      if (session === null && answer.status === 200) {
        session = decodeSession(answer.text).guest?.guestSessionRef ?? null;
      }
      return answer;
    });
  const read = Effect.gen(function* reading() {
    const answer = yield* get('carts/current');
    expect(answer.status, answer.text).toBe(200);
    const view = decodeRead(answer.text);
    return {
      blockers: (view.readiness?.blockers ?? []).map(({ code }) => code),
      etag: answer.headers.get('etag') ?? '',
      lines: view.lines ?? [],
      priced: view.amounts?.lines ?? [],
      state: view.readiness?.state ?? '',
      termsRef: view.amounts?.termsRef ?? '',
      total: view.amounts?.total ?? '',
    };
  });
  return { add, get, post, read, remove };
};

export const sumOf = (amounts: readonly string[]) => amounts.reduce((total, amount) => total + Number(amount), 0);
