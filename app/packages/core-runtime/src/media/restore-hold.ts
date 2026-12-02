import { Config, ConfigProvider, Context, Effect, Layer, Option, Schema } from 'effect';

import { loadDotEnvProvider } from '../environment/dotenv-provider.ts';
import { APP_ENV_PATH } from '../environment/workspace-environment.ts';
import { mediaUnavailable } from './errors.ts';
import type { MediaUnavailable } from './errors.ts';

/*
 * The restore hold of Core Media (#1792, #1557): a per-tenant switch, stated by the deployment, that withholds the
 * stored bytes of a tenant until an operator has reconciled that tenant after a database or object-store restore.
 *
 * Why deployment configuration and not a table: a database restore rolls a database row back to the time of its
 * backup, so a hold kept in the database could vanish with the very restore it guards. The key lives beside the
 * object store keys and is read once when the host boots.
 *
 * `CORE_MEDIA_RESTORE_HOLD` is a JSON array of entries `{ "tenantId": "<uuid>" | "*", "reconciliationRef"?: "<ref>" }`:
 * - an entry without `reconciliationRef` HOLDS that tenant (`*` holds every tenant that has no entry of its own);
 * - an entry with one is LIFTED: the operator recorded the reference of the reconciliation that released it. A tenant's
 *   own entry wins over `*`. The reference is an opaque operator reference (a ticket or record number): nothing here
 *   judges it, it only has to exist, and it is logged when the host boots.
 * - unset or empty means no hold: the normal state of an environment nobody restored;
 * - anything else that cannot be read exactly (bad JSON, an unknown field, a tenant that is not a UUID, a blank or
 *   malformed reference, a tenant named twice, an unreadable root environment file) holds EVERY tenant. A mistake in
 *   the key must never release bytes.
 *
 * A held tenant is `MediaUnavailable` at the download, the byte source and Current: no row, no object and no
 * provider is read for it, and what it answers is the same for an existing asset and an absent one. The hold says
 * nothing about the bytes: it is not corruption, it deletes, re-pins and records nothing, and it grants nothing.
 */

const RESTORE_HOLD_KEY = 'CORE_MEDIA_RESTORE_HOLD';

export type MediaRestoreHoldEnvironment = Readonly<Partial<Record<typeof RESTORE_HOLD_KEY, string>>>;

const ALL_TENANTS = '*';
const TenantUuidSchema = Schema.String.check(Schema.isUUID());
/** Printable, no whitespace, starts alphanumeric: safe to log and to quote in a runbook. */
const ReconciliationRefSchema = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._:/#-]{2,127}$/u));

const HoldEntrySchema = Schema.Struct({
  reconciliationRef: Schema.optionalKey(ReconciliationRefSchema),
  tenantId: Schema.Union([Schema.Literal(ALL_TENANTS), TenantUuidSchema]),
});
const HoldDocumentSchema = Schema.fromJsonString(Schema.Array(HoldEntrySchema));

/** `held`, or the reference of the reconciliation that lifted the hold. */
type HoldState = { readonly kind: 'held' } | { readonly kind: 'lifted'; readonly reconciliationRef: string };

interface HoldEntry {
  readonly state: HoldState;
  /** Lower case for a uuid, or `*`. */
  readonly tenantId: string;
}

export type MediaRestoreHoldPolicy =
  | { readonly kind: 'invalid' }
  | { readonly entries: readonly HoldEntry[]; readonly kind: 'configured' };

const MediaRestoreHoldVerdictSchema = Schema.Literals(['allowed', 'config_invalid', 'held']);
type MediaRestoreHoldVerdict = typeof MediaRestoreHoldVerdictSchema.Type;

const NO_HOLD: MediaRestoreHoldPolicy = { entries: [], kind: 'configured' };

const stateOf = (entry: typeof HoldEntrySchema.Type): HoldState =>
  entry.reconciliationRef === undefined
    ? { kind: 'held' }
    : { kind: 'lifted', reconciliationRef: entry.reconciliationRef };

/** Reads the key's text. Pure and total: whatever it cannot read exactly is the policy that holds every tenant. */
export const parseRestoreHold = (text: string | undefined): MediaRestoreHoldPolicy => {
  if (text === undefined || text.trim().length === 0) {
    return NO_HOLD;
  }
  const decoded = Schema.decodeUnknownOption(HoldDocumentSchema, { onExcessProperty: 'error' })(text);
  if (Option.isNone(decoded)) {
    return { kind: 'invalid' };
  }
  const entries = decoded.value.map((entry) => ({ state: stateOf(entry), tenantId: entry.tenantId.toLowerCase() }));
  // A tenant named twice would be both held and lifted: refuse to choose.
  const named = entries.map(({ tenantId }) => tenantId);
  return named.every((tenantId, index) => named.indexOf(tenantId) === index)
    ? { entries, kind: 'configured' }
    : { kind: 'invalid' };
};

