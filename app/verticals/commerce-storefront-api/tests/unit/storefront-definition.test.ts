import { readStorefrontEndpoints } from '@app/commerce-storefront-api-contracts/annotations';
import {
  renderStorefrontRouteTables,
  storefrontRouteTablesEnd,
  storefrontRouteTablesStart,
} from '@app/commerce-storefront-api-contracts/consumer-route-tables';
import { Config, Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { readFileSync, writeFileSync } from 'node:fs';

import { channelRouteKeys, channelRoutes } from '../../api/ingress/channel-routes.ts';
import { commerceStorefrontApiApi, commerceStorefrontApiApiContract } from '../../shared/api.ts';

/*
 * The annotations of every mounted Storefront API endpoint (ADR-0037) are compared with what the edge declares for
 * the route, so an endpoint cannot be mounted with facts its handler does not keep.
 */

const discoveryQuestions = new Set<string>(['search.full', 'search.list', 'search.preview', 'search.suggestions']);
const { endpoints, gaps } = readStorefrontEndpoints(commerceStorefrontApiApi);

const declarationOf = (operationId: string) => {
  const declaredKey = channelRouteKeys.find((key) => key === operationId);
  expect(declaredKey, operationId).toBeDefined();
  return channelRoutes[declaredKey ?? 'context.read'];
};

describe('Commerce Storefront API definition', () => {
  it('mounts every Storefront API endpoint fully stated and declared by the edge, once each', () => {
    expect(gaps).toStrictEqual([]);
    expect(endpoints.map(({ operationId }) => operationId).toSorted()).toStrictEqual([...channelRouteKeys].toSorted());
  });

  it.each(endpoints)('states what $operationId is handled with', ({ annotations, operationId }) => {
    const route = declarationOf(operationId);
    expect(annotations.audience.channels).toStrictEqual(route.channels);
    expect(annotations.ownerOperations).toStrictEqual(route.ownerCalls);
    // A Guest or a signed-in Retail shopper of B2C, or on B2B the signed-in buyer of one company, on every question.
    if (discoveryQuestions.has(operationId)) {
      expect(route.form).toBe('publicRead');
      expect(annotations.audience).toStrictEqual({ actors: ['guest', 'retail', 'b2b'], channels: ['B2C', 'B2B'] });
      return;
    }
    const customers = route.channels.map((channel) => (channel === 'B2C' ? 'retail' : 'b2b'));
    const guestBesideCustomers = route.form === 'guestOrCustomerRead' || route.form === 'guestOrCustomerAction';
    const visitorAlone = route.form === 'publicRead' || route.form === 'publicAction';
    const expected = guestBesideCustomers ? ['guest', ...customers] : customers;
    expect(annotations.audience.actors).toStrictEqual(visitorAlone ? ['guest'] : expected);
  });

  it.each(endpoints)(
    'lists only the refusals a $operationId of its form can answer',
    ({ annotations, operationId }) => {
      const { form } = declarationOf(operationId);
      const codes = annotations.errorCodes;
      // Only a signed-in search (a Retail shopper's or a business buyer's question) asks Customer Context for a
      // discovery proof on an otherwise public read.
      const readsCustomer = form === 'customerRead' || discoveryQuestions.has(operationId);
      const guestOrCustomer = form === 'guestOrCustomerRead' || form === 'guestOrCustomerAction';
      const sessionFailures = ['CUSTOMER_SESSION_EXPIRED', 'CUSTOMER_SESSION_INVALID'];
      const expectedSessions = () => {
        if (readsCustomer) {
          return [...sessionFailures, 'CUSTOMER_SESSION_REQUIRED'];
        }
        if (form === 'customerAction') {
          return sessionFailures;
        }
        return operationId === 'customer-enrollments.start' ? ['CUSTOMER_SESSION_INVALID'] : [];
      };
      if (guestOrCustomer) {
        // The Guest-or-customer form answers both: the customer's refusals and a visitor's, with a change's own codes.
        expect(codes.some((code) => code.startsWith('ACTION_'))).toBe(form === 'guestOrCustomerAction');
        expect(codes.includes('CUSTOMER_SESSION_REQUIRED')).toBe(false);
      } else {
        expect(codes.filter((code) => code.startsWith('CUSTOMER_SESSION'))).toStrictEqual(expectedSessions());
        if (form === 'customerAction' || form === 'publicAction') {
          expect(codes.includes('ACTION_AUTHENTICATION_REQUIRED')).toBe(form === 'customerAction');
          expect(
            codes.filter((code) => code === 'OWNER_SERVICE_TIMEOUT' || code === 'CUSTOMER_DATA_UNAVAILABLE'),
          ).toStrictEqual([]);
        } else {
          expect(codes.filter((code) => code.startsWith('ACTION_'))).toStrictEqual([]);
        }
      }
      // Every customer read passes an owner's policy refusal on, which is the profile needing reconciliation.
      expect(codes.includes('PROFILE_RECONCILIATION_REQUIRED')).toBe(readsCustomer || guestOrCustomer);
    },
  );
});

const appRoot = new URL('../../../../', import.meta.url);
const consumerDocument = new URL('docs/architecture/COMMERCE_STOREFRONT_API_CONSUMER.md', appRoot);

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

/** `UPDATE_STOREFRONT_CONTRACT=true` writes the generated table into the consumer document. */
const updateContract = Config.Boolean('UPDATE_STOREFRONT_CONTRACT').pipe(Config.withDefault(false));

describe('Commerce Storefront consumer route table (#1413 AC-01, #1414)', () => {
  it.effect('keeps the consumer document route table as the definition generates it', () =>
    Effect.gen(function* routeTables() {
      const document = readFileSync(consumerDocument, 'utf-8');
      const start = document.indexOf(storefrontRouteTablesStart);
      const end = document.indexOf(storefrontRouteTablesEnd);
      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      const written = document.slice(start + storefrontRouteTablesStart.length, end);
      const generated = renderStorefrontRouteTables({
        endpoints,
        mountPrefix: commerceStorefrontApiApiContract.apiPrefix,
      });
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
