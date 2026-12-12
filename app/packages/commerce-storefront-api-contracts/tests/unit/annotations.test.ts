import { Context, Option, Record, Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';
import { describe, expect, it } from 'effect-rstest';
import { existsSync } from 'node:fs';

import { StorefrontEndpointsAnnotation, readStorefrontEndpoints, storefrontEndpoints } from '../../src/annotations.ts';
import { storefrontProblemCatalogue } from '../../src/error-catalogue.ts';
import { storefrontOpenApiDocument } from '../../src/openapi.ts';
import { StorefrontApi } from '../../src/storefront-api.ts';

const appRoot = new URL('../../../../', import.meta.url);
const acceptanceRow = /^(?:ACT|ID|RD|SEC)-\d{2}$/u;
/**
 * Demo divergence (demo/sales-crm only): main's Shell hosts the composed Storefront tests over main's commerce external
 * identity. The demo Shell installs the external identity providers that modules declare instead (bd2d09d721) and does
 * not carry those Shell tests, so on demo only the named tests outside the Shell must exist.
 */
const MAIN_SHELL_COMPOSED_TESTS = 'apps/shell-super-app/tests/integration/';
const { endpoints, gaps } = readStorefrontEndpoints(StorefrontApi);

const facts = {
  acceptance: {
    negative: [{ file: 'negative.test.ts', rows: ['RD-08'] }],
    positive: [{ file: 'positive.test.ts', rows: ['RD-01'] }],
  },
  audience: { actors: ['guest'], channels: ['B2C'] },
  errorCodes: ['REQUEST_INVALID', 'INTERNAL_ERROR', 'REQUEST_INVALID'],
  ownerIssues: [9, 3],
  ownerOperations: ['owner.api.read'],
  permission: 'a permission',
  purpose: 'What it is for.',
  waitingComponents: [],
} as const;

const statedEndpoints = [HttpApiEndpoint.get('stated', '/storefront/v2/stated')] as const;
const statedFacts = Context.get(storefrontEndpoints(statedEndpoints, { stated: facts }), StorefrontEndpointsAnnotation);
const statedAnnotations = Record.get(statedFacts, 'stated').pipe(Option.getOrThrow);

/** A group whose annotation misses one endpoint, states one without purpose and names one the group does not add. */
const toyApi = HttpApi.make('Toy').add(
  HttpApiGroup.make('toy')
    .add(...statedEndpoints)
    .add(HttpApiEndpoint.get('bare', '/storefront/v1/bare', { success: Schema.String }))
    .add(HttpApiEndpoint.post('partial', '/storefront/v1/partial'))
    .add(HttpApiEndpoint.get('unversioned', '/storefront/latest/thing'))
    .add(HttpApiEndpoint.get('readiness', '/toy/readiness'))
    .annotateMerge(
      Context.make(StorefrontEndpointsAnnotation, {
        ...statedFacts,
        partial: { ...statedAnnotations, purpose: '' },
        removed: statedAnnotations,
        unversioned: statedAnnotations,
      }),
    ),
);

describe('Storefront endpoint annotations', () => {
  it('reads every endpoint of the Storefront API fully stated, under a versioned path', () => {
    expect(gaps).toStrictEqual([]);
    expect(endpoints.length).toBeGreaterThan(0);
    for (const { path, version } of endpoints) {
      expect(path.startsWith(`/storefront/v${version}/`)).toBe(true);
    }
    expect(new Set(endpoints.map(({ operationId }) => operationId)).size).toBe(endpoints.length);
  });

  it('reports missing facts, an empty purpose, facts of no endpoint and an unversioned path, and ignores the rest', () => {
    const toy = readStorefrontEndpoints(toyApi);
    expect(toy.endpoints.map(({ operationId }) => operationId)).toStrictEqual(['toy.stated']);
    expect(toy.gaps).toStrictEqual([
      {
        method: 'GET',
        missing: ['facts'],
        operationId: 'toy.bare',
        path: '/storefront/v1/bare',
      },
      {
        method: 'POST',
        missing: ['purpose'],
        operationId: 'toy.partial',
        path: '/storefront/v1/partial',
      },
      { method: '', missing: ['endpoint'], operationId: 'toy.removed', path: '' },
      { method: 'GET', missing: ['path'], operationId: 'toy.unversioned', path: '/storefront/latest/thing' },
    ]);
  });

  it('makes a missing or an extra endpoint name of a group a type error', () => {
    const twoEndpoints = [
      HttpApiEndpoint.get('first', '/storefront/v1/first'),
      HttpApiEndpoint.get('second', '/storefront/v1/second'),
    ] as const;
    // @ts-expect-error -- the facts of 'second' are missing
    const missing = storefrontEndpoints(twoEndpoints, { first: facts });
    // @ts-expect-error -- 'third' is not an endpoint of the group
    const extra = storefrontEndpoints(twoEndpoints, { first: facts, second: facts, third: facts });
    expect(Object.keys(Context.get(missing, StorefrontEndpointsAnnotation))).toStrictEqual(['first']);
    expect(Object.keys(Context.get(extra, StorefrontEndpointsAnnotation))).toStrictEqual(['first', 'second']);
  });

  it('derives the availability state and sorted codes, and emits the facts as x-ontos extensions', () => {
    const [stated] = readStorefrontEndpoints(toyApi).endpoints;
    expect(stated?.version).toBe(2);
    expect(stated?.annotations.errorCodes).toStrictEqual(['INTERNAL_ERROR', 'REQUEST_INVALID']);
    expect(stated?.annotations.availability).toStrictEqual({
      ownerIssues: [3, 9],
      state: 'blocked-on-owner',
      waitingComponents: [],
    });
    const operation = storefrontOpenApiDocument(toyApi, '/toy').paths['/storefront/v2/stated']?.get;
    expect(operation).toMatchObject({
      description: facts.purpose,
      'x-ontos-acceptance': facts.acceptance,
      'x-ontos-audience': facts.audience,
      'x-ontos-availability': stated?.annotations.availability,
      'x-ontos-error-codes': ['INTERNAL_ERROR', 'REQUEST_INVALID'],
      'x-ontos-owner-operations': facts.ownerOperations,
      'x-ontos-permission': facts.permission,
    });
  });

  it.each(endpoints)('states $operationId as available or blocked on its owners', ({ annotations }) => {
    const { availability, errorCodes, permission } = annotations;
    // An endpoint waits on an owner exactly when it is not available; an available one may only wait with a component.
    expect(availability.ownerIssues.length > 0).toBe(availability.state === 'blocked-on-owner');
    for (const { ownerIssues } of availability.waitingComponents) {
      expect(ownerIssues.length).toBeGreaterThan(0);
    }
    expect(errorCodes.filter((code) => !(code in storefrontProblemCatalogue))).toStrictEqual([]);
    expect(permission).not.toBe('');
  });

  it.each(endpoints)('names the positive and negative composed tests of $operationId', ({ annotations }) => {
    const { negative, positive } = annotations.acceptance;
    expect(positive.length).toBeGreaterThan(0);
    expect(negative.length).toBeGreaterThan(0);
    for (const { file, rows } of [...positive, ...negative]) {
      expect(file.startsWith(MAIN_SHELL_COMPOSED_TESTS) || existsSync(new URL(file, appRoot)), file).toBe(true);
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.filter((row) => !acceptanceRow.test(row))).toStrictEqual([]);
    }
  });
});
