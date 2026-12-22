import { expect, it } from 'effect-rstest';

import {
  customerListRequest,
  decodeCustomerListQuery,
  defaultCustomerListState,
  encodeCustomerListQuery,
  parseCustomersSearch,
  serializeCustomersSearch,
  sameCustomerListState,
} from '../../src/routes/[lang]/prodej/zakaznici/customer-list-state.ts';

it('parses and serializes shareable page, filter and search state', () => {
  const state = parseCustomersSearch('?q=Dvo%C5%99%C3%A1k&status=archived&page=11&pageSize=100&tab=orders');
  expect(state).toEqual({ page: 11, pageSize: 100, search: 'Dvořák', status: 'ARCHIVED' });
  expect(serializeCustomersSearch('?tab=orders', state)).toBe(
    '?tab=orders&q=Dvo%C5%99%C3%A1k&status=archived&page=11&pageSize=100',
  );
  expect(serializeCustomersSearch('?q=old&page=3&tab=orders', defaultCustomerListState)).toBe('?tab=orders');
});

it('falls back to the default first page for invalid or unrelated query values', () => {
  expect(parseCustomersSearch('')).toEqual(defaultCustomerListState);
  expect(parseCustomersSearch('?page=0&pageSize=999&status=weird&q=')).toEqual(defaultCustomerListState);
  expect(parseCustomersSearch('?status=companies').status).toBe('ACTIVE_COMPANIES');
  expect(parseCustomersSearch('?status=ACTIVE_COMPANIES').status).toBe('ACTIVE_COMPANIES');
});

it('maps UI state onto the bounded server request', () => {
  expect(customerListRequest({ page: 11, pageSize: 50, search: '  dvorak  ', status: 'ALL' })).toEqual({
    limit: 50,
    page: 11,
    search: 'dvorak',
    status: 'ALL',
  });
  expect(customerListRequest({ page: 1, pageSize: 200, search: '', status: 'ACTIVE_COMPANIES' })).toEqual({
    hasCompanyId: true,
    limit: 200,
    page: 1,
    status: 'ACTIVE',
  });
});

it('round-trips the complete list state through the page-data query key', () => {
  const state = { page: 2, pageSize: 100, search: 'dvorak', status: 'ARCHIVED' as const };
  const key = encodeCustomerListQuery('scope-a', state);
  expect(decodeCustomerListQuery(key)).toEqual(state);
  expect(decodeCustomerListQuery('legacy-scope')).toEqual(defaultCustomerListState);
  expect(sameCustomerListState(state, decodeCustomerListQuery(key))).toBe(true);
  expect(sameCustomerListState(state, defaultCustomerListState)).toBe(false);
});
