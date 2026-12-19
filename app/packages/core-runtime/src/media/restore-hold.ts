import { Config, ConfigProvider, Context, Effect, Layer, Option, Schema } from 'effect';

import { PrincipalIdSchema } from '../auth/external-identity-contracts.ts';
import { loadDotEnvProvider } from '../environment/dotenv-provider.ts';
import { APP_ENV_PATH } from '../environment/workspace-environment.ts';
import { mediaUnavailable } from './errors.ts';
import type { MediaUnavailable } from './errors.ts';
import { MediaAssetIdSchema } from './identity.ts';
import { LinkedDocumentRefSchema } from './linked-owner.ts';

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

const RestrictionSchema = Schema.Struct({
  mediaAssetId: MediaAssetIdSchema,
  principalId: PrincipalIdSchema,
  resourceId: LinkedDocumentRefSchema.fields.resourceId,
  resourceType: Schema.String.check(Schema.isPattern(/^commerce\.catalog\.[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/u)),
});
type Restriction = typeof RestrictionSchema.Type;

const HoldEntrySchema = Schema.Struct({
  reconciliationRef: Schema.optionalKey(ReconciliationRefSchema),
  restrictions: RestrictionSchema.pipe(Schema.Array, Schema.optionalKey),
  tenantId: Schema.Union([Schema.Literal(ALL_TENANTS), TenantUuidSchema]),
});
const HoldDocumentSchema = HoldEntrySchema.pipe(Schema.Array, Schema.fromJsonString);

/** `held`, or the reference of the reconciliation that lifted the hold. */
type HoldState =
  | { readonly kind: 'held'; readonly restrictions: readonly Restriction[] }
  | { readonly kind: 'lifted'; readonly reconciliationRef: string };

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
    ? { kind: 'held', restrictions: entry.restrictions ?? [] }
    : { kind: 'lifted', reconciliationRef: entry.reconciliationRef };

const countOf = (text: string, pattern: RegExp): number => text.match(pattern)?.length ?? 0;

/**
 * Whether a key is repeated or spelt ambiguously inside an entry: a JSON parser keeps the last one, so `tenantId` twice could turn a hold
 * into a lifted `*`. Every entry has exactly one `tenantId` and at most one `reconciliationRef`, and neither name can
 * occur inside a value (a UUID, `*` or a reference of printable characters without quotes), so the count of each key
 * in the text must equal what was decoded. No legal value contains a backslash, so any escape (which could spell a key
 * another way and escape the count) is refused too.
 */
const hasAmbiguousKey = (text: string, entries: typeof HoldDocumentSchema.Type): boolean =>
  text.includes('\\') ||
  countOf(text, /"restrictions"\s*:/gu) !== entries.filter((entry) => entry.restrictions !== undefined).length ||
  ['mediaAssetId', 'principalId', 'resourceId', 'resourceType'].some(
    (key) =>
      countOf(text, new RegExp(`"${key}"\\s*:`, 'gu')) !== entries.flatMap((entry) => entry.restrictions ?? []).length,
  ) ||
  countOf(text, /"tenantId"\s*:/gu) !== entries.length ||
  countOf(text, /"reconciliationRef"\s*:/gu) !==
    entries.filter(({ reconciliationRef }) => reconciliationRef !== undefined).length;

/** Reads the key's text. Pure and total: whatever it cannot read exactly is the policy that holds every tenant. */
export const parseRestoreHold = (text: string | undefined): MediaRestoreHoldPolicy => {
  if (text === undefined || text.trim().length === 0) {
    return NO_HOLD;
  }
  const decoded = Schema.decodeUnknownOption(HoldDocumentSchema, { onExcessProperty: 'error' })(text);
  if (Option.isNone(decoded) || hasAmbiguousKey(text, decoded.value)) {
    return { kind: 'invalid' };
  }
  if (
    decoded.value.some(
      (entry) => entry.restrictions !== undefined && (entry.tenantId === '*' || entry.reconciliationRef !== undefined),
    )
  ) {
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
  readonly permitsRecovery: (tenantId: string, record: typeof RestrictionSchema.Encoded) => boolean;
}

/**
 * The hold a host must provide wherever it serves the bytes of Core Media. It is required, not defaulted: a host that
 * forgets to compose it does not compile, instead of silently serving a restored tenant.
 */
export class MediaRestoreHold extends Context.Service<MediaRestoreHold, MediaRestoreHoldService>()(
  '@app/core-runtime/media/restore-hold/MediaRestoreHold',
) {}

const WITHHELD = 'The stored bytes of this tenant are withheld until its restore is reconciled';

/**
 * What several sources say about one tenant: the strictest reading wins, so a hold in any source stands and a source
 * that cannot be read holds every tenant. No source can lift what another one holds.
 */
const combinedVerdict = (policies: readonly MediaRestoreHoldPolicy[], tenantId: string): MediaRestoreHoldVerdict => {
  const verdicts = policies.map((policy) => restoreHoldVerdict(policy, tenantId));
  if (verdicts.some((verdict) => verdict === 'config_invalid')) {
    return 'config_invalid';
  }
  return verdicts.some((verdict) => verdict === 'held') ? 'held' : 'allowed';
};

const matchesRestriction = (record: typeof RestrictionSchema.Encoded) => (approved: Restriction) =>
  approved.principalId === record.principalId &&
  approved.mediaAssetId === record.mediaAssetId &&
  approved.resourceType === record.resourceType &&
  approved.resourceId === record.resourceId;

/** The service over fixed policies. A refusal is logged with its cause (`held` or `config_invalid`), never silently. */
export const makeMediaRestoreHold = (...policies: readonly MediaRestoreHoldPolicy[]): MediaRestoreHoldService => ({
  assertReleased: (tenantId) => {
    const verdict = combinedVerdict(policies, tenantId);
    return verdict === 'allowed'
      ? Effect.void
      : Effect.logWarning('core.media.restore-hold.denied', { tenantId, verdict }).pipe(
          Effect.andThen(Effect.fail(mediaUnavailable(WITHHELD))),
        );
  },
  permitsRecovery: (tenantId, record) =>
    combinedVerdict(policies, tenantId) === 'held' &&
    policies.some(
      (policy) =>
        policy.kind === 'configured' &&
        policy.entries.some(
          ({ state, tenantId: id }) =>
            id === tenantId.toLowerCase() &&
            state.kind === 'held' &&
            state.restrictions.some(matchesRestriction(record)),
        ),
    ),
});

/** The key's text in one provider: an empty or blank value is unset, so an empty environment value never hides what the root file states. */
const textOf = (provider: ConfigProvider.ConfigProvider) =>
  Config.schema(Schema.Trim, RESTORE_HOLD_KEY)
    .pipe(Config.option, Config.map(Option.filter((value) => value.length > 0)))
    .parse(provider);

/** One source judged on its own: an empty or blank value is no hold, anything unreadable holds every tenant. */
const policyIn = (provider: ConfigProvider.ConfigProvider) =>
  textOf(provider).pipe(
    Effect.map((text) => text.pipe(Option.getOrUndefined, parseRestoreHold)),
    Effect.orElseSucceed((): MediaRestoreHoldPolicy => ({ kind: 'invalid' })),
  );

const announce = (policy: MediaRestoreHoldPolicy, source: 'environment' | 'root environment file') => {
  if (policy.kind === 'invalid') {
    return Effect.logWarning('core.media.restore-hold.invalid').pipe(
      Effect.annotateLogs({ effect: 'every tenant is held', key: RESTORE_HOLD_KEY, source }),
    );
  }
  const lifted = policy.entries.flatMap(({ state, tenantId }) =>
    state.kind === 'lifted' ? [`${tenantId}=${state.reconciliationRef}`] : [],
  );
  const held = policy.entries.flatMap(({ state, tenantId }) => (state.kind === 'held' ? [tenantId] : []));
  return Effect.logInfo('core.media.restore-hold.configured').pipe(
    Effect.annotateLogs({ held: held.join(',') || 'none', lifted: lifted.join(',') || 'none', source }),
  );
};

/**
 * The hold a host provides, read from the process environment and the application's root environment file like
 * every other `CORE_MEDIA_*` key, each source judged on its own with the strictest reading winning (a hold in either one
 * stands). It cannot fail: an unreadable root file or a malformed key is the policy that holds every tenant, announced
 * once at boot. It is read once, so changing the key means restarting the host.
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
      // Each source is read and judged on its own, and the strictest reading wins: a hold in the root file survives a
      // stray or empty value in the environment, and the other way round.
      const [fromEnvironment, fromFile] = yield* Effect.all(
        [
          policyIn(environmentProvider),
          loadDotEnvProvider(options.envPath ?? APP_ENV_PATH, (reason) => reason).pipe(
            Effect.flatMap(policyIn),
            Effect.orElseSucceed((): MediaRestoreHoldPolicy => ({ kind: 'invalid' })),
          ),
        ],
        { concurrency: 2 },
      );
      yield* announce(fromEnvironment, 'environment');
      yield* announce(fromFile, 'root environment file');
      return makeMediaRestoreHold(fromEnvironment, fromFile);
    }),
  );
