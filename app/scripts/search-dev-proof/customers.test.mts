import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { NodeServices } from '@effect/platform-node';
import { Effect, Layer, Option } from 'effect';
import { expect, it } from 'effect-rstest';

import { BUSINESS_CUSTOMERS_NEED, RETAIL_CUSTOMER_NEED, loadCustomers } from './customers.mts';
import type { JsonBody } from './http.mts';
import { ProofRecorder, ProofRecorderLive } from './report.mts';

/*
 * The customers file of the signed-in storefront checks: read only when private to its owner, decoded through its
 * schema, and every part DEV lacks reported MISSING with what to provision, never a secret.
 */

const directory = mkdtempSync(path.join(tmpdir(), 'search-dev-proof-customers-'));
const password = 'portal-secret-password';
const person = (name: string, principalId: string) => ({
  email: `${name}@example.invalid`,
  password,
  principalId,
});
const retailOnly = {
  portal: { authBaseUrl: 'https://portal.invalid/api/portal-auth', trustedOrigin: 'https://shop.invalid' },
  retail: {
    pricedQuery: 'orchidej',
    retailProfileId: 'f1e2d3c4-b5a6-4978-8a9b-0c1d2e3f4a5b',
    shopper: person('shopper', 'c2e1d3a6-55a0-4cf6-a6b3-6c1fbf8d0d0e'),
  },
  schemaVersion: 1,
};
const STEP = 'storefront customers';
const write = (name: string, content: JsonBody, mode: number) => {
  const file = path.join(directory, name);
  writeFileSync(file, JSON.stringify(content));
  chmodSync(file, mode);
  return file;
};

const load = (file: string) =>
  Effect.gen(function* loaded() {
    const customers = yield* loadCustomers(file);
    const recorder = yield* ProofRecorder;
    return { checks: yield* recorder.checks, customers, needs: yield* recorder.needsOnDev };
  }).pipe(Effect.provide(Layer.merge(ProofRecorderLive, NodeServices.layer)));

it.effect('reports an absent file MISSING with both needs', () =>
  Effect.gen(function* absent() {
    const { checks, customers, needs } = yield* load(path.join(directory, 'absent.json'));
    expect(Option.isNone(customers)).toBe(true);
    expect(checks).toMatchObject([{ phase: 'config', step: STEP, verdict: 'MISSING' }]);
    expect(needs).toEqual([RETAIL_CUSTOMER_NEED, BUSINESS_CUSTOMERS_NEED]);
  }),
);

it.effect('refuses a file others can read, without reading it', () =>
  Effect.gen(function* unsafe() {
    const { checks, customers } = yield* load(write('open.json', retailOnly, 0o644));
    expect(Option.isNone(customers)).toBe(true);
    expect(checks).toMatchObject([{ step: STEP, verdict: 'FAIL' }]);
  }),
);

it.effect('fails a file of another shape without quoting it', () =>
  Effect.gen(function* invalid() {
    const { checks } = yield* load(write('invalid.json', { ...retailOnly, schemaVersion: 2 }, 0o600));
    expect(checks).toMatchObject([{ step: STEP, verdict: 'FAIL' }]);
    expect(JSON.stringify(checks)).not.toContain(password);
  }),
);

it.effect('reads a Retail-only file and reports the business buyers MISSING, printing no password', () =>
  Effect.gen(function* retail() {
    const { checks, customers, needs } = yield* load(write('retail.json', retailOnly, 0o600));
    expect(customers.pipe(Option.map(({ retail: shopper }) => shopper?.pricedQuery))).toEqual(Option.some('orchidej'));
    expect(checks.map(({ step, verdict }) => [verdict, step])).toEqual([
      ['PASS', STEP],
      ['MISSING', 'business buyers'],
    ]);
    expect(needs).toEqual([BUSINESS_CUSTOMERS_NEED]);
    expect(JSON.stringify(checks)).not.toContain(password);
  }),
);

it.effect('refuses a portal URL with a query', () =>
  Effect.gen(function* withQuery() {
    const portal = {
      authBaseUrl: 'https://portal.invalid/api/portal-auth?next=1',
      trustedOrigin: 'https://shop.invalid',
    };
    const { checks } = yield* load(write('http.json', { ...retailOnly, portal }, 0o600));
    expect(checks).toMatchObject([{ step: STEP, verdict: 'FAIL' }]);
  }),
);
