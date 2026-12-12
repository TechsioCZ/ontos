import { ShellRecordPageSchema, shellRecordPageIssue } from '@app/core-runtime';
import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { withRecordDestinations } from '../../api/modules/shell-record-pages.ts';
import type { ShellRecordCatalog } from '../../api/modules/shell-record-pages.ts';

const recordPage = Schema.decodeUnknownSync(ShellRecordPageSchema);
const moduleId = 'owner.records';

const catalog: ShellRecordCatalog = {
  contracts: [
    {
      manifest: {
        module: { id: moduleId },
        publicSurface: {
          resourceTypes: [
            {
              key: 'owner.records.order',
              recordPage: recordPage({
                pageKey: 'owner.records.page.order',
                parameter: { in: 'path', name: 'orderId' },
              }),
            },
            {
              key: 'owner.records.invoice',
              recordPage: recordPage({ pageKey: 'owner.records.page.finance', parameter: { in: 'query', name: 'id' } }),
            },
            {
              key: 'owner.records.asset',
              recordPage: recordPage({
                pageKey: 'owner.records.page.finance',
                parameter: { in: 'query', name: 'asset', recordId: 'company-prefixed' },
              }),
            },
            { key: 'owner.records.project', recordPage: recordPage({ none: 'No page; the record view shows it.' }) },
            { key: 'owner.records.binding', recordPage: recordPage({ none: 'No page for a binding exists yet.' }) },
          ],
          shellContributions: {
            pages: [
              { contributionKey: 'owner.records.page.order', routePath: '/prodej/objednavky/:orderId' },
              { contributionKey: 'owner.records.page.finance', routePath: '/finance' },
            ],
            resourceDetails: [{ resourceType: 'owner.records.project' }],
          },
        },
      },
    },
  ],
};

const opens = (resourceType: string, resourceId: string) =>
  withRecordDestinations(catalog, [{ ref: { moduleId, resourceId, resourceType } }])[0]?.opens;

it('a hit opens the page its resource type declares, its ID in the declared parameter', () => {
  expect(opens('owner.records.order', 'a b/1')).toEqual({ kind: 'page', path: '/prodej/objednavky/a%20b%2F1' });
  expect(opens('owner.records.invoice', 'i-1')).toEqual({ kind: 'page', path: '/finance', search: { id: 'i-1' } });
});

it('a company-prefixed ID opens its page without the company', () => {
  expect(opens('owner.records.asset', 'company-1.asset-1')).toEqual({
    kind: 'page',
    path: '/finance',
    search: { asset: 'asset-1' },
  });
  expect(opens('owner.records.asset', 'asset-1')).toBeUndefined();
});

it('a type without a page opens the Shell record view only when its owner contributes the detail read', () => {
  expect(opens('owner.records.project', 'p-1')).toEqual({ kind: 'record-view' });
  expect(opens('owner.records.binding', 'b-1')).toBeUndefined();
  expect(opens('owner.records.unknown', 'u-1')).toBeUndefined();
});

it('a record page must be one page of the module whose route takes exactly its record parameter', () => {
  const pages = [
    { contributionKey: 'owner.records.page.order', routePath: '/prodej/objednavky/:orderId' },
    { contributionKey: 'owner.records.page.finance', routePath: '/finance' },
  ];
  const page = (pageKey: string, place: 'path' | 'query', name: string) =>
    shellRecordPageIssue(recordPage({ pageKey, parameter: { in: place, name } }), pages);
  expect(page('owner.records.page.order', 'path', 'orderId')).toBeUndefined();
  expect(page('owner.records.page.finance', 'query', 'id')).toBeUndefined();
  expect(page('owner.records.page.order', 'path', 'id')).toContain('does not take exactly its record parameter');
  expect(page('owner.records.page.order', 'query', 'orderId')).toContain('does not take exactly its record parameter');
  expect(page('owner.records.page.finance', 'path', 'id')).toContain('does not take exactly its record parameter');
  expect(page('owner.records.page.missing', 'query', 'id')).toContain('is not a page contribution of the module');
});
