// @rstest-environment happy-dom
import { DETAIL_VIEW_MODE_KEY } from '@app/admin-ui';
import { unmountAll } from '@app/admin-ui/testing/module-ui';
import {
  browserNetwork,
  networkIdle,
  networkQuietExcept,
  pinTestDocument,
  serveApi,
  shellGatewayIssuer,
} from '@app/shared-contracts/testing/http-double';
import { HttpApiBuilder } from '@modern-js/bff-effect/effect-edge';
import { Deferred, Effect, Layer, Schema } from 'effect';
import { afterEach, describe, expect, it } from 'effect-rstest';
import { act, createElement } from 'react';
import { OpportunitySchema } from '../../shared/model/opportunity.ts';
import {
  RecordsApi,
  RecordsForbiddenProblemSchema,
  RecordsInternalProblemSchema,
  RecordsResponseSchema,
} from '../../shared/apis/records.ts';
import { RecordsPage } from '../../src/routes/[lang]/prodej/prilezitosti/page.tsx';
import { opportunityDetailState } from '../../src/routes/[lang]/prodej/prilezitosti/pipeline-detail-panel.tsx';
import { mountInRoute } from '../support/module-ui.ts';

const idOf = (suffix: number) => `0196a8a0-0000-7000-8000-${String(suffix).padStart(12, '0')}`;
const partyId = '0196a8a0-0000-7000-8000-0000000000aa';
const requestedId = idOf(1);

const opportunity = (suffix: number, title = `Příležitost ${suffix}`) =>
  Schema.decodeUnknownSync(OpportunitySchema)({
    amountMinor: 0,
    createdAt: '2026-10-13T08:00:00.000Z',
    currency: 'CZK',
    expectedCloseDate: '2026-11-30',
    id: idOf(suffix),
    lines: [],
    partyId,
    probability: 10,
    stage: 'LEAD',
    stageHistory: [],
    title,
    updatedAt: '2026-10-13T08:00:00.000Z',
  });

const completedRead = (items: readonly ReturnType<typeof opportunity>[]) => ({
  hasResponse: true,
  items,
  pending: false,
  requestedId,
});

const pageRecords = (items: readonly ReturnType<typeof opportunity>[]) =>
  Schema.decodeUnknownSync(RecordsResponseSchema)({
    actorPrincipalRef: { principalId: partyId, tenantId: partyId },
    canWrite: false,
    indicators: {
      byStage: [],
      lostCount: 0,
      openCount: items.length,
      openValueMinor: 0,
      weightedValueMinor: 0,
      winRate: null,
      wonCount: 0,
      wonValueMinor: 0,
    },
    items: items.map((item) => Schema.encodeSync(OpportunitySchema)(item)),
    revision: 1,
  });

const openPage = () =>
  mountInRoute(createElement(RecordsPage), {
    path: 'prodej/prilezitosti',
    url: `/cs/prodej/prilezitosti?opportunityId=${requestedId}`,
  });

const panel = () => document.querySelector('[role="dialog"]');
const flushReact = Effect.promise(() => act(() => Promise.resolve()));
const pageNetwork = (
  read: Effect.Effect<
    typeof RecordsResponseSchema.Type,
    typeof RecordsForbiddenProblemSchema.Type | typeof RecordsInternalProblemSchema.Type
  >,
) => {
  const Owner = RecordsApi.prefix('/sales-pipeline-api');
  return browserNetwork(
    shellGatewayIssuer({ 'sales-pipeline': '/sales-pipeline-api' }).application,
    serveApi(
      Owner,
      HttpApiBuilder.group(Owner, 'records', (group) => group.handle('execute', () => read)),
    ),
  );
};

afterEach(unmountAll);

describe('opportunity detail availability', () => {
  it('keeps the panel closed until a record is requested', () => {
    expect(opportunityDetailState({ hasResponse: true, items: [], pending: false })).toEqual({ status: 'closed' });
  });

  it('distinguishes pending reads, terminal failures and missing records', () => {
    const unresolved = { ...completedRead([]), hasResponse: false };
    for (const pending of [true, false]) {
      expect(opportunityDetailState({ ...unresolved, pending })).toEqual({ status: 'pending' });
    }
    expect(opportunityDetailState({ ...unresolved, loadError: 'forbidden', pending: true })).toEqual({
      status: 'denied',
    });
    expect(opportunityDetailState({ ...unresolved, loadError: 'unavailable' })).toEqual({ status: 'unavailable' });
    expect(opportunityDetailState(completedRead([opportunity(2)]))).toEqual({ status: 'missing' });
  });

  it('shows exactly the requested record when the completed read contains it', () => {
    const target = opportunity(1);
    const other = opportunity(2, 'Jiná příležitost');
    const state = opportunityDetailState(completedRead([other, target]));
    expect(state.status).toBe('present');
    if (state.status !== 'present') {
      return;
    }
    expect(state.opportunity).toBe(target);
  });

  it.live(
    'passes the requested id and the authorized read state to the detail panel',
    () =>
      Effect.gen(function* pageWiring() {
        yield* pinTestDocument;
        const target = opportunity(1, 'Vybraná obchodní příležitost');
        const other = opportunity(2, 'Jiná příležitost');
        const forbidden = yield* Schema.decodeUnknownEffect(RecordsForbiddenProblemSchema)({
          _tag: 'RecordsForbiddenProblem',
          detail: 'Přístup byl odepřen.',
          status: 403,
          title: 'Zakázáno',
          type: 'about:blank',
        });
        const internal = RecordsInternalProblemSchema.make({
          detail: 'Registr se nepodařilo načíst.',
          status: 500,
          title: 'Interní chyba',
          type: 'about:blank',
        });
        let reply: Effect.Effect<typeof RecordsResponseSchema.Type, typeof forbidden | typeof internal> =
          Effect.succeed(pageRecords([other, target]));
        const entered = yield* Deferred.make<boolean>();
        const release = yield* Deferred.make<boolean>();
        let firstGate = true;
        const held = new Set<string>();
        const network = pageNetwork(
          Effect.gen(function* readPage() {
            if (firstGate) {
              firstGate = false;
              held.add('initial-records');
              yield* Deferred.succeed(entered, true);
              yield* Deferred.await(release).pipe(Effect.ensuring(Effect.sync(() => held.delete('initial-records'))));
            }
            return yield* reply;
          }),
        );
        yield* Effect.gen(function* readStates() {
          yield* Layer.build(network);
          localStorage.setItem(DETAIL_VIEW_MODE_KEY, 'panel');
          yield* openPage();
          yield* Deferred.await(entered);
          yield* networkQuietExcept(held.size);
          expect(panel()).not.toBeNull();
          yield* Deferred.succeed(release, true);
          yield* networkIdle;
          yield* flushReact;
          expect(panel()).not.toBeNull();
          unmountAll();

          const states = [
            { response: Effect.succeed(pageRecords([other])) },
            { response: Effect.fail(forbidden) },
            { response: Effect.fail(internal) },
          ];
          for (const state of states) {
            reply = state.response;
            yield* openPage();
            yield* networkIdle;
            yield* flushReact;
            expect(panel()).not.toBeNull();
            unmountAll();
          }
        }).pipe(
          Effect.scoped,
          Effect.ensuring(
            Deferred.succeed(release, true).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  unmountAll();
                  localStorage.removeItem(DETAIL_VIEW_MODE_KEY);
                }),
              ),
            ),
          ),
        );
      }),
    // The file's first mount of the real opportunities page: 5.17 s on a loaded runner.
    { timeout: 20_000 },
  );
});
