import { Clock, DateTime, Effect, Option } from 'effect';

import { CreateMarketPayloadSchema } from '../../verticals/commerce-market-catalog/shared/actions/create-market.ts';
import { RetireMarketPayloadSchema } from '../../verticals/commerce-market-catalog/shared/actions/retire-market.ts';
import { executeCreateMarketWithAuthorization } from '../../verticals/commerce-market-catalog/src/api/create-market-action-client.ts';
import { executeRetireMarketWithAuthorization } from '../../verticals/commerce-market-catalog/src/api/retire-market-action-client.ts';
import { governedAction } from '../search-local/owner-call.mts';
import { recordMarker } from '../search-local/seed-data.mts';
import type { StaffSession } from '../search-local/session.mts';
import { OWNER_ACTOR, idempotencyKey, ownerStep, reason } from './seed.mts';

/*
 * A Market whose retirement is scheduled for tomorrow is still a current Market today, so staff search must keep
 * finding it until the retirement takes effect. The run creates its own Market (no storefront association, so no
 * storefront serves it) and schedules its retirement one day ahead through Market Catalog's governed Actions.
 */

const PHASE = 'staff-search';
const MARKET_CATALOG = 'commerce-market-catalog';
/** Record ordinal of the run's Market: its own word next to the Party, Category, Product and Project. */
const MARKET_ORDINAL = 4;

export interface RetiringMarket {
  readonly marker: string;
  readonly moduleId: string;
  readonly resourceId: string;
  readonly resourceType: string;
  readonly retiresAt: DateTime.Utc;
}

export interface RetiringMarketInput {
  readonly legalEntityId: string;
  readonly runId: string;
  readonly session: StaffSession;
  readonly token: string;
}

/** Creates the run's Market and schedules its retirement for tomorrow; none when an owner refused either step. */
export const seedRetiringMarket = (input: RetiringMarketInput) =>
  Effect.gen(function* retiringMarket() {
    const marker = recordMarker(input.token, MARKET_ORDINAL);
    const context = { runId: input.runId };
    const now = DateTime.makeUnsafe(yield* Clock.currentTimeMillis);
    const marketId = crypto.randomUUID();
    const tenantRef = (moduleId: string, resourceType: string, resourceId: string) => ({
      moduleId,
      resourceId,
      resourceType,
      tenantId: input.session.tenantId,
    });
    const created = yield* ownerStep(
      PHASE,
      `create market "${marker}"`,
      governedAction({
        audience: MARKET_CATALOG,
        candidate: {
          channels: ['B2C'],
          effectivePeriod: { startsAt: DateTime.formatIso(now) },
          jurisdictions: [{ code: 'CZ', kind: 'COUNTRY' }],
          lifecycle: 'ACTIVE',
          marketCode: marker.toUpperCase(),
          marketId,
          purpose: `Trh s vyřazením zítra ${marker}`,
          reason: reason(context),
          sellingLegalEntityRef: tenantRef('core.identity', 'core.identity.legal-entity', input.legalEntityId),
          supportedLocales: ['cs-CZ'],
        },
        execute: executeCreateMarketWithAuthorization,
        idempotencyKey: idempotencyKey(context, 'market'),
        phase: PHASE,
        schema: CreateMarketPayloadSchema,
        session: input.session,
        step: 'market',
      }),
      (result) => ({ resourceId: result.marketRef.resourceId }),
    );
    if (Option.isNone(created)) {
      return Option.none<RetiringMarket>();
    }
    const retiresAt = DateTime.add(now, { days: 1 });
    const retired = yield* ownerStep(
      PHASE,
      `schedule retirement of market "${marker}" for ${DateTime.formatIso(retiresAt)}`,
      governedAction({
        audience: MARKET_CATALOG,
        candidate: {
          effectiveAt: DateTime.formatIso(retiresAt),
          expectedCurrentDefinitionRevisionRef: created.value.definitionRevisionRef,
          expectedRevision: created.value.revision,
          marketRef: created.value.marketRef,
          reason: `${OWNER_ACTOR}: retire tomorrow`,
        },
        execute: executeRetireMarketWithAuthorization,
        idempotencyKey: idempotencyKey(context, 'market retirement'),
        phase: PHASE,
        schema: RetireMarketPayloadSchema,
        session: input.session,
        step: 'market retirement',
      }),
      () => ({ resourceId: created.value.marketRef.resourceId, retiresAt: DateTime.formatIso(retiresAt) }),
    );
    if (Option.isNone(retired)) {
      return Option.none<RetiringMarket>();
    }
    const { moduleId, resourceId, resourceType } = created.value.marketRef;
    return Option.some<RetiringMarket>({ marker, moduleId, resourceId, resourceType, retiresAt });
  });
