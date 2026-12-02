import { storefrontProblemCatalogue } from '@app/commerce-storefront-api-contracts';
import { storefrontRouteInventory } from '@app/commerce-storefront-api-contracts/route-inventory';
import { SchemaAST } from 'effect';
import type { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { channelRouteKeys, channelRoutes } from '../../api/ingress/channel-routes.ts';
import { commerceStorefrontApiApi } from '../../shared/api.ts';

/*
 * The committed inventory of published routes (#1414, AC-01) is compared with what is actually mounted, so a route
 * cannot be published, changed or removed without its record.
 */

/** The member names of an object, or of every alternative of a union of objects. */
const memberNames = (ast: SchemaAST.AST): readonly string[] => {
  if (SchemaAST.isObjects(ast)) {
    return ast.propertySignatures.map(({ name }) => String(name));
  }
  return SchemaAST.isUnion(ast) ? ast.types.flatMap(memberNames) : [];
};
const fieldsOf = (schema: Schema.Top | undefined): readonly string[] =>
  schema === undefined ? [] : memberNames(schema.ast);

const mounted = Object.values(commerceStorefrontApiApi.groups)
  .filter((group) => group.identifier !== 'foundation')
  .flatMap((group) =>
    Object.values(group.endpoints).map((endpoint) => ({
      endpoint,
      routeKey: `${group.identifier}.${endpoint.identifier}`,
    })),
  );

const entries = new Map<string, (typeof storefrontRouteInventory.routes)[number]>(
  storefrontRouteInventory.routes.map((entry) => [entry.routeKey, entry]),
);

describe('Commerce Storefront published route inventory', () => {
  it('records exactly the mounted routes, once each', () => {
    expect(storefrontRouteInventory.routes.map(({ routeKey }) => routeKey).toSorted()).toStrictEqual(
      mounted.map(({ routeKey }) => routeKey).toSorted(),
    );
  });

  it.each(mounted)('records what $routeKey is mounted with', ({ endpoint, routeKey }) => {
    const entry = entries.get(routeKey);
    const declaredKey = channelRouteKeys.find((key) => key === routeKey);
    expect(declaredKey).toBeDefined();
    const route = channelRoutes[declaredKey ?? 'context.read'];
    expect(entry).toMatchObject({ method: endpoint.method, path: endpoint.path });
    expect(entry?.channels).toStrictEqual(route.channels);
    expect(entry?.ownerOperations).toStrictEqual(route.ownerCalls);
    expect(entry?.actors).toStrictEqual(
      route.form === 'publicRead' ? ['guest'] : route.channels.map((channel) => (channel === 'B2C' ? 'retail' : 'b2b')),
    );
    const sends = (name: string) => entry?.requestHeaders.some((header) => header === name);
    expect(sends('ontos-customer-session')).toBe(route.form !== 'publicRead');
    expect(sends('idempotency-key')).toBe(route.form === 'customerAction');
    const payload = [...endpoint.payload.values()].flatMap(({ schemas }) => schemas);
    expect(entry?.requestFields).toStrictEqual(
      [endpoint.params, endpoint.query, ...payload].flatMap((schema) => fieldsOf(schema)).toSorted(),
    );
    expect(entry?.responseFields).toStrictEqual([...endpoint.success].flatMap((schema) => fieldsOf(schema)).toSorted());
    expect(entry?.errorCodes.filter((code) => !(code in storefrontProblemCatalogue))).toStrictEqual([]);
    expect(entry?.errorCodes).toStrictEqual([...new Set(entry?.errorCodes)].toSorted());
    expect(entry?.permission).not.toBe('');
  });

  it.each(mounted)('lists only the refusals a $routeKey of its form can answer', ({ routeKey }) => {
    const declaredKey = channelRouteKeys.find((key) => key === routeKey);
    const { form } = channelRoutes[declaredKey ?? 'context.read'];
    const codes = entries.get(routeKey)?.errorCodes ?? [];
    // A read never answers a change's code; a change states its own authentication and timeout answers.
    const answersOnlyChanges = new Set([
      'CUSTOMER_SESSION_REQUIRED',
      'OWNER_SERVICE_TIMEOUT',
      'CUSTOMER_DATA_UNAVAILABLE',
    ]);
    // A public read ignores any customer session it is sent, so it never answers one.
    if (form === 'publicRead') {
      expect(codes.filter((code) => code.startsWith('CUSTOMER_SESSION'))).toStrictEqual([]);
    }
    if (form === 'customerAction') {
      expect(codes.filter((code) => answersOnlyChanges.has(code))).toStrictEqual([]);
    } else {
      expect(codes.filter((code) => code.startsWith('ACTION_'))).toStrictEqual([]);
    }
    // Every customer read passes an owner's policy refusal on, which is the profile needing reconciliation.
    expect(codes.some((code) => code === 'PROFILE_RECONCILIATION_REQUIRED')).toBe(form === 'customerRead');
  });
});
