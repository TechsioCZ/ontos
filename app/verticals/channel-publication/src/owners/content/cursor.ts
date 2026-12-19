import { PublishedContentSetCursorSchema } from '@app/content-contracts/published-content-set';
import { Option, Result, Schema } from 'effect';

import type { ApplicationRef } from '../../domain/context.ts';
import { ChannelSchema, canonicalKey } from '../../domain/identifiers.ts';
import type { Channel } from '../../domain/identifiers.ts';
import { OpaqueCursorSchema } from '../../ports/outcomes.ts';
import type { OpaqueCursor } from '../../ports/outcomes.ts';
import { CONTENT_READ_SCOPES } from './scope.ts';
import type { ContentReadScope } from './scope.ts';

/*
 * The one opaque cursor of a Content traversal as the ports see it (#1722). A set cursor of Content is valid only for
 * the context and filters it was issued for, and a Tenant cursor is never carried to a Channel or a Storefront. The port
 * cursor therefore names the application and Channel it belongs to, the scope being read and what the earlier scopes of
 * the same traversal proved; a cursor presented for another application or Channel is foreign and is refused before any
 * owner is asked. Nothing here is a secret or a signature: Content validates its own cursor, and this wrapper only keeps
 * Channel Publication from reusing one across applications.
 *
 * Trust boundary: `proven` and `unsettled` ride in the cursor, so whoever holds it can edit them. That is acceptable only
 * while the holder is the one worker that issued it and never a caller of any API; a cursor that crosses a public or
 * staff boundary must be replaced by a server-side record (or signed) before it is used, because an edited state claims
 * a completeness no read proved. No adapter that hands this cursor to a caller exists today.
 */

const ScopeSchema = Schema.Literals(CONTENT_READ_SCOPES);

/** What the finished scopes of a traversal proved. A scope that finished without completeness proves nothing. */
const ScopeProofSchema = Schema.Struct({
  /** Earliest moment an owner's confirmation of the scope stops holding (`nextApplicabilityBoundary`). */
  boundary: Schema.optionalKey(Schema.DateTimeUtcFromString),
  /** When the owner stated the scope's completeness. */
  observedAt: Schema.DateTimeUtcFromString,
  /** The Content change position the scope's last page was read at. */
  position: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  scope: ScopeSchema,
});
export type ScopeProof = typeof ScopeProofSchema.Type;

const SetCursorStateSchema = Schema.Struct({
  application: Schema.String,
  channel: ChannelSchema,
  /** Content's own cursor inside the scope being read; absent at the start of a scope. */
  inner: Schema.optionalKey(PublishedContentSetCursorSchema),
  kind: Schema.Literal('set'),
  /** Scopes already finished with an owner statement of completeness. */
  proven: Schema.Array(ScopeProofSchema),
  scope: ScopeSchema,
  /** An entry of the traversal was in conflict, or a finished scope gave no completeness: the set is not established. */
  unsettled: Schema.Boolean,
  v: Schema.Literal(1),
});
export type SetCursorState = typeof SetCursorStateSchema.Type;

const ChangesPositionStateSchema = Schema.Struct({
  application: Schema.String,
  channel: ChannelSchema,
  kind: Schema.Literal('changes'),
  position: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /**
   * The scope the position is read on from. Content's positions name no context, so a kept one is bound here; the name
   * of one change carries none, so the scopes that all list it record it once.
   */
  scope: Schema.optionalKey(ScopeSchema),
  v: Schema.Literal(1),
});
type ChangesPositionState = typeof ChangesPositionStateSchema.Type;

const CursorStateSchema = Schema.Union([SetCursorStateSchema, ChangesPositionStateSchema]);

const CursorCodec = Schema.StringFromBase64Url.pipe(Schema.decodeTo(Schema.fromJsonString(CursorStateSchema)));
const encodeState = Schema.encodeOption(CursorCodec);
const decodeState = Schema.decodeUnknownResult(CursorCodec);
const isOpaque = Schema.is(OpaqueCursorSchema);

/** The identity a cursor is bound to: both identifiers of the application and the Channel. */
const bindingOf = (application: ApplicationRef, channel: Channel) => ({
  application: canonicalKey(application.storefrontApplicationId, application.storefrontAppId),
  channel,
});

/** Why a presented cursor cannot be used. `FOREIGN` belongs to another application or Channel or is not ours at all. */
const CursorRefusalSchema = Schema.Literals(['FOREIGN', 'KIND']);
type CursorRefusal = typeof CursorRefusalSchema.Type;

/** Wraps a state as the port's opaque cursor; `None` when it does not fit the bound the port gives a cursor. */
const wrap = (state: SetCursorState | ChangesPositionState): Option.Option<OpaqueCursor> =>
  Option.flatMap(encodeState(state), (text) =>
    isOpaque(text) ? Option.some(OpaqueCursorSchema.make(text)) : Option.none(),
  );

const startSetCursor = (application: ApplicationRef, channel: Channel): SetCursorState => ({
  ...bindingOf(application, channel),
  kind: 'set',
  proven: [],
  scope: 'TENANT',
  unsettled: false,
  v: 1,
});

export const encodeSetCursor = (state: SetCursorState): Option.Option<OpaqueCursor> => wrap(state);

/** The cursor of a traversal read for this application and Channel, or why it cannot be used. */
export const decodeSetCursor = (
  cursor: OpaqueCursor | undefined,
  application: ApplicationRef,
  channel: Channel,
): Result.Result<SetCursorState, CursorRefusal> => {
  if (cursor === undefined) {
    return Result.succeed(startSetCursor(application, channel));
  }
  const decoded = decodeState(cursor);
  if (Result.isFailure(decoded)) {
    return Result.fail('FOREIGN');
  }
  const state = decoded.success;
  if (state.kind !== 'set') {
    return Result.fail('KIND');
  }
  const bound = bindingOf(application, channel);
  return state.application === bound.application && state.channel === bound.channel
    ? Result.succeed(state)
    : Result.fail('FOREIGN');
};

export const encodeChangesPosition = (
  application: ApplicationRef,
  channel: Channel,
  position: number,
  scope?: ContentReadScope,
): Option.Option<OpaqueCursor> => {
  const state = { ...bindingOf(application, channel), kind: 'changes' as const, position, v: 1 as const };
  return wrap(scope === undefined ? state : { ...state, scope });
};

/** The Content change position a cursor holds, only for this application, Channel and scope. */
export const decodeChangesPosition = (
  cursor: OpaqueCursor | undefined,
  application: ApplicationRef,
  channel: Channel,
  scope: ContentReadScope,
): Result.Result<number, CursorRefusal> => {
  if (cursor === undefined) {
    return Result.succeed(0);
  }
  const decoded = decodeState(cursor);
  if (Result.isFailure(decoded)) {
    return Result.fail('FOREIGN');
  }
  const state = decoded.success;
  if (state.kind !== 'changes') {
    return Result.fail('KIND');
  }
  const bound = bindingOf(application, channel);
  return state.application === bound.application && state.channel === bound.channel && state.scope === scope
    ? Result.succeed(state.position)
    : Result.fail('FOREIGN');
};
