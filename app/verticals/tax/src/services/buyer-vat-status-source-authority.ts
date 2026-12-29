import { TenantIdSchema } from '@app/core-runtime/access/ids';
import { Config, DateTime, Effect, Schema } from 'effect';

import { BuyerVatStatusSourceSchema } from '../../shared/actions/buyer-vat-status-declaration.ts';
import { SourceIdentifier } from '../../shared/actions/buyer-vat-status-import.ts';
import { unavailable } from './tax-governance-persistence.ts';
import type { PersistenceUnavailable } from './tax-governance-persistence.ts';

/** The tenant configuration that names the single source of the buyer VAT status (#2395). */
export const BUYER_VAT_STATUS_SOURCES_CONFIG_KEY = 'ONTOS_TAX_BUYER_VAT_STATUS_SOURCES';

const HandoverSchema = Schema.Struct({
  issuerId: Schema.optionalKey(SourceIdentifier),
  routeId: Schema.optionalKey(SourceIdentifier),
  since: Schema.DateTimeUtcFromString,
  source: BuyerVatStatusSourceSchema,
  sourceNamespace: Schema.optionalKey(SourceIdentifier),
});

/**
 * The handovers of one tenant in time order. Manual administration holds before the first one, so every
 * handover changes the source: two consecutive equal sources, or a first one that keeps manual administration, would
 * be a handover moment that hands nothing over and is refused as a misconfiguration.
 */
const HandoversSchema = Schema.NonEmptyArray(HandoverSchema).check(
  Schema.isMaxLength(64),
  Schema.makeFilter((handovers) =>
    handovers.every(
      ({ since, source }, index) =>
        source !== (handovers[index - 1]?.source ?? 'ONTOS_MANUAL') &&
        (index === 0 || DateTime.isGreaterThan(since, handovers[index - 1]?.since ?? since)),
    )
      ? undefined
      : 'Handovers must be in strictly increasing time order and each must change the source',
  ),
);

const BuyerVatStatusSourcesConfigSchema = Schema.Array(
  Schema.Struct({ handovers: HandoversSchema, tenantId: TenantIdSchema }),
).check(
  Schema.isMaxLength(1024),
  Schema.makeFilter((entries) =>
    new Set(entries.map(({ tenantId }) => tenantId)).size === entries.length
      ? undefined
      : 'A tenant has one list of handovers',
  ),
);

const configuredSources = Config.schema(
  Schema.fromJsonString(BuyerVatStatusSourcesConfigSchema),
  BUYER_VAT_STATUS_SOURCES_CONFIG_KEY,
).pipe(Config.withDefault([]));

const configuredHandovers = (tenantId: string) =>
  configuredSources.pipe(
    Config.map((entries) => entries.find((entry) => entry.tenantId === tenantId)?.handovers ?? []),
  );

/**
 * The configured handovers of the tenant in scope; none keeps manual administration. A configuration that
 * cannot be read or decoded is an unavailable answer, never a fallback to another source (#2395: an outage does not
 * switch the source).
 */
export const buyerVatStatusSourceHandovers = (
  tenantId: string,
): Effect.Effect<readonly (typeof HandoverSchema.Type)[], PersistenceUnavailable> =>
  configuredHandovers(tenantId).pipe(Effect.mapError(unavailable));

/** A route binding is necessary, but it does not switch the tenant away from manual administration. */
export const buyerVatImportAuthority = (
  tenantId: string,
  source: { readonly issuerId: string; readonly routeId: string; readonly sourceNamespace: string },
  now: DateTime.Utc,
) =>
  configuredHandovers(tenantId).pipe(
    Config.map((handovers) => {
      const active = handovers.findLast(({ since }) => DateTime.isLessThanOrEqualTo(since, now));
      if (active?.source !== 'ERP_VIA_SYMMY') {
        return { state: 'manual' } as const;
      }
      if (
        active.issuerId !== source.issuerId ||
        active.sourceNamespace !== source.sourceNamespace ||
        active.routeId !== source.routeId
      ) {
        return { state: 'source_mismatch' } as const;
      }
      return { since: active.since, state: 'ready' } as const;
    }),
  );
