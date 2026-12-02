import { storefrontProblemCatalogue } from '@app/commerce-storefront-api-contracts';
import { storefrontRouteInventory } from '@app/commerce-storefront-api-contracts/route-inventory';
import {
  renderStorefrontRouteTables,
  storefrontRouteTablesEnd,
  storefrontRouteTablesStart,
} from '@app/commerce-storefront-api-contracts/route-inventory-tables';
import { Config, Effect, SchemaAST } from 'effect';
import type { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

import { channelRouteKeys, channelRoutes } from '../../api/ingress/channel-routes.ts';
import { commerceStorefrontApiApi, commerceStorefrontApiApiContract } from '../../shared/api.ts';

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

const appRoot = new URL('../../../../', import.meta.url);
const consumerDocument = new URL('docs/architecture/COMMERCE_STOREFRONT_API_CONSUMER.md', appRoot);
const acceptanceRow = /^(?:ACT|ID|RD|SEC)-\d{2}$/u;

/** oxfmt pads cells and lengthens the separator row; neither is content. */
const cellsOf = (table: string) =>
  table
    .split('\n')
    .map((line) =>
      line
        .split('|')
        .map((cell) => cell.trim().replace(/^-+$/u, '---'))
        .join('|'),
    )
    .filter((line) => line !== '');

/** `UPDATE_STOREFRONT_CONTRACT=true` writes the generated tables into the consumer document. */
const updateContract = Config.Boolean('UPDATE_STOREFRONT_CONTRACT').pipe(Config.withDefault(false));

describe('Commerce Storefront route availability states (#1413 AC-01, #1414)', () => {
  it('records the real mount of the routes the inventory paths are relative to', () => {
    expect(storefrontRouteInventory.mountPrefix).toBe(commerceStorefrontApiApiContract.apiPrefix);
    for (const { path } of storefrontRouteInventory.routes) {
      expect(path.startsWith('/storefront/v1/')).toBe(true);
    }
  });

  it.each(storefrontRouteInventory.routes)('states $routeKey as available or blocked on its owners', (route) => {
    const { availability } = route;
    expect(['available', 'blocked-on-owner']).toContain(availability.state);
    expect(availability.ownerIssues).toStrictEqual([...new Set(availability.ownerIssues)].toSorted((a, b) => a - b));
    // A route waits on an owner exactly when it is not available; an available route may only wait with a component.
    expect(availability.ownerIssues.length > 0).toBe(availability.state === 'blocked-on-owner');
    for (const { ownerIssues } of availability.waitingComponents ?? []) {
      expect(ownerIssues.length).toBeGreaterThan(0);
    }
  });

  it.each(storefrontRouteInventory.routes)('names the positive and negative composed tests of $routeKey', (route) => {
    const { negative, positive } = route.availability.tests;
    expect(positive.length).toBeGreaterThan(0);
    expect(negative.length).toBeGreaterThan(0);
    for (const { file, rows } of [...positive, ...negative]) {
      expect(existsSync(new URL(file, appRoot))).toBe(true);
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.filter((row) => !acceptanceRow.test(row))).toStrictEqual([]);
    }
  });

  it('states every unpublished operation as blocked or deferred, with no route', () => {
    const operations = storefrontRouteInventory.unpublished.map(({ operation }) => operation);
    expect(new Set(operations).size).toBe(operations.length);
    for (const entry of storefrontRouteInventory.unpublished) {
      expect(['blocked-on-owner', 'deferred']).toContain(entry.state);
      expect(entry.reason).not.toBe('');
      expect(entry).not.toHaveProperty('path');
      expect(operations.some((operation) => entries.has(operation))).toBe(false);
    }
  });

  it.effect('keeps the consumer document route tables as the inventory generates them', () =>
    Effect.gen(function* routeTables() {
      const document = readFileSync(consumerDocument, 'utf-8');
      const start = document.indexOf(storefrontRouteTablesStart);
      const end = document.indexOf(storefrontRouteTablesEnd);
      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      const written = document.slice(start + storefrontRouteTablesStart.length, end);
      const generated = renderStorefrontRouteTables(storefrontRouteInventory);
      if (yield* updateContract) {
        writeFileSync(
          consumerDocument,
          `${document.slice(0, start + storefrontRouteTablesStart.length)}\n\n${generated}\n${document.slice(end)}`,
        );
        return;
      }
      expect(cellsOf(written)).toStrictEqual(cellsOf(generated));
    }),
  );
});
