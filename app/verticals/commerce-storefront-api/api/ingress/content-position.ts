/**
 * The change position of a Channel or Storefront Content scope. Content's own position is the Tenant's bare change
 * counter, which cannot tell one scope from another, so a position kept for one Storefront would be accepted for the
 * next and its feed would state `complete` from a point that Storefront never reached (#2230, R8). The edge therefore
 * hands a scoped position out as the same kind of whole number, bound to the verified Tenant, application, company,
 * scope and Channel by a keyed check in its low bits. It opens only for that context, and the owner is asked with its
 * own counter. The Tenant scope is not touched: its position is the plain Tenant number it always was.
 *
 * `0`, the start of a feed, is no position of any scope: it is stated and opened as `0` everywhere.
 *
 * What the seal is, and is not (review m2):
 * - It is a correctness guard, not authentication. The check is 20 bits, so a guess succeeds with probability 2^-20 per
 *   request; only the holder of the credential can try, and only to reach a state it reaches by asking `after=0`. Never
 *   read it as a security boundary.
 * - The owner's counter is the high part (`position = floor(sealed / 2^20)`) and so is still visible: every scoped
 *   answer discloses the Tenant-wide change count, as the Tenant feed always has.
 * - The binding includes the selling legal entity although the owner's counter is the Tenant's, so a storefront with
 *   several selling legal entities keeps one position for each, per scope, as it keeps one cursor for each.
 * - It is derived from `ONTOS_STOREFRONT_CURSOR_KEY`: after a rotation every position held is refused as
 *   `REQUEST_INVALID`, and the client restarts from `0` (deployment: DEPLOYMENT.md).
 * - Beyond `OWNER_POSITION_MAXIMUM` (about 8.6e9 changes of one Tenant) a scoped feed answers `503` for good.
 */
import { Config, Effect, Redacted, Schema } from 'effect';
import { Mac } from 'effect/crypto';
import { Base64 } from 'effect/encoding';

import type { ContentScopeBinding } from './content-cursor.ts';

const CHECK_BITS = 20;
const SCALE = 2 ** CHECK_BITS;
/** The largest owner position whose scoped form is still a safe integer. */
const OWNER_POSITION_MAXIMUM = Math.floor(Number.MAX_SAFE_INTEGER / SCALE) - 1;
const KEY_LABEL = 'ontos.storefront.content-position.key.v1';
const CONTEXT_LABEL = 'ontos.storefront.content-position.v1';

const utf8 = new TextEncoder();
const encodeContext = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Array(Schema.Union([Schema.String, Schema.Number]))),
);

/** A scoped position the owner's counter does not fit in, or a presented one that is not this context's. */
export class ContentPositionRefused extends Schema.TaggedError<ContentPositionRefused>()(
  'ContentPositionRefused',
  {},
) {}

/**
 * The deployment's cursor key, derived once more for this one use, so the check shares no key with the sealed cursors
 * of the same deployment.
 */
export const contentPositionKey = Config.Redacted('ONTOS_STOREFRONT_CURSOR_KEY').pipe(
  Effect.flatMap((encoded) => encoded.pipe(Redacted.value, Base64.decode, Effect.fromResult)),
  Effect.flatMap((bytes) => Mac.key(Mac.hmacSha256, bytes)),
  Effect.flatMap((root) => Mac.Mac.pipe(Effect.flatMap((mac) => mac.sign(root, utf8.encode(KEY_LABEL))))),
  Effect.flatMap((derived) => Mac.key(Mac.hmacSha256, derived)),
);

const checkOf = Effect.fn('ContentPosition.check')(function* check(
  key: Mac.Key,
  binding: ContentScopeBinding,
  position: number,
) {
  const mac = yield* Mac.Mac;
  const data = yield* encodeContext([
    CONTEXT_LABEL,
    binding.tenantId,
    binding.storefrontAppId,
    binding.sellingLegalEntityId,
    binding.scope,
    binding.channel,
    position,
  ]).pipe(Effect.orDie);
  const [first = 0, second = 0, third = 0] = yield* mac.sign(key, utf8.encode(data)).pipe(Effect.orDie);
  return first * 4096 + second * 16 + Math.floor(third / 16);
});

/** The position the owner stated, as the client may keep it: unchanged for the Tenant scope. */
export const sealContentPosition = Effect.fn('ContentPosition.seal')(function* seal(
  key: Mac.Key,
  binding: ContentScopeBinding,
  position: number,
) {
  // `0` is the start of every feed and opens everywhere, so sealing it would add nothing but hide "no change yet".
  if (binding.scope === 'TENANT' || position === 0) {
    return position;
  }
  if (position > OWNER_POSITION_MAXIMUM) {
    return yield* new ContentPositionRefused();
  }
  return position * SCALE + (yield* checkOf(key, binding, position));
});

/** The owner's position of one a client presents, or a refusal of one this context did not hand out. */
export const openContentPosition = Effect.fn('ContentPosition.open')(function* open(
  key: Mac.Key,
  binding: ContentScopeBinding,
  presented: number,
) {
  if (binding.scope === 'TENANT' || presented === 0) {
    return presented;
  }
  const position = Math.floor(presented / SCALE);
  if (position > OWNER_POSITION_MAXIMUM || (yield* checkOf(key, binding, position)) !== presented % SCALE) {
    return yield* new ContentPositionRefused();
  }
  return position;
});
