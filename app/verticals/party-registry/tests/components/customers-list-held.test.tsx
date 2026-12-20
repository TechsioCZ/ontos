// @rstest-environment happy-dom
// The real strict store and held hook across reloads, served by the owners' real HTTP contracts.
import { passFakeTime, unmountAll, waitUntil, waitUntilOnFakeTimers } from '@app/admin-ui/testing/module-ui';
import { moduleChangeEvent } from '@app/shared-contracts/page-data';
import {
  browserNetwork,
  networkIdle,
  networkQuietExcept,
  pinTestDocument,
  serveApi,
  shellGatewayIssuer,
} from '@app/shared-contracts/testing/http-double';
import { commerceCustomerContextApi } from '@app/commerce-customer-context/api';
import { HttpApiBuilder } from '@modern-js/bff-effect/effect-edge';
import { act, cleanup, renderHook } from '@testing-library/react';
import { Deferred, Effect, Schema } from 'effect';
import { HttpApi } from 'effect/http-api';
import { afterEach, beforeEach, expect, it, rstest } from 'effect-rstest';
import {
  CustomerListApi,
  CustomerListForbiddenProblemSchema,
  CustomerListItemSchema,
} from '../../shared/apis/customer-list.ts';
import type { CustomerListRequest, CustomerListResponse } from '../../shared/apis/customer-list.ts';
import {
  customersData,
  customersQuery,
  useCustomersSnapshot,
} from '../../src/routes/[lang]/prodej/zakaznici/customers-data.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const partyId = '40000000-0000-4000-8000-000000000001';
const counterpartyId = '30000000-0000-4000-8000-000000000001';
const instant = '2026-10-15T10:00:00.000Z';
const customerOf = (partyRevision: number) =>
  Schema.decodeSync(CustomerListItemSchema)({
    city: null,
    companyId: null,
    counterpartyId,
    counterpartyRef: {
      moduleId: 'party.registry',
      resourceId: counterpartyId,
      resourceType: 'party.registry.counterparty',
      tenantId,
    },
    createdAt: instant,
    displayName: 'Customer',
    email: null,
    partyId,
    partyRef: { moduleId: 'party.registry', resourceId: partyId, resourceType: 'party.registry.party', tenantId },
    partyRevision,
    phone: null,
    status: 'ACTIVE',
    vatId: null,
  });
const denied = Schema.decodeSync(CustomerListForbiddenProblemSchema)({
  _tag: 'CustomerListForbiddenProblem',
  detail: 'Denied',
  status: 403,
  title: 'Forbidden',
  type: 'urn:test:denied',
});
const company = { legalEntityId: '60000000-0000-4000-8000-000000000001', principalId: 'principal-1', tenantId };
const otherCompany = { ...company, legalEntityId: '60000000-0000-4000-8000-000000000002' };

let answer: Effect.Effect<CustomerListResponse, typeof CustomerListForbiddenProblemSchema.Type>;
const reads: CustomerListRequest[] = [];
const OwnerListApi = CustomerListApi.prefix('/party-registry-api');
const listOwner = HttpApiBuilder.group(OwnerListApi, 'customerList', (group) =>
  group.handle('execute', ({ payload }) =>
    Effect.suspend(() => {
      reads.push(payload);
      return answer;
    }),
  ),
);
const OwnerMembershipsApi = HttpApi.make('CustomerSegmentsTestApi')
  .add(commerceCustomerContextApi.groups.counterpartyCustomerGroupMemberships)
  .prefix('/commerce-customer-context-api');
const membershipsOwner = HttpApiBuilder.group(OwnerMembershipsApi, 'counterpartyCustomerGroupMemberships', (group) =>
  group.handle('execute', () => Effect.succeed({ effectiveAt: instant, groups: [], items: [] })),
);
const network = browserNetwork(
  shellGatewayIssuer({
    'commerce-customer-context': '/commerce-customer-context-api',
    'party-registry': '/party-registry-api',
  }).application,
  serveApi(OwnerListApi, listOwner),
  serveApi(OwnerMembershipsApi, membershipsOwner),
);

/** What the page makes of the read: the rows it shows, or the state that replaces them. */
const tableOf = (snapshot: ReturnType<typeof useCustomersSnapshot>) =>
  snapshot.state === 'ready'
    ? snapshot.value.items.map((item) => ({
        counterpartyId: item.counterpartyId,
        partyId: item.partyId,
        partyRevision: item.partyRevision,
      }))
    : snapshot.state;
const before = [{ counterpartyId, partyId, partyRevision: 1 }];
const after = [{ counterpartyId, partyId, partyRevision: 2 }];
const shown: ReturnType<typeof tableOf>[] = [];
const useTable = ({ context }: { readonly context: typeof company }) => {
  const table = tableOf(useCustomersSnapshot(customersQuery(context)));
  shown.push(table);
  return table;
};

