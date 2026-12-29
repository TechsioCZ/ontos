import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { NodeServices } from '@effect/platform-node';
import { Effect, Layer, Option } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';

import {
  BUSINESS_CUSTOMERS_NEED,
  RETAIL_CUSTOMER_NEED,
  loadCustomers,
  portalEndpoint,
  setupPortal,
} from './customers.mts';
import type { JsonBody } from './http.mts';
import { signInPerson, signOutPerson, verifyEmail } from './portal.mts';
import { ProofRecorder, proofRecorder } from './report.mts';

/*
 * The customers file of the signed-in storefront checks: read only when private to its owner, decoded through its
 * schema, and every part DEV lacks reported MISSING with what to provision, never a secret.
 */

const directory = mkdtempSync(path.join(tmpdir(), 'search-dev-proof-customers-'));
const password = 'portal-secret-password';
const host = 'shell.invalid';
const shell = `https://${host}`;
const shop = 'https://shop.invalid';
const retailOnly = {
  portal: {
    authBaseUrl: 'https://shell.invalid/commerce-customer-context-api/api/portal-auth',
    trustedOrigin: shop,
  },
  retail: {
    pricedQuery: 'orchidej',
    retailProfileId: 'f1e2d3c4-b5a6-4978-8a9b-0c1d2e3f4a5b',
    shopper: { email: 'shopper@example.invalid', password },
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

const config = write('dev.json', { origins: { shell, storefront: shop } }, 0o600);
const load = (file: string) =>
  Effect.gen(function* loaded() {
    const customers = yield* loadCustomers(file, shell, config).pipe(
      Effect.provideContext(yield* Layer.build(NodeServices.layer)),
    );
    const recorder = yield* ProofRecorder;
    return { checks: yield* recorder.checks, customers, needs: yield* recorder.needsOnDev };
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder));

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
      authBaseUrl: 'https://shell.invalid/commerce-customer-context-api/api/portal-auth?next=1',
      trustedOrigin: shop,
    };
    const { checks } = yield* load(write('http.json', { ...retailOnly, portal }, 0o600));
    expect(checks).toMatchObject([{ step: STEP, verdict: 'FAIL' }]);
  }),
);

it.effect('reads dedicated credentials privately without accepting an asserted principal or Shell origin', () =>
  Effect.gen(function* dedicated() {
    const provision = {
      administrator: { email: 'private@example.invalid', password, principalId: 'untrusted' },
      resolveKey: 'private-resolver',
      runId: 'b0000000-0000-4000-8000-000000000001',
      shellOrigin: 'https://untrusted.invalid',
      validFrom: '2026-01-01T00:00:00.000Z',
    };
    const { checks, customers } = yield* load(write('dedicated.json', { ...retailOnly, b2b: { provision } }, 0o600));
    const privateInputs = Option.getOrUndefined(customers)?.b2b?.provision;
    expect(privateInputs?.runId).toBe(provision.runId);
    expect(privateInputs?.administrator).not.toHaveProperty('principalId');
    expect(privateInputs).not.toHaveProperty('shellOrigin');
    expect(JSON.stringify(checks)).not.toContain('private');
    expect(JSON.stringify(privateInputs)).not.toContain(provision.resolveKey);
  }),
);

it.effect('only sends credentials to the configured DEV public portal and never follows redirects', () =>
  Effect.gen(function* pinned() {
    const calls: Request[] = [];
    const send: typeof fetch = async (input, init) => {
      calls.push(new Request(input, init));
      return Response.redirect('https://other.invalid/', 307);
    };
    const { authBaseUrl, trustedOrigin } = retailOnly.portal;
    const client = yield* Layer.build(FetchHttpClient.layer);
    const attempt = (portal: typeof retailOnly.portal) =>
      Effect.gen(function* login() {
        const standalone = yield* setupPortal(shell, config, portal).pipe(
          Effect.provideServiceEffect(ProofRecorder, proofRecorder),
          Effect.provideContext(yield* Layer.build(NodeServices.layer)),
        );
        const { customers } = yield* load(write('destination.json', { ...retailOnly, portal }, 0o600));
        expect(Option.isSome(standalone)).toBe(Option.isSome(customers));
        if (Option.isSome(customers) && customers.value.retail !== undefined) {
          const endpoint = portalEndpoint(customers.value);
          const { shopper } = customers.value.retail;
          yield* signInPerson(endpoint, shopper);
          yield* signOutPerson(endpoint, shopper.password);
          yield* verifyEmail(endpoint, shopper.password);
        }
        return customers;
      }).pipe(Effect.provideContext(client), Effect.provideService(FetchHttpClient.Fetch, send));
    for (const url of [
      authBaseUrl.replace(host, 'other.invalid'),
      authBaseUrl.replace(host, 'user@shell.invalid'),
      authBaseUrl.replace(host, 'shell.invalid:443'),
      authBaseUrl.replace(host, 'shell.invalid:8443'),
      authBaseUrl.replace('/commerce-customer-context-api', ''),
      authBaseUrl.replace('/api/', '/wrong/%2e%2e/api/'),
      `${authBaseUrl}/`,
      `${authBaseUrl}?`,
      `${authBaseUrl}#`,
      `${authBaseUrl}/other`,
    ]) {
      expect(Option.isNone(yield* attempt({ authBaseUrl: url, trustedOrigin }))).toBe(true);
    }
    for (const value of [
      'https://other.invalid',
      `${trustedOrigin}/scope`,
      `${trustedOrigin}:443`,
      `${trustedOrigin}#`,
    ]) {
      expect(Option.isNone(yield* attempt({ authBaseUrl, trustedOrigin: value }))).toBe(true);
    }
    expect(calls).toHaveLength(0);
    expect(Option.isSome(yield* attempt(retailOnly.portal))).toBe(true);
    expect(calls.map((request) => new URL(request.url).pathname)).toEqual(
      ['/sign-in/email', '/sign-out', '/verify-email'].map((suffix) => new URL(authBaseUrl).pathname + suffix),
    );
    for (const request of calls) {
      expect(new URL(request.url).origin).toBe(shell);
      expect(request.headers.get('origin')).toBe(trustedOrigin);
      expect(request.redirect).toBe('error');
    }
  }),
);
