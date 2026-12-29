import { expect, it } from 'effect-rstest';
import { Schema } from 'effect';
import { AkrosManifestSchema } from '../akros-catalog-import/manifest.mts';
import { reconcileMigration } from './reconcile.mts';
import type { MigrationSnapshot } from './reconcile.mts';

const uuid = '71000000-0000-4000-8000-000000000001';
const manifest = Schema.decodeUnknownSync(AkrosManifestSchema)({
  categories: [{ categoryId: uuid, labels: [], sourceId: 'c' }],
  dryRun: false,
  groups: [
    {
      categoryIds: [uuid],
      groupId: 'p',
      localized: [],
      members: [{ memberId: 'v', productId: uuid, variantId: uuid }],
    },
  ],
  legalEntityId: uuid,
  tenantId: uuid,
  unresolved: [],
  version: 1,
});
const snapshot: MigrationSnapshot = {
  accounts: [{ activeApprovedB2B: true, id: 'a' }],
  addresses: [
    { account: 'a', id: 'b', order: null, role: 'billing' },
    { account: null, id: 's', order: 'guest', role: 'shipping' },
  ],
  companies: [{ id: 'co' }],
  documents: [{ accessPolicy: 'members', digest: 'synthetic', id: 'd' }],
  invoices: [{ id: 'i', order: 'o' }],
  memberships: [{ account: 'a', company: 'co', id: 'm', priceList: '22' }],
  orders: [
    { account: 'a', id: 'o' },
    { account: null, id: 'guest' },
  ],
  priceLists: [{ id: '22' }],
  routes: [
    { accessPolicy: 'members', id: '/file', kind: 'document', target: 'd' },
    { accessPolicy: 'public', id: '/p?v=1', kind: 'variant', target: 'v' },
    { accessPolicy: 'members', id: '/news', kind: 'article', target: 'news' },
    { accessPolicy: 'public', id: '/help', kind: 'page', target: 'help' },
    { accessPolicy: 'public', id: '/p', kind: 'product', target: 'p' },
    { accessPolicy: 'public', id: '/c', kind: 'category', target: 'c' },
  ],
};

it('matches successful legacy URL resolutions and source-keyed records regardless of order', () => {
  expect(reconcileMigration(snapshot, { ...snapshot, orders: snapshot.orders.toReversed() }, manifest)).toEqual([]);
});
it('rejects count loss, duplicate keys and equal-count reassignment', () => {
  const failures = reconcileMigration(
    snapshot,
    { ...snapshot, companies: [{ id: 'co' }, { id: 'co' }], invoices: [{ id: 'i', order: 'guest' }], orders: [] },
    manifest,
  );
  expect(failures).toContain('orders: expected 2, found 0');
  expect(failures).toContain('invoices: missing or changed i');
  expect(failures).toContain('destination companies: duplicate or empty key');
});
it('rejects matching but dangling relations and unresolved catalog targets', () => {
  const broken = { ...snapshot, invoices: [{ id: 'i', order: 'absent' }], memberships: [] };
  const failures = reconcileMigration(broken, broken, { ...manifest, groups: [] });
  expect(failures).toContain('unlinked B2B account a');
  expect(failures).toContain('broken invoice i');
  expect(failures).toContain('invalid resolution /p?v=1');
});
it('detects changed files, missing links, wrong content and lost protection', () => {
  const failures = reconcileMigration(
    snapshot,
    {
      ...snapshot,
      documents: [{ accessPolicy: 'members', digest: 'different', id: 'd' }],
      routes: snapshot.routes
        .filter((row) => row.kind !== 'page')
        .map((row) => (row.kind === 'article' ? { ...row, accessPolicy: 'public' } : { ...row, target: 'wrong' })),
    },
    manifest,
  );
  expect(failures).toContain('documents: missing or changed d');
  for (const path of ['/news', '/help', '/file', '/p?v=1']) {
    expect(failures).toContain(`routes: missing or changed ${path}`);
  }
});