/** A live change arrives: every strict store drops what it has and mounted readers read again. */
const liveChange = () => {
  act(() => {
    window.dispatchEvent(new Event(moduleChangeEvent));
  });
};

beforeEach(() => {
  answer = Effect.succeed({ items: [customerOf(1)] });
  reads.length = 0;
  customersData.invalidate();
  shown.length = 0;
});
afterEach(() => {
  cleanup();
  unmountAll();
  rstest.useRealTimers();
});

it.layer(network, { excludeTestServices: true })('customers list held', (suite) => {
  suite.effect('the rows stay on screen while the same register reloads', () =>
    Effect.gen(function* held() {
      yield* pinTestDocument;
      yield* customersData.read(customersQuery(company));
      const { result } = renderHook(useTable, { initialProps: { context: company } });
      expect(result.current).toEqual(before);

      const gate = yield* Deferred.make<boolean>();
      answer = Deferred.await(gate).pipe(Effect.as({ items: [customerOf(2)] }));
      shown.length = 0;
      liveChange();
      // Only the list handler awaits gate; memberships and gateway requests must finish.
      yield* networkQuietExcept(1);
      expect(customersData.snapshot(customersQuery(company)).state).toBe('pending');
      expect(shown.length).toBeGreaterThan(0);
      for (const table of shown) {
        expect(table).toEqual(before);
      }

      yield* Deferred.succeed(gate, true);
      yield* waitUntil(() => Array.isArray(result.current) && result.current[0]?.partyRevision === 2);
      yield* networkIdle;
      expect(result.current).toEqual(after);
      expect(shown.filter((table) => !Array.isArray(table))).toEqual([]);
    }),
  );

  suite.effect('another company never shows the rows held for the company before it', () =>
    Effect.gen(function* otherScope() {
      yield* pinTestDocument;
      yield* customersData.read(customersQuery(company));
      const { rerender, result } = renderHook(useTable, { initialProps: { context: company } });
      expect(result.current).toEqual(before);

      const gate = yield* Deferred.make<boolean>();
      answer = Deferred.await(gate).pipe(Effect.as({ items: [customerOf(3)] }));
      liveChange();
      shown.length = 0;
      rerender({ context: otherCompany });
      // Only the first company's list handler awaits gate; the other scope has not been loaded.
      yield* networkQuietExcept(1);
      expect(new Set(shown)).toEqual(new Set(['pending']));
      yield* Deferred.succeed(gate, true);
      yield* waitUntil(() => customersData.snapshot(customersQuery(company)).state === 'ready');
      yield* networkIdle;
      // Flush the switched consumer's React commit after the old cache's completion, not just its HTTP task.
      yield* Effect.promise(() => act(() => Promise.resolve()));
      expect(result.current).toBe('pending');
      expect(customersData.snapshot(customersQuery(otherCompany)).state).toBe('pending');
      expect(new Set(shown)).toEqual(new Set(['pending']));
    }),
  );

  suite.effect('a refused reload takes the held rows away at once', () =>
    Effect.gen(function* refused() {
      yield* pinTestDocument;
      yield* customersData.read(customersQuery(company));
      const { result } = renderHook(useTable, { initialProps: { context: company } });
      expect(result.current).toEqual(before);

      answer = Effect.fail(denied);
      liveChange();
      yield* waitUntil(() => result.current === 'failed');
      expect(result.current).toBe('failed');
    }),
  );

  suite.effect('a list reopened after its rows went stale shows them at once and reloads once', () =>
    Effect.gen(function* reopenedList() {
      // The store's freshness window runs on the browser runtime's clock: `setTimeout` and `Date`.
      rstest.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      yield* pinTestDocument;
      yield* customersData.read(customersQuery(company));
      const first = renderHook(useTable, { initialProps: { context: company } });
      expect(first.result.current).toEqual(before);
      first.unmount();

      // Let the real store's 20 s freshness window pass with no mounted reader.
      yield* passFakeTime('30 seconds');
      const loadsBefore = reads.length;
      shown.length = 0;
      const second = renderHook(useTable, { initialProps: { context: company } });
      expect(shown[0]).toEqual(before);
      expect(shown).not.toContain('pending');
      // The page's mount effect starts the one background reload that follows.
      act(() => {
        customersData.ensure(customersQuery(company));
      });
      yield* waitUntilOnFakeTimers(() => customersData.snapshot(customersQuery(company)).state === 'ready');
      yield* passFakeTime('1 second', { between: networkIdle });
      expect(reads.length - loadsBefore).toBe(1);
      expect(second.result.current).toEqual(before);
      second.unmount();
    }),
  );
});
