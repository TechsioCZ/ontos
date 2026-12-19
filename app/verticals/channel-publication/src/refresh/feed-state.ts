import { and, eq, gt, isNull, lte, ne, or } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { Context, Effect, Layer, Option, Schema } from 'effect';

import { ChannelPublicationDatabase } from '../database/client.ts';
import {
  configurationEntries,
  configurationVersions,
  publicationItems,
  recipientOfferKeys,
  recipientRegistrationClaims,
} from '../database/schema.ts';
import type { LifecycleUnavailable } from '../../shared/lifecycle-errors.ts';
import { RecipientRegistrationSchema } from '../domain/registration.ts';
import { ConfigurationKindSchema, FeedStatePort, assembleFeedConfiguration } from '../feeds/configuration.ts';
import { FeedStateRefused } from '../feeds/feed-state-refused.ts';
import { withLifecyclePersistenceFailure } from '../lifecycle/persistence-failure.ts';
import type { LifecycleTransaction } from '../lifecycle/transaction.ts';
import { tenantTransactionOn } from './tenant-transaction.ts';

/*
 * The database side of the feed state (#1729, #1732): a target's configuration at one version and the recipient offer
 * keys already held. The port names no Tenant, so the worker states the Tenant of the build around it; without one
 * nothing is read.
 */

export const FeedStateTenant = Context.Reference<Option.Option<string>>(
  '@app/channel-publication/refresh/feed-state/FeedStateTenant',
  { defaultValue: () => Option.none() },
);

/** The stored state could not be used. The reason names the kind of failure and none of the stored values. */
const unavailable = ({ _tag }: { readonly _tag: string }) =>
  new FeedStateRefused({ cause: 'STATE_UNAVAILABLE', reason: `the stored feed state could not be read (${_tag})` });

const HELD_KEY_FIELDS = {
  externalId: recipientOfferKeys.externalId,
  identityKey: publicationItems.identityKey,
  targetId: recipientOfferKeys.targetId,
} as const;

/** Held keys with the item each is held for, as the conditions select them. */
const heldKeys = (transaction: LifecycleTransaction, ...conditions: readonly SQL[]) =>
  transaction
    .select(HELD_KEY_FIELDS)
    .from(recipientOfferKeys)
    .innerJoin(
      publicationItems,
      and(
        eq(publicationItems.tenantId, recipientOfferKeys.tenantId),
        eq(publicationItems.id, recipientOfferKeys.itemId),
      ),
    )
    .where(
      and(
        eq(recipientOfferKeys.tenantId, transaction.scope.tenantId),
        eq(recipientOfferKeys.state, 'HELD'),
        ...conditions,
      ),
    )
    .orderBy(recipientOfferKeys.externalId);

/** The rows of one configuration version: the version itself, the held registration and the entries in force. */
const configurationRows = (targetId: string, version: number) =>
  Effect.fn('FeedState.configurationRows')(function* readRows(transaction: LifecycleTransaction) {
    const { tenantId } = transaction.scope;
    // One connection: the reads run one after another.
    const [[stated], [claim], entries] = yield* Effect.all(
      [
        transaction
          .select({ version: configurationVersions.version })
          .from(configurationVersions)
          .where(
            and(
              eq(configurationVersions.tenantId, tenantId),
              eq(configurationVersions.targetId, targetId),
              eq(configurationVersions.version, version),
            ),
          ),
        transaction
          .select()
          .from(recipientRegistrationClaims)
          .where(
            and(
              eq(recipientRegistrationClaims.tenantId, tenantId),
              eq(recipientRegistrationClaims.targetId, targetId),
              eq(recipientRegistrationClaims.state, 'HELD'),
            ),
          ),
        transaction
          .select({
            kind: configurationEntries.kind,
            subjectKey: configurationEntries.subjectKey,
            value: configurationEntries.value,
          })
          .from(configurationEntries)
          .where(
            and(
              eq(configurationEntries.tenantId, tenantId),
              eq(configurationEntries.targetId, targetId),
              lte(configurationEntries.introducedVersion, version),
              or(isNull(configurationEntries.retiredVersion), gt(configurationEntries.retiredVersion, version)),
            ),
          ),
      ],
      { concurrency: 1 },
    );
    return { claim, entries, stated };
  }, withLifecyclePersistenceFailure);

/** One read in the Tenant transaction of the build, and only when the build stated its Tenant. */
const readFor = Effect.fn('FeedState.read')(function* readFor<Value>(
  database: typeof ChannelPublicationDatabase.Service,
  query: (transaction: LifecycleTransaction) => Effect.Effect<Value, typeof LifecycleUnavailable.Type>,
) {
  const tenantId = yield* FeedStateTenant;
  if (Option.isNone(tenantId)) {
    return yield* unavailable({ _tag: 'NoTenantStated' });
  }
  return yield* tenantTransactionOn(database, tenantId.value, query).pipe(Effect.mapError(unavailable));
});

export const FeedStatePortDatabaseLive = Layer.effect(
  FeedStatePort,
  Effect.gen(function* feedStateOverDatabase() {
    const database = yield* ChannelPublicationDatabase;
    const readHeld = (...conditions: readonly SQL[]) =>
      readFor(database, (transaction) => heldKeys(transaction, ...conditions).pipe(withLifecyclePersistenceFailure));

    return {
      configuration: Effect.fn('FeedState.configuration')(function* configuration(targetId, version) {
        const { claim, entries, stated } = yield* readFor(database, configurationRows(targetId, version));
        if (stated === undefined || claim === undefined) {
          return yield* new FeedStateRefused({
            cause: 'CONFIGURATION_INVALID',
            reason: 'the target has no held recipient registration at this configuration version',
          });
        }
        const identity = {
          accountKey: claim.accountKey,
          sourceKey: claim.sourceKey,
          targetCountry: claim.targetCountry,
        };
        const registration = yield* Schema.decodeUnknownEffect(RecipientRegistrationSchema)(
          claim.feedLabel === null ? identity : { ...identity, feedLabel: claim.feedLabel },
        ).pipe(Effect.mapError(unavailable));
        const rows = yield* Effect.forEach(
          entries,
          (entry) =>
            Schema.decodeUnknownEffect(ConfigurationKindSchema)(entry.kind).pipe(
              Effect.mapError(unavailable),
              Effect.map((kind) => ({ kind, subjectKey: entry.subjectKey, value: entry.value })),
            ),
          { concurrency: 1 },
        );
        return yield* assembleFeedConfiguration(registration, rows);
      }),
      heldOfferKeys: (namespace) => readHeld(eq(recipientOfferKeys.namespace, namespace)),
      heldOfferKeysOutside: (targetId, namespace) =>
        readHeld(eq(recipientOfferKeys.targetId, targetId), ne(recipientOfferKeys.namespace, namespace)),
    };
  }),
);
