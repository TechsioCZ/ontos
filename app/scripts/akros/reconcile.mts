import { isDeepStrictEqual } from 'node:util';
import type { AkrosManifest } from '../akros-catalog-import/manifest.mts';

// Both extracts use stable source keys, not database IDs. Routes are successful
// resolutions of the original request URL, not configured redirect rules.
interface Row {
  readonly id: string;
}
type Route = Row & {
  readonly accessPolicy: string;
  readonly kind: 'category' | 'product' | 'variant' | 'article' | 'page' | 'document';
  readonly target: string;
};
export interface MigrationSnapshot {
  readonly accounts: readonly (Row & { readonly activeApprovedB2B: boolean })[];
  readonly addresses: readonly (Row & {
    readonly account: string | null;
    readonly order: string | null;
    readonly role: 'billing' | 'shipping';
  })[];
  readonly companies: readonly Row[];
  readonly documents: readonly (Row & { readonly accessPolicy: string; readonly digest: string })[];
  readonly invoices: readonly (Row & { readonly order: string })[];
  readonly memberships: readonly (Row & {
    readonly account: string;
    readonly company: string;
    readonly priceList: string;
  })[];
  readonly orders: readonly (Row & { readonly account: string | null })[];
  readonly priceLists: readonly Row[];
  readonly routes: readonly Route[];
}

export const reconcileMigration = (
  source: MigrationSnapshot,
  destination: MigrationSnapshot,
  manifest: AkrosManifest,
) => {
  const failures: string[] = [];
  if (manifest.dryRun || manifest.unresolved.length > 0) {
    failures.push('incomplete catalog import');
  }
  const compare = (name: keyof MigrationSnapshot) => {
    const expected = source[name];
    const actual = destination[name];
    const index = (rows: readonly Row[], side: string) => {
      const byId = new Map(rows.map((row) => [row.id, row]));
      if (byId.size !== rows.length || rows.some((row) => !row.id.trim())) {
        failures.push(`${side} ${name}: duplicate or empty key`);
      }
      return byId;
    };
    const before = index(expected, 'source');
    const after = index(actual, 'destination');
    if (expected.length !== actual.length) {
      failures.push(`${name}: expected ${expected.length}, found ${actual.length}`);
    }
    for (const [id, row] of before) {
      if (!isDeepStrictEqual(row, after.get(id))) {
        failures.push(`${name}: missing or changed ${id}`);
      }
    }
    return new Set(before.keys());
  };
  const accounts = compare('accounts');
  const companies = compare('companies');
  const priceLists = compare('priceLists');
  const orders = compare('orders');
  const documents = compare('documents');
  compare('memberships');
  compare('invoices');
  compare('addresses');
  compare('routes');

  // Equality propagates these integrity checks to the destination.
  const checkMemberships = () => {
    const linked = new Set<string>();
    for (const row of source.memberships) {
      if (!accounts.has(row.account) || !companies.has(row.company) || !priceLists.has(row.priceList)) {
        failures.push(`broken membership ${row.id}`);
      }
      linked.add(row.account);
    }
    for (const row of source.accounts) {
      if (row.activeApprovedB2B && !linked.has(row.id)) {
        failures.push(`unlinked B2B account ${row.id}`);
      }
    }
  };
  checkMemberships();
  const checkOrders = () => {
    for (const row of source.orders) {
      if (row.account !== null && !accounts.has(row.account)) {
        failures.push(`broken order ${row.id}`);
      }
    }
    for (const row of source.invoices) {
      if (!orders.has(row.order)) {
        failures.push(`broken invoice ${row.id}`);
      }
    }
    for (const row of source.addresses) {
      if (
        (row.account === null && row.order === null) ||
        (row.account !== null && !accounts.has(row.account)) ||
        (row.order !== null && !orders.has(row.order))
      ) {
        failures.push(`broken address ${row.id}`);
      }
    }
  };
  checkOrders();
  const targets = {
    category: new Set<string>(manifest.categories.map((row) => row.sourceId)),
    document: documents,
    product: new Set<string>(manifest.groups.map((row) => row.groupId)),
    variant: new Set<string>(manifest.groups.flatMap((group) => group.members.map((row) => row.memberId))),
  };
  const linkedDocuments = new Set<string>();
  for (const row of source.routes) {
    if (
      !row.accessPolicy.trim() ||
      !row.target.trim() ||
      (row.kind !== 'article' && row.kind !== 'page' && !targets[row.kind].has(row.target))
    ) {
      failures.push(`invalid resolution ${row.id}`);
    }
    if (row.kind === 'document') {
      linkedDocuments.add(row.target);
    }
  }
  for (const row of source.documents) {
    if (!linkedDocuments.has(row.id) || !row.digest.trim() || !row.accessPolicy.trim()) {
      failures.push(`unverified document ${row.id}`);
    }
  }
  if (!accounts.size || !source.routes.length) {
    failures.push('missing migration evidence');
  }
  return failures;
};
