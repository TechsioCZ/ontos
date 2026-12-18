import { Clock, DateTime, Effect, Option, Redacted } from 'effect';

import { CreateMarketPayloadSchema } from '../../verticals/commerce-market-catalog/shared/actions/create-market.ts';
import { RetireMarketPayloadSchema } from '../../verticals/commerce-market-catalog/shared/actions/retire-market.ts';
import { SuspendMarketPayloadSchema } from '../../verticals/commerce-market-catalog/shared/actions/suspend-market.ts';
import { executeCreateMarketWithAuthorization } from '../../verticals/commerce-market-catalog/src/api/create-market-action-client.ts';
import { executeRetireMarketWithAuthorization } from '../../verticals/commerce-market-catalog/src/api/retire-market-action-client.ts';
import { executeSuspendMarketWithAuthorization } from '../../verticals/commerce-market-catalog/src/api/suspend-market-action-client.ts';
import type { ListMarketsRequest } from '../../verticals/commerce-market-catalog/shared/apis/list-markets.ts';
import { executeListMarketsWithAuthorization } from '../../verticals/commerce-market-catalog/src/api/list-markets-client.ts';
import { ownerCallContext } from '../search-local/session.mts';
import { stepFailed } from '../search-local/outcomes.mts';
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

interface MarketReceipt {
  readonly definitionRevisionRef: { readonly resourceId: string; readonly tenantId: string };
  readonly marketRef: { readonly resourceId: string; readonly tenantId: string };
  readonly revision: number;
}

export const validCreation = (receipt: MarketReceipt & { readonly created: boolean }, tenantId: string, id: string) =>
  receipt.created &&
  receipt.revision === 1 &&
  receipt.marketRef.resourceId === id &&
  receipt.marketRef.tenantId === tenantId &&
  receipt.definitionRevisionRef.tenantId === tenantId;

export const validTransition = (
  expected: 'RETIRED' | 'SUSPENDED',
  receipt: MarketReceipt & { readonly changed: boolean; readonly lifecycle: string },
  created: MarketReceipt,
) =>
  receipt.changed &&
  receipt.lifecycle === expected &&
  receipt.revision === created.revision + 1 &&
  receipt.marketRef.resourceId === created.marketRef.resourceId &&
  receipt.marketRef.tenantId === created.marketRef.tenantId &&
  receipt.definitionRevisionRef.resourceId === created.definitionRevisionRef.resourceId &&
  receipt.definitionRevisionRef.tenantId === created.definitionRevisionRef.tenantId;

const createActiveMarket = (input: RetiringMarketInput, suspension: boolean) =>
  Effect.gen(function* createMarket() {
    const marker = recordMarker(input.token, suspension ? 5 : MARKET_ORDINAL);
    const step = suspension ? 'market for suspension' : 'market';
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
          purpose: suspension ? `Trh s pozastavením zítra ${marker}` : `Trh s vyřazením zítra ${marker}`,
          reason: reason(context),
          sellingLegalEntityRef: tenantRef('core.identity', 'core.identity.legal-entity', input.legalEntityId),
          supportedLocales: ['cs-CZ'],
        },
        execute: executeCreateMarketWithAuthorization,
        idempotencyKey: idempotencyKey(context, step),
        phase: PHASE,
        schema: CreateMarketPayloadSchema,
        session: input.session,
        step,
      }).pipe(
        Effect.filterOrFail(
          (result) => validCreation(result, input.session.tenantId, marketId),
          () => stepFailed(PHASE, step, 'new run Market at revision 1', 'unexpected creation receipt'),
        ),
      ),
      (result) => ({
        created: result.created,
        definitionId: result.definitionRevisionRef.resourceId,
        resourceId: result.marketRef.resourceId,
        revision: result.revision,
      }),
    );
    return { context, created, marker, now };
  });

export const currentMarketOnPage = (
  markets: readonly { readonly lifecycle: string; readonly marketId: string }[],
  resourceId: string,
) => {
  const market = markets.find((row) => row.marketId === resourceId);
  if (market === undefined) {
    return { status: 'absent' } as const;
  }
  if (market.lifecycle !== 'ACTIVE') {
    return { status: 'inactive' } as const;
  }
  return { market, status: 'active' } as const;
};

const activeToday = Effect.fnUntraced(function* activeToday(session: StaffSession, resourceId: string, step: string) {
  const failure = () => stepFailed(PHASE, step, 'ACTIVE Market today', 'current lifecycle unavailable or not active');
  let afterMarketId: ListMarketsRequest['afterMarketId'];
  for (;;) {
    const context = yield* ownerCallContext(session, PHASE, step, MARKET_CATALOG);
    const page = yield* executeListMarketsWithAuthorization(
      afterMarketId === undefined ? {} : { afterMarketId },
      Redacted.value(context.credential),
      crypto.randomUUID(),
      { baseUrl: context.baseUrl, compositionRevision: context.compositionRevision },
    ).pipe(Effect.mapError(failure));
    const market = currentMarketOnPage(page.markets, resourceId);
    if (market.status === 'active') {
      return market.market;
    }
    if (
      market.status === 'inactive' ||
      page.nextAfterMarketId === undefined ||
      page.nextAfterMarketId >= resourceId ||
      (afterMarketId !== undefined && page.nextAfterMarketId <= afterMarketId)
    ) {
      return yield* failure();
    }
    afterMarketId = page.nextAfterMarketId;
  }
});

