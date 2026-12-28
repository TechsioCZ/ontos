import { ConfigProvider, Context, Effect, Layer, Option, Schema } from 'effect';

import { statedConfig } from './stated-config.ts';

/*
 * The restore hold of Channel Publication (#2244): a per-Tenant switch, stated by the deployment, that stops issuing and
 * the work that leads to issuing until an operator has reconciled the Tenant after a restore. It has the shape of Core
 * Media's `CORE_MEDIA_RESTORE_HOLD`.
 *
 * Why deployment configuration and not a table: a database restore rolls a row back to the time of its backup, so a hold
 * kept in the database could vanish with the very restore it guards. The key is read once when the process boots, so
 * changing it means a restart.
 *
 * `ONTOS_CHANNEL_PUBLICATION_RESTORE_HOLD` is a JSON array of entries `{ "tenantId": "<uuid>" | "*", "reconciliationRef"?: "<ref>" }`:
 * - an entry without `reconciliationRef` HOLDS that Tenant (`*` holds every Tenant that has no entry of its own);
 * - an entry with one is LIFTED: the operator recorded the reference of the reconciliation that released it. A Tenant's
 *   own entry wins over `*`. Nothing here judges the reference, it only has to exist, and it is logged at boot;
 * - unset or empty means no hold, the normal state of an environment nobody restored;
 * - anything else that cannot be read exactly holds EVERY Tenant. A mistake in the key must never release a Tenant.
 *
 * A held Tenant's scheduler admits nothing, its builders build and issue nothing, and its public documents answer 503.
 * Withdrawal, its confirmation and the status Reads are never held. The model needs the hold set BEFORE the restore: it
 * does not detect a database that was rolled back without being announced.
 */

export const RESTORE_HOLD_VARIABLE = 'ONTOS_CHANNEL_PUBLICATION_RESTORE_HOLD';

const ALL_TENANTS = '*';
const TenantUuidSchema = Schema.String.check(Schema.isUUID());
/** Printable, no whitespace, starts alphanumeric: safe to log and to quote in a runbook. */
const ReconciliationRefSchema = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._:/#-]{2,127}$/u));

const HoldEntrySchema = Schema.Struct({
  reconciliationRef: Schema.optionalKey(ReconciliationRefSchema),
  tenantId: Schema.Union([Schema.Literal(ALL_TENANTS), TenantUuidSchema]),
});
const HoldDocumentSchema = HoldEntrySchema.pipe(Schema.Array, Schema.fromJsonString);

/** `held`, or the reference of the reconciliation that lifted the hold. */
type HoldState = { readonly kind: 'held' } | { readonly kind: 'lifted'; readonly reconciliationRef: string };

interface HoldEntry {
  readonly state: HoldState;
  /** Lower case for a uuid, or `*`. */
  readonly tenantId: string;
}

export type RestoreHoldPolicy =
  | { readonly kind: 'invalid' }
  | { readonly entries: readonly HoldEntry[]; readonly kind: 'configured' };

export const RestoreHoldVerdictSchema = Schema.Literals(['allowed', 'config_invalid', 'held']);
export type RestoreHoldVerdict = typeof RestoreHoldVerdictSchema.Type;

const NO_HOLD: RestoreHoldPolicy = { entries: [], kind: 'configured' };

const countOf = (text: string, pattern: RegExp): number => text.match(pattern)?.length ?? 0;

/**
 * Whether a key is repeated or spelt ambiguously inside an entry: a JSON parser keeps the last one, so `tenantId` twice
 * could turn a hold into a lifted `*`. Every entry has exactly one `tenantId` and at most one `reconciliationRef`, and
 * neither name can occur inside a value, so the count of each key in the text must equal what was decoded. No legal value
 * contains a backslash, so any escape (which could spell a key another way) is refused too.
 */
const hasAmbiguousKey = (text: string, entries: typeof HoldDocumentSchema.Type): boolean =>
  text.includes('\\') ||
  countOf(text, /"tenantId"\s*:/gu) !== entries.length ||
  countOf(text, /"reconciliationRef"\s*:/gu) !==
    entries.filter(({ reconciliationRef }) => reconciliationRef !== undefined).length;

