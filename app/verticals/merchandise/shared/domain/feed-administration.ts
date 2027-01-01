/**
 * Staff administration of the storefront product feeds (#2530): the commands of `manage-catalog` and the staff view
 * `feeds` of the records read. The settings themselves are in `@app/merchandise-storefront-contracts/feed-settings`.
 */
import {
  EffectiveFeedSettingsSchema,
  FeedRunSchema,
  FeedSettingsSchema,
  FeedSourceDomainSchema,
  FeedTargetSchema,
  InvalidFeedSettingsSchema,
} from '@app/merchandise-storefront-contracts/feed-settings';
import type { FeedRun, FeedSettings } from '@app/merchandise-storefront-contracts/feed-settings';
import { DateTime, Option, Schema, Struct } from 'effect';

/**
 * Changes the named settings of one feed; a setting left out stays, a list is replaced whole. The envelope's
 * `expectedRevision` is the feed's own `revision` (0 until its first save), never the catalog's.
 */
export const ConfigureFeedSettingsCommandSchema = Schema.TaggedStruct('ConfigureFeedSettings', {
  ...FeedTargetSchema.fields,
  settings: FeedSettingsSchema.mapFields(Struct.map(Schema.optionalKey)).check(
    Schema.makeFilter((settings) => Object.keys(settings).length > 0 || 'Name at least one setting'),
  ),
});
export type ConfigureFeedSettingsCommand = typeof ConfigureFeedSettingsCommandSchema.Type;

/** Asks the storefront to build one active feed now. It applies to any `expectedRevision`. */
export const RequestFeedRunCommandSchema = Schema.TaggedStruct('RequestFeedRun', FeedTargetSchema.fields);
export type RequestFeedRunCommand = typeof RequestFeedRunCommandSchema.Type;

/** One feed as its administration shows it. */
export const FeedAdministrationSchema = Schema.Struct({
  ...EffectiveFeedSettingsSchema.fields,
  lastRun: Schema.optionalKey(FeedRunSchema),
  /** The stored last run does not decode; `lastRun` is absent then. */
  lastRunInvalid: Schema.optionalKey(Schema.Literal(true)),
  /**
   * When the feed is due again; in the past: now. Absent for an inactive feed, before the first reported run and after
   * a failed one, which the storefront retries on its own schedule.
   */
  nextRunAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** The approved choices of `sourceDomain`, the default first. */
  sourceDomains: Schema.Array(
    Schema.Struct({ domain: FeedSourceDomainSchema, origin: Schema.optionalKey(Schema.String) }),
  ),
});
export type FeedAdministration = typeof FeedAdministrationSchema.Type;
export const FeedAdministrationsSchema = Schema.Array(
  Schema.Union([FeedAdministrationSchema, InvalidFeedSettingsSchema]),
);

/** An interval after the last run started unless it failed, or sooner when staff asked for a run since. */
export const nextFeedRunAt = (
  { active, refreshMinutes }: Pick<FeedSettings, 'active' | 'refreshMinutes'>,
  lastRun: Pick<FeedRun, 'result' | 'startedAt'> | undefined,
  runRequestedAt: DateTime.Utc | undefined,
): Option.Option<DateTime.Utc> => {
  const scheduled = Option.fromUndefinedOr(lastRun).pipe(
    Option.filter(({ result }) => result === 'SUCCEEDED'),
    Option.map(({ startedAt }) => DateTime.add(startedAt, { minutes: refreshMinutes })),
  );
  const requested = Option.fromUndefinedOr(runRequestedAt).pipe(
    Option.filter((at) => lastRun === undefined || DateTime.isGreaterThan(at, lastRun.startedAt)),
  );
  return active
    ? Option.zipWith(requested, scheduled, (asked, planned) =>
        DateTime.isLessThan(asked, planned) ? asked : planned,
      ).pipe(
        Option.orElse(() => requested),
        Option.orElse(() => scheduled),
      )
    : Option.none();
};
