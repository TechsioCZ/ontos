import { operationalError } from '../rejection-test-helper.mjs';
import { createRequire } from 'node:module';
const resolveApp = createRequire(new URL('../../app/package.json', import.meta.url)).resolve;
const { Effect } = await import(resolveApp('effect'));
const { ActionRuntime, ReadRuntime } = await import(resolveApp('@app/core-runtime'));
const { ActionAuthority } = await import(resolveApp('@app/core-runtime/actions/runtime-wiring'));
const { OperationalScopeResolver } = await import(resolveApp('@app/core-runtime/operations/context'));

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { ensureAkrosPricingSupport } from '../../app/scripts/demo/akros-pricing-support.mts';

const tenantId = 'bceaa540-13eb-5508-9ac0-9ed7e40a2ee9';
const markets = ['EUR', 'EUR'].map((currency) => ({ currency, marketId: randomUUID() }));
const absent = {
  code: 'pricing_currency_support_not_initialized',
  outcome: 'SUPPORTED_CURRENCIES_UNAVAILABLE',
  reason: 'Absent',
  retryable: true,
};
function owner(initial, mode = 'normal') {
  const supportRootRef = {
    moduleId: 'commerce.pricing',
    resourceId: randomUUID(),
    resourceType: 'commerce.pricing.currency-support',
    tenantId,
  };
  const revision = (supportedCurrencies, generation) => ({
    effectivePeriod: {
      effectiveFrom: '2020-01-01T00:00:00.000Z',
      effectiveTo: mode === 'scheduled' ? '2099-01-01T00:00:00.000Z' : null,
    },
    generation,
    supportedCurrencies,
    supportRevisionRef: {
      ...supportRootRef,
      resourceId: randomUUID(),
      resourceType: 'commerce.pricing.currency-support-revision',
      supportRootId: supportRootRef.resourceId,
    },
  });
  let current = initial && revision(initial, 1);
  const keys = [];
  const writes = [];
  const principal = {
    authBindingId: randomUUID(),
    authMethod: 'session',
    principalId: randomUUID(),
    tenantId,
  };
  const input = {
    activeMarketIds: markets.map((m) => m.marketId),
    mode: 'apply',
    operator: { principal, requestHeaders: new Headers() },
    settings: markets,
  };
  let reads = 0;
  const read = ({ input: request, principal: caller, registration }) =>
    Effect.sync(() => {
      reads++;
      assert.equal(caller, principal);
      assert.equal(registration.descriptor.readKey, 'commerce.pricing.api.current-supported-currencies');
      assert.equal(request.tenantId, tenantId);
      if (mode === 'gap') {
        return { ...absent, code: 'pricing_currency_support_schedule_gap' };
      }
      if (!current) {
        return absent;
      }
      const { effectiveAt: observedAt } = request;
      const ownerRevision = current.supportRevisionRef.resourceId;
      const evidence = {
        observedAt,
        scheduleRevision: current.generation,
        supportRevisionRef: current.supportRevisionRef,
        supportRootRef,
      };
      return {
        ...request,
        ...current,
        ...evidence,
        completenessEvidence: {
          observedAt,
          ownerRevision,
          scope: { kind: 'EXACT_PREDICATE', predicateRef: 'pricing' },
        },
        currentnessEvidence: {
          ...evidence,
          evaluatedAt: observedAt,
          evaluationMode: 'CURRENT_WITH_REVALIDATION',
          revalidatedAt: observedAt,
        },
        factProofs: [
          { factRef: supportRootRef.resourceId, factRevisionRef: ownerRevision, verificationRef: 'receipt' },
        ],
        outcome: 'SUPPORTED_CURRENCIES_CURRENT',
        pricingRevision: ownerRevision,
        verificationRef: 'receipt',
      };
    });
  const write = ({ payload, principal: caller, registration, successContract, transport }) =>
    Effect.gen(function* dispatch() {
      assert.equal(caller, principal);
      assert.equal(registration.descriptor.actionKey, 'commerce.pricing.set-supported-currencies');
      assert.equal(registration.descriptor.accessDeclaration.key, 'commerce.pricing.currency-support.set');
      assert.equal(transport.intent, undefined);
      assert.equal(successContract, 'result');
      assert.match(transport.idempotencyKey, /^[a-f0-9]{64}$/);
      keys.push(transport.idempotencyKey);
      writes.push(payload);
      if (mode === 'proposal') {
        return { _tag: 'ActionProposalAccepted', expiresAt: '2099-01-01T00:00:00.000Z', proposalId: randomUUID() };
      }
      if (mode === 'timeout') {
        return yield* Effect.fail(new Error('timeout'));
      }
      const next = revision(payload.supportedCurrencies, (current?.generation ?? 0) + 1);
      current = {
        ...next,
        effectivePeriod: mode === 'wrong-date' ? next.effectivePeriod : payload.intendedEffectivePeriod,
      };
      if (mode === 'lost') {
        return yield* Effect.fail(new Error('lost receipt'));
      }
      return { changed: true, current, scheduleRevision: current.generation, supportRootRef };
    });
  const run = (overrides = {}) =>
    Effect.runPromise(
      ensureAkrosPricingSupport({ ...input, ...overrides }).pipe(
        Effect.provideService(OperationalScopeResolver, {
          resolve: ({ legalEntityScope, principal: who }) => {
            assert.equal(legalEntityScope, 'forbidden');
            return Effect.succeed({
              ...who,
              correlationId: randomUUID(),
              ...(mode === 'bad-scope' ? { tenantId: randomUUID() } : {}),
            });
          },
        }),
        Effect.provideService(ActionAuthority, {
          checkActionAuthorities: ({ actionKeys, scope }) => {
            assert.equal(scope.tenantId, tenantId);
            assert.deepEqual(actionKeys, ['commerce.pricing.set-supported-currencies']);
            return Effect.succeed([
              {
                actionKey: 'commerce.pricing.set-supported-currencies',
                execute: mode === 'denied' ? 'denied' : 'allowed',
                propose: 'allowed',
              },
            ]);
          },
          checkActionProposalPermission: () => Effect.die('unexpected proposal'),
        }),
        Effect.provideService(ReadRuntime, { runRead: read }),
        Effect.provideService(ActionRuntime, { runAction: write }),
      ),
    );
  return { input, keys, reads: () => reads, run, writes };
}