/** What the policy says about one tenant. A tenant's own entry wins over `*`; no entry means no hold. */
export const restoreHoldVerdict = (policy: MediaRestoreHoldPolicy, tenantId: string): MediaRestoreHoldVerdict => {
  if (policy.kind === 'invalid') {
    return 'config_invalid';
  }
  const entryFor = (name: string) => policy.entries.find((entry) => entry.tenantId === name)?.state;
  const state = entryFor(tenantId.toLowerCase()) ?? entryFor(ALL_TENANTS);
  return state?.kind === 'held' ? 'held' : 'allowed';
};

export interface MediaRestoreHoldService {
  /**
   * Succeeds only for a tenant that is not held. A held tenant, and every tenant while the key is unreadable, is
   * `MediaUnavailable`: retryable once the operator has lifted the hold, and never evidence about the bytes.
   */
  readonly assertReleased: (tenantId: string) => Effect.Effect<void, MediaUnavailable>;
}

/**
 * The hold a host must provide wherever it serves the bytes of Core Media. It is required, not defaulted: a host that
 * forgets to compose it does not compile, instead of silently serving a restored tenant.
 */
export class MediaRestoreHold extends Context.Service<MediaRestoreHold, MediaRestoreHoldService>()(
  '@app/core-runtime/media/restore-hold/MediaRestoreHold',
) {}

const WITHHELD = 'The stored bytes of this tenant are withheld until its restore is reconciled';

/** The service over a fixed policy. A refusal is logged with its cause (`held` or `config_invalid`), never silently. */
export const makeMediaRestoreHold = (policy: MediaRestoreHoldPolicy): MediaRestoreHoldService => ({
  assertReleased: (tenantId) => {
    const verdict = restoreHoldVerdict(policy, tenantId);
    return verdict === 'allowed'
      ? Effect.void
      : Effect.logWarning('core.media.restore-hold.denied', { tenantId, verdict }).pipe(
          Effect.andThen(Effect.fail(mediaUnavailable(WITHHELD))),
        );
  },
});

/** No tenant is held. Only for a test that states it has nothing to protect; production composes the layer below. */
export const releasedMediaRestoreHold = makeMediaRestoreHold(NO_HOLD);
export const mediaRestoreHoldReleasedLayer = Layer.succeed(MediaRestoreHold, releasedMediaRestoreHold);

const announce = (policy: MediaRestoreHoldPolicy) => {
  if (policy.kind === 'invalid') {
    return Effect.logWarning('core.media.restore-hold.invalid').pipe(
      Effect.annotateLogs({ effect: 'every tenant is held', key: RESTORE_HOLD_KEY }),
    );
  }
  const lifted = policy.entries.flatMap(({ state, tenantId }) =>
    state.kind === 'lifted' ? [`${tenantId}=${state.reconciliationRef}`] : [],
  );
  const held = policy.entries.flatMap(({ state, tenantId }) => (state.kind === 'held' ? [tenantId] : []));
  return Effect.logInfo('core.media.restore-hold.configured').pipe(
    Effect.annotateLogs({ held: held.join(',') || 'none', lifted: lifted.join(',') || 'none' }),
  );
};

/**
 * The hold a host provides, read from the process environment and the application's root environment file like
 * every other `CORE_MEDIA_*` key. It cannot fail: an unreadable root file or a malformed key is the policy that holds
 * every tenant, announced once at boot. It is read once, so changing the key means restarting the host.
 */
export const mediaRestoreHoldLayer = (
  options: { readonly environment?: MediaRestoreHoldEnvironment; readonly envPath?: string } = {},
): Layer.Layer<MediaRestoreHold> =>
  Layer.effect(
    MediaRestoreHold,
    Effect.gen(function* loadRestoreHold() {
      const environmentProvider =
        options.environment === undefined
          ? ConfigProvider.fromEnv({ preserveEmptyStrings: true })
          : ConfigProvider.fromUnknown(options.environment, { preserveEmptyStrings: true });
      const policy = yield* loadDotEnvProvider(options.envPath ?? APP_ENV_PATH, (reason) => reason).pipe(
        Effect.flatMap((fileProvider) =>
          Config.schema(Schema.String, RESTORE_HOLD_KEY)
            .pipe(Config.option)
            .parse(ConfigProvider.orElse(environmentProvider, fileProvider)),
        ),
        Effect.map((text) => parseRestoreHold(Option.getOrUndefined(text))),
        Effect.orElseSucceed((): MediaRestoreHoldPolicy => ({ kind: 'invalid' })),
      );
      yield* announce(policy);
      return makeMediaRestoreHold(policy);
    }),
  );
