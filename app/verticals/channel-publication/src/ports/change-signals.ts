import { Context, Effect, Layer, Schema } from 'effect';

import { ApplicationRefSchema, OwnerKeySchema } from '../domain/context.ts';
import { ChannelSchema, PublicationTenantIdSchema } from '../domain/identifiers.ts';
import {
  capabilityMissing,
  OpaqueCursorSchema,
  OwnerEvidenceSchema,
  OwnerRefusedSchema,
  UnverifiableSchema,
} from './outcomes.ts';
import type { OpaqueCursor } from './outcomes.ts';

/*
 * What an owner says changed (#1722, #1723). A signal narrows what to rebuild; it never proves that nothing else
 * changed, and a lost or delayed signal is found by the scheduled revalidation. A position the owner no longer knows
 * is a lost signal, not an empty answer.
 */

/** The canonical identity key of an item, as `itemIdentityKey` states it. */
export const ItemKeySchema = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(2000)).pipe(
  Schema.brand('PublicationItemKey'),
);

/** What a change is about: one item by its identity key, or everything of an application. */
const ChangeScopeSchema = Schema.Union([
  Schema.TaggedStruct('ChangedItem', { itemKey: ItemKeySchema }),
  Schema.TaggedStruct('ChangedApplication', { application: ApplicationRefSchema }),
]);

const ChangeSignalSchema = Schema.Struct({
  observedAt: Schema.DateTimeUtc,
  owner: OwnerKeySchema,
  position: OpaqueCursorSchema,
  scope: ChangeScopeSchema,
});
export type ChangeSignal = typeof ChangeSignalSchema.Type;

/**
 * What one change feed is asked about: the owner, the application, the Channel and the scope the caller keeps a position
 * for. An owner's cursor is bound to the application and the Channel only (the Content cursor encodes exactly those), so
 * a position of one scope is not refused by the owner when it is used for another: the caller keeps one position per
 * scope, and the scope is part of the question so an adapter can read only what that scope covers.
 */
const ChangeReadSchema = Schema.Struct({
  application: ApplicationRefSchema,
  channel: ChannelSchema,
  owner: OwnerKeySchema,
  scope: Schema.Literals(['TENANT', 'CHANNEL', 'STOREFRONT']),
  tenantId: PublicationTenantIdSchema,
});
export type ChangeRead = typeof ChangeReadSchema.Type;

/**
 * One page of signals. Either more pages remain and `next` continues the read, or the read is finished and `resume` is
 * the position to ask from next time. Exactly one of them is present: each form refuses the other's key, so a finished
 * read can never be mistaken for a page that has a successor, and a page that carries both does not decode.
 */
export const ChangePageSchema = Schema.Union([
  Schema.Struct({
    next: OpaqueCursorSchema,
    resume: Schema.optionalKey(Schema.Never),
    signals: Schema.Array(ChangeSignalSchema),
  }),
  Schema.Struct({
    next: Schema.optionalKey(Schema.Never),
    resume: OpaqueCursorSchema,
    signals: Schema.Array(ChangeSignalSchema),
  }),
]);

const ChangeSignalsOutcomeSchema = Schema.Union([
  Schema.TaggedStruct('Usable', { evidence: OwnerEvidenceSchema, value: ChangePageSchema }),
  /** The owner no longer knows the position: everything of the owner is revalidated. */
  Schema.TaggedStruct('SignalPositionLost', { evidence: OwnerEvidenceSchema }),
  UnverifiableSchema,
  OwnerRefusedSchema,
]);
type ChangeSignalsOutcome = typeof ChangeSignalsOutcomeSchema.Type;

export class ChangeSignalsPort extends Context.Service<
  ChangeSignalsPort,
  {
    readonly changesSince: (read: ChangeRead, position?: OpaqueCursor) => Effect.Effect<ChangeSignalsOutcome>;
  }
>()('@app/channel-publication/ports/change-signals/ChangeSignalsPort') {}

export const ChangeSignalsPortUnavailable = Layer.succeed(ChangeSignalsPort, {
  changesSince: () => Effect.succeed(capabilityMissing('ChangeSignalsPort.changesSince')),
});