test('establishes once from active settings, respects changed currency and additional markets', async () => {
  const { run, writes } = owner();
  const settings = [...markets, { currency: 'PLN', marketId: randomUUID() }];
  assert.deepEqual((await run({ settings }))?.supportedCurrencies, ['EUR']);
  await run();
  assert.equal(writes.length, 1);
  assert.equal(writes[0]?.intent, 'ESTABLISH_CURRENT');
  const changed = settings.map((m, i) => (i === 1 ? { ...m, currency: 'CZK' } : m));
  assert.deepEqual((await run({ settings: changed }))?.supportedCurrencies, ['CZK', 'EUR']);
  assert.deepEqual(
    (await run({ activeMarketIds: changed.map((m) => m.marketId), settings: changed }))?.supportedCurrencies,
    ['CZK', 'EUR', 'PLN'],
  );
  const edit = writes[1];
  assert.equal(edit?.intent, 'VALUE_ONLY_CURRENT');
  assert.equal(edit.expectedState.scheduleRevision, 1);
  assert.deepEqual(edit.expectedState.future, []);
  assert.equal(edit.acknowledgement, undefined);
});
test('refuses mismatched, machine and company sessions before owner access', async () => {
  const { input, reads, run, writes } = owner();
  for (const invalid of [{ tenantId: randomUUID() }, { authMethod: 'api_key' }, { legalEntityId: randomUUID() }]) {
    await assert.rejects(
      run({
        operator: {
          ...input.operator,
          principal: { ...input.operator.principal, ...invalid },
        },
      }), operationalError);
  }
  assert.equal(reads(), 0);
  assert.equal(writes.length, 0);
  const mismatch = owner(undefined, 'bad-scope');
  await assert.rejects(mismatch.run(), operationalError);
  assert.equal(mismatch.reads(), 0);
});
test('refuses missing or duplicate active settings, gaps, scheduled changes and proposal-only authority', async () => {
  const { run, writes } = owner();
  for (const settings of [[], [...markets, markets[0]]]) {
    await assert.rejects(run({ settings }), operationalError);
  }
  assert.equal(writes.length, 0);
  for (const mode of ['gap', 'scheduled', 'denied']) {
    const o = owner(['USD'], mode);
    await assert.rejects(o.run(), operationalError);
    assert.equal(o.writes.length, 0);
  }
});
test('unknown outcome reuses the owner key and proposal results never count as success', async () => {
  for (const mode of ['proposal', 'timeout']) {
    const o = owner(undefined, mode);
    for (let i = 0; i < 2; i++) {
      await assert.rejects(o.run(), operationalError);
    }
    assert.equal(new Set(o.keys).size, 1);
  }
});
test('dry-run and verify never write, even with missing support; covered scheduled support blocks', async () => {
  const o = owner();
  await o.run({ mode: 'dry-run' });
  await assert.rejects(o.run({ mode: 'verify' }), operationalError);
  assert.equal(o.writes.length, 0);
  await assert.rejects(owner(['EUR'], 'scheduled').run(), operationalError);
});
test('observes after a lost response and checks the actual intended period', async () => {
  const o = owner(['USD'], 'lost');
  assert.deepEqual((await o.run())?.supportedCurrencies, ['EUR', 'USD']);
  await o.run();
  assert.equal(o.writes.length, 1);
  await assert.rejects(owner(undefined, 'wrong-date').run(), operationalError);
});
test('rejects a ninth merged currency before dispatch, including in dry-run', async () => {
  const o = owner(['AUD', 'CAD', 'CHF', 'CZK', 'GBP', 'JPY', 'PLN', 'USD']);
  for (const mode of ['dry-run', 'apply']) {
    await assert.rejects(o.run({ mode }), operationalError);
  }
  assert.equal(o.writes.length, 0);
});
