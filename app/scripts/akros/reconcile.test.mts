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

it('accounts for both dropped and foreign keys, including URL queries, even at equal totals', () => {
  const failures = reconcileMigration(
    snapshot,
    {
      ...snapshot,
      orders: [
        { account: 'a', id: 'o' },
        { account: 'a', id: 'o' },
      ],
      routes: snapshot.routes.map((row) => (row.kind === 'variant' ? { ...row, id: '/p?v=2' } : row)),
    },
    manifest,
  );
  expect(failures).toContain('destination orders: duplicate or empty key');
  expect(failures).toContain('orders: missing or changed guest');
  expect(failures).toContain('routes: missing or changed /p?v=1');
  expect(failures).toContain('routes: unexpected /p?v=2');
});

it('rejects repeated membership links and dangling account, company, price list and order keys', () => {
  const member = { account: 'a', company: 'co', priceList: '22' };
  const broken = {
    ...snapshot,
    memberships: [
      ...snapshot.memberships,
      { ...member, id: 'repeat' },
      { ...member, account: 'absent', id: 'account' },
      { ...member, company: 'absent', id: 'company' },
      { ...member, id: 'list', priceList: 'absent' },
    ],
    orders: [...snapshot.orders, { account: 'absent', id: 'foreign' }],
  };
  const failures = reconcileMigration(broken, broken, manifest);
  expect(failures).toContain('duplicate membership repeat');
  for (const id of ['account', 'company', 'list']) {
    expect(failures).toContain(`broken membership ${id}`);
  }
  expect(failures).toContain('broken order foreign');
});

it('allows shared company addresses but not an address attached to an unrelated buyer’s order', () => {
  const shared: MigrationSnapshot = {
    ...snapshot,
    accounts: [...snapshot.accounts, { activeApprovedB2B: true, id: 'second' }],
    addresses: [{ account: 'second', id: 's', order: 'o', role: 'shipping' }],
    companies: [...snapshot.companies, { id: 'other' }],
    memberships: [...snapshot.memberships, { account: 'second', company: 'co', id: 'm2', priceList: '22' }],
  };
  expect(reconcileMigration(shared, shared, manifest)).toEqual([]);
  const foreign = {
    ...shared,
    memberships: [...snapshot.memberships, { account: 'second', company: 'other', id: 'm2', priceList: '22' }],
  };
  expect(reconcileMigration(foreign, foreign, manifest)).toContain('broken address s');
});

it('checks effective file access on every original URL, including aliases on another domain', () => {
  const alias = { accessPolicy: 'members', id: 'https://other.invalid/file', kind: 'document', target: 'd' } as const;
  const shared = { ...snapshot, routes: [...snapshot.routes, alias] };
  expect(reconcileMigration(shared, shared, manifest)).toEqual([]);
  const exposed = { ...snapshot, routes: [...snapshot.routes, { ...alias, accessPolicy: 'public' }] };
  expect(reconcileMigration(exposed, exposed, manifest)).toContain('invalid resolution https://other.invalid/file');
});

it('does not count non-request keys or ambiguous catalog targets as resolved links', () => {
  const broken = {
    ...snapshot,
    routes: snapshot.routes.map((row) => (row.kind === 'page' ? { ...row, id: 'not a URL' } : row)),
  };
  const failures = reconcileMigration(broken, broken, {
    ...manifest,
    categories: [...manifest.categories, ...manifest.categories],
    groups: [...manifest.groups, ...manifest.groups],
  });
  for (const path of ['not a URL', '/c', '/p', '/p?v=1']) {
    expect(failures).toContain(`invalid resolution ${path}`);
  }
});

it('does not certify two extracts that both omitted the account approval flag', () => {
  const account = { activeApprovedB2B: true, id: 'a' };
  Reflect.deleteProperty(account, 'activeApprovedB2B');
  const incomplete = { ...snapshot, accounts: [account] };
  expect(reconcileMigration(incomplete, incomplete, manifest)).toContain('invalid source snapshot');
});

it('rejects reassignment even when both extracts have equal totals and valid references', () => {
  const before = {
    ...snapshot,
    accounts: [...snapshot.accounts, { activeApprovedB2B: false, id: 'other' }],
    companies: [...snapshot.companies, { id: 'other-co' }],
    priceLists: [...snapshot.priceLists, { id: '25' }],
  };
  const after = {
    ...before,
    accounts: before.accounts.map((row) => ({ ...row, activeApprovedB2B: false })),
    invoices: [{ id: 'i', order: 'guest' }],
    memberships: [{ account: 'a', company: 'other-co', id: 'm', priceList: '25' }],
    orders: before.orders.map((row) => (row.id === 'o' ? { ...row, account: 'other' } : row)),
  };
  expect(reconcileMigration(after, after, manifest)).toEqual([]);
  const failures = reconcileMigration(before, after, manifest);
  expect(failures).toContain('accounts: missing or changed a');
  expect(failures).toContain('memberships: missing or changed m');
  expect(failures).toContain('orders: missing or changed o');
  expect(failures).toContain('invoices: missing or changed i');
});