const confirmActive = (session: StaffSession, resourceId: string, change: 'retirement' | 'suspension') => {
  const step = `Market remains active before scheduled ${change}`;
  return ownerStep(PHASE, step, activeToday(session, resourceId, step), (market) => ({
    lifecycle: market.lifecycle,
    resourceId: market.marketId,
  }));
};

/** Creates the run's Market and schedules its retirement for tomorrow; none when an owner refused either step. */
export const seedRetiringMarket = (input: RetiringMarketInput) =>
  Effect.gen(function* retiringMarket() {
    const { context, created, marker, now } = yield* createActiveMarket(input, false);
    if (Option.isNone(created)) {
      return Option.none<RetiringMarket>();
    }
    const retiresAt = DateTime.add(now, { days: 1 });
    const current = created.value;
    const step = 'market retirement';
    const retired = yield* ownerStep(
      PHASE,
      `schedule retirement of market "${marker}" for ${DateTime.formatIso(retiresAt)}`,
      governedAction({
        audience: MARKET_CATALOG,
        candidate: {
          effectiveAt: DateTime.formatIso(retiresAt),
          expectedCurrentDefinitionRevisionRef: current.definitionRevisionRef,
          expectedRevision: current.revision,
          marketRef: current.marketRef,
          reason: `${OWNER_ACTOR}: retire tomorrow`,
        },
        execute: executeRetireMarketWithAuthorization,
        idempotencyKey: idempotencyKey(context, step),
        phase: PHASE,
        schema: RetireMarketPayloadSchema,
        session: input.session,
        step,
      }).pipe(
        Effect.filterOrFail(
          (result) => validTransition('RETIRED', result, current),
          () =>
            stepFailed(
              PHASE,
              step,
              'same Market and definition, RETIRED at revision 2',
              'unexpected retirement receipt',
            ),
        ),
      ),
      (result) => ({
        changed: result.changed,
        definitionId: result.definitionRevisionRef.resourceId,
        lifecycle: result.lifecycle,
        resourceId: result.marketRef.resourceId,
        retiresAt: DateTime.formatIso(retiresAt),
        revision: result.revision,
      }),
    );
    if (Option.isNone(retired)) {
      return Option.none<RetiringMarket>();
    }
    const active = yield* confirmActive(input.session, retired.value.marketRef.resourceId, 'retirement');
    const { moduleId, resourceType } = current.marketRef;
    return active.pipe(
      Option.map((market): RetiringMarket => ({
        marker,
        moduleId,
        resourceId: market.marketId,
        resourceType,
        retiresAt,
      })),
    );
  });

export const seedSuspendingMarket = (input: RetiringMarketInput) =>
  Effect.gen(function* suspendingMarket() {
    const { context, created, marker, now } = yield* createActiveMarket(input, true);
    const suspendsAt = DateTime.add(now, { days: 1 });
    if (Option.isNone(created)) {
      return Option.none<{ marker: string; resourceId: string; suspendsAt: DateTime.Utc }>();
    }
    const current = created.value;
    const effectiveAt = DateTime.formatIso(suspendsAt);
    const step = 'market suspension';
    const suspended = yield* ownerStep(
      PHASE,
      `schedule suspension of market "${marker}" for ${effectiveAt}`,
      governedAction({
        audience: MARKET_CATALOG,
        candidate: {
          effectiveAt,
          expectedCurrentDefinitionRevisionRef: current.definitionRevisionRef,
          expectedRevision: current.revision,
          marketRef: current.marketRef,
          reason: `${OWNER_ACTOR}: suspend tomorrow`,
        },
        execute: executeSuspendMarketWithAuthorization,
        idempotencyKey: idempotencyKey(context, step),
        phase: PHASE,
        schema: SuspendMarketPayloadSchema,
        session: input.session,
        step,
      }).pipe(
        Effect.filterOrFail(
          (result) => validTransition('SUSPENDED', result, current),
          () =>
            stepFailed(
              PHASE,
              step,
              'same Market and definition, SUSPENDED at revision 2',
              'unexpected suspension receipt',
            ),
        ),
      ),
      (result) => ({
        changed: result.changed,
        definitionId: result.definitionRevisionRef.resourceId,
        lifecycle: result.lifecycle,
        requestedSuspension: effectiveAt,
        resourceId: result.marketRef.resourceId,
        revision: result.revision,
      }),
    );
    if (Option.isNone(suspended)) {
      return Option.none<{ marker: string; resourceId: string; suspendsAt: DateTime.Utc }>();
    }
    const active = yield* confirmActive(input.session, suspended.value.marketRef.resourceId, 'suspension');
    return active.pipe(Option.map((market) => ({ marker, resourceId: market.marketId, suspendsAt })));
  });
