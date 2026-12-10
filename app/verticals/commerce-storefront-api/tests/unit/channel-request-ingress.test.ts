// @rstest-environment node
import { readStorefrontEndpoints } from '@app/commerce-storefront-api-contracts/annotations';
import { storefrontMethodCarriesBody } from '@app/commerce-storefront-api-contracts/channel-request';
import { StorefrontApi } from '@app/commerce-storefront-api-contracts/storefront-api';
import { expect, it } from 'effect-rstest';

import { CHANGE_BODY_CEILING_BYTES } from '../../api/ingress/channel-routes.ts';
import serverConfig, {
  MAX_CHANGE_BODY_BYTES,
  requestBodyGuard,
  withoutRequestBody,
} from '../../server/modern.server.ts';

/*
 * The framework buffers and parses a JSON body of any size before routing or authentication. Only a change of a channel
 * path with a bounded declared length keeps its body; every other body is dropped unread before the BFF handler.
 */

const prefix = '/commerce-storefront-api-api';
const host = 'https://edge.example.test';

/** A body that never ends: reading it whole would hang, and `pulls` shows whether anything read it. */
const endlessRequest = (path: string, method: string, headers: Readonly<Record<string, string>> = {}) => {
  const observed = { pulls: 0 };
  const init: RequestInit & { readonly duplex: 'half' } = {
    body: new ReadableStream<Uint8Array>(
      {
        pull: (controller) => {
          observed.pulls += 1;
          controller.enqueue(new TextEncoder().encode(' '.repeat(1024)));
        },
      },
      { highWaterMark: 0 },
    ),
    duplex: 'half',
    headers: {
      authorization: 'Bearer kept',
      'content-length': '4096',
      'content-type': 'application/json',
      ...headers,
    },
    method,
  };
  return { observed, request: new Request(`${host}${path}`, init) };
};

const expectDropped = (
  { observed, request }: ReturnType<typeof endlessRequest>,
  declaredLength: string | null = null,
) => {
  const bounded = withoutRequestBody(request);
  expect(bounded.body).toBeNull();
  expect([bounded.method, bounded.url, bounded.headers.get('authorization')]).toEqual([
    request.method,
    request.url,
    'Bearer kept',
  ]);
  expect([bounded.headers.get('content-type'), bounded.headers.get('content-length')]).toEqual([null, declaredLength]);
  expect(observed.pulls).toBe(0);
};

const change = `${prefix}/storefront/v1/retail-profiles/p/addresses`;

it('keeps a JSON body for a create, a set or a partial change, and never for a read or a removal', () => {
  expect(['DELETE', 'GET', 'HEAD', 'PATCH', 'POST', 'PUT'].filter(storefrontMethodCarriesBody)).toEqual([
    'PATCH',
    'POST',
    'PUT',
  ]);
});

it('keeps only a bounded JSON change of a published change path, unread', () => {
  const changes = readStorefrontEndpoints(StorefrontApi).endpoints.filter(({ method }) =>
    storefrontMethodCarriesBody(method),
  );
  expect(changes.map(({ method }) => method)).toContain('PUT');
  for (const { method, path } of changes) {
    const { observed, request } = endlessRequest(`${prefix}${path.replaceAll(/:[A-Za-z]+/gu, 'one-id')}`, method, {
      'content-type': 'application/json; charset=utf-8',
    });
    expect(withoutRequestBody(request)).toBe(request);
    expect(observed.pulls).toBe(0);
  }
  for (const method of ['GET', 'HEAD']) {
    const request = new Request(`${host}${prefix}/storefront/v1/context`, { method });
    expect(withoutRequestBody(request)).toBe(request);
  }
});

it('drops every other request body unread and keeps the rest of the request', () => {
  for (const method of ['PATCH', 'DELETE', 'OPTIONS']) {
    expectDropped(endlessRequest(change, method));
  }
  // A removal states no body, even on a path that publishes one.
  for (const { path } of readStorefrontEndpoints(StorefrontApi).endpoints.filter(({ method }) => method === 'DELETE')) {
    expectDropped(endlessRequest(`${prefix}${path.replaceAll(/:[A-Za-z]+/gu, 'one-id')}`, 'DELETE'));
  }
  expectDropped(endlessRequest(`${prefix}/_data/batch`, 'POST'));
  // Only a published change path with its published method: not a read, an unknown or longer path, or another mount.
  expectDropped(endlessRequest(change, 'PUT'));
  for (const path of [
    `${prefix}/storefront/v1/context`,
    `${prefix}/storefront/v1/unpublished`,
    `${prefix}/storefront/v2/retail-profiles/p/addresses`,
    `${prefix}/storefront/v1/retail-profiles/p/q/addresses`,
    `${change}/more`,
    `/_data${change}`,
    '/storefront/v1/retail-profiles/p/addresses',
  ]) {
    expectDropped(endlessRequest(path, 'POST'));
  }
  expectDropped(endlessRequest(change, 'POST', { 'content-type': 'text/plain' }));
  expectDropped(endlessRequest(change, 'POST', { 'content-length': 'many' }));
  // An oversize declaration stays, so the route answers it as too large instead of an invalid request.
  expectDropped(endlessRequest(change, 'POST', { 'content-length': '65537' }), '65537');
  // A body of no declared length cannot be bounded unread: it is declared over the ceiling, so the route refuses it.
  expectDropped(endlessRequest(change, 'POST', { 'transfer-encoding': 'chunked' }), '65537');
});

it('runs the body guard before every route of the server', () => {
  const { handler, method, name, order, path } = requestBodyGuard;
  expect({ method, order, path }).toEqual({ method: 'all', order: 'pre', path: '*' });
  expect(serverConfig.plugins.map((plugin) => plugin.name)).toEqual([name]);
  const context = { req: { raw: endlessRequest(`${prefix}/_data/batch`, 'POST').request } };
  expect(handler(context, () => 'next')).toBe('next');
  expect(context.req.raw.body).toBeNull();
});

it('guards exactly the ceiling that the configured route limits may not exceed', () => {
  expect(MAX_CHANGE_BODY_BYTES).toBe(CHANGE_BODY_CEILING_BYTES);
});