/** Reads the key's text. Pure and total: whatever it cannot read exactly is the policy that holds every Tenant. */
export const parseRestoreHold = (text: string | undefined): RestoreHoldPolicy => {
  if (text === undefined || text.trim().length === 0) {
    return NO_HOLD;
  }
  const decoded = Schema.decodeUnknownOption(HoldDocumentSchema, { onExcessProperty: 'error' })(text);
  if (Option.isNone(decoded) || hasAmbiguousKey(text, decoded.value)) {
    return { kind: 'invalid' };
  }
  const entries = decoded.value.map((entry): HoldEntry => ({
    state:
      entry.reconciliationRef === undefined
        ? { kind: 'held' }
        : { kind: 'lifted', reconciliationRef: entry.reconciliationRef },
    tenantId: entry.tenantId.toLowerCase(),
  }));
  // A Tenant named twice would be both held and lifted: refuse to choose.
  const named = entries.map(({ tenantId }) => tenantId);
  return named.every((tenantId, index) => named.indexOf(tenantId) === index)
    ? { entries, kind: 'configured' }
    : { kind: 'invalid' };
};

/** What the policy says about one Tenant. A Tenant's own entry wins over `*`; no entry means no hold. */
export const restoreHoldVerdict = (policy: RestoreHoldPolicy, tenantId: string): RestoreHoldVerdict => {
  if (policy.kind === 'invalid') {
    return 'config_invalid';
  }
  const entryFor = (name: string) => policy.entries.find((entry) => entry.tenantId === name)?.state;
  return (entryFor(tenantId.toLowerCase()) ?? entryFor(ALL_TENANTS))?.kind === 'held' ? 'held' : 'allowed';
};

export interface RestoreHoldService {
  /** Whether this Tenant's issuing, and the work that leads to it, is held. A refusal is logged with its cause. */
  readonly holds: (tenantId: string) => Effect.Effect<boolean>;
  /** The verdict without the log, for a Read that only reports it. */
  readonly verdictOf: (tenantId: string) => RestoreHoldVerdict;
}

/**
 * The hold every host that issues, builds or serves publication documents must provide. It is required, not defaulted: a
 * host that forgets to compose it does not compile, instead of silently serving a restored Tenant.
 */
export class RestoreHold extends Context.Service<RestoreHold, RestoreHoldService>()(
  '@app/channel-publication/refresh/restore-hold/RestoreHold',
) {}

/** The service over a fixed policy. */
export const makeRestoreHold = (policy: RestoreHoldPolicy): RestoreHoldService => ({
  holds: (tenantId) => {
    const verdict = restoreHoldVerdict(policy, tenantId);
    return verdict === 'allowed'
      ? Effect.succeed(false)
      : Effect.logWarning('channel-publication.restore-hold.denied', { tenantId, verdict }).pipe(Effect.as(true));
  },
  verdictOf: (tenantId) => restoreHoldVerdict(policy, tenantId),
});

/** What the boot says: the held Tenants and each lifted one with its reference, the recorded trail of a lift. */
const announce = (policy: RestoreHoldPolicy) => {
  if (policy.kind === 'invalid') {
    return Effect.logWarning('channel-publication.restore-hold.invalid').pipe(
      Effect.annotateLogs({ effect: 'every Tenant is held', key: RESTORE_HOLD_VARIABLE }),
    );
  }
  const lifted = policy.entries.flatMap(({ state, tenantId }) =>
    state.kind === 'lifted' ? [`${tenantId}=${state.reconciliationRef}`] : [],
  );
  const held = policy.entries.flatMap(({ state, tenantId }) => (state.kind === 'held' ? [tenantId] : []));
  return Effect.logInfo('channel-publication.restore-hold.configured').pipe(
    Effect.annotateLogs({ held: held.join(',') || 'none', lifted: lifted.join(',') || 'none' }),
  );
};

/** The hold over a policy, announced once when the layer is built. */
export const restoreHoldLayerOver = (policy: RestoreHoldPolicy): Layer.Layer<RestoreHold> =>
  Layer.effect(RestoreHold, announce(policy).pipe(Effect.as(RestoreHold.of(makeRestoreHold(policy)))));

/**
 * The hold over what a provider states, read once when the layer is built. It cannot fail: a key that cannot be read
 * exactly is the policy that holds every Tenant, announced once at boot.
 */
export const restoreHoldLiveOver = (provider: ConfigProvider.ConfigProvider): Layer.Layer<RestoreHold> =>
  Layer.unwrap(
    statedConfig(RESTORE_HOLD_VARIABLE)
      .parse(provider)
      .pipe(
        Effect.map((text) => text.pipe(Option.getOrUndefined, parseRestoreHold)),
        Effect.orElseSucceed((): RestoreHoldPolicy => ({ kind: 'invalid' })),
        Effect.map(restoreHoldLayerOver),
      ),
  );

/**
 * The hold a deployment provides, read from a fresh view of its environment each time the process builds it (once, at
 * boot): the process's shared provider may have been read before and stay as it was.
 */
export const restoreHoldLive: Layer.Layer<RestoreHold> = Layer.suspend(() =>
  restoreHoldLiveOver(ConfigProvider.fromEnv()),
);
