import { isDeepStrictEqual } from 'node:util';
import { Schema } from 'effect';
import { AkrosManifestSchema } from '../akros-catalog-import/manifest.mts';
import type { AkrosManifest } from '../akros-catalog-import/manifest.mts';

// Both extracts use stable source keys, not database IDs. Routes are successful
// resolutions of the original request URL, not configured redirect rules.
const entity = Schema.Struct({ id: Schema.String });
const owner = Schema.OptionFromNullOr(Schema.String);
const snapshotSchema = Schema.Struct({
  accounts: Schema.Array(Schema.Struct({ ...entity.fields, activeApprovedB2B: Schema.Boolean })),
  addresses: Schema.Array(
    Schema.Struct({ ...entity.fields, account: owner, order: owner, role: Schema.Literals(['billing', 'shipping']) }),
  ),
  companies: Schema.Array(entity),
  documents: Schema.Array(Schema.Struct({ ...entity.fields, accessPolicy: Schema.String, digest: Schema.String })),
  invoices: Schema.Array(Schema.Struct({ ...entity.fields, order: Schema.String })),
  memberships: Schema.Array(
    Schema.Struct({ ...entity.fields, account: Schema.String, company: Schema.String, priceList: Schema.String }),
  ),
  orders: Schema.Array(Schema.Struct({ ...entity.fields, account: owner })),
  priceLists: Schema.Array(entity),
  routes: Schema.Array(
    Schema.Struct({
      ...entity.fields,
      accessPolicy: Schema.String,
      kind: Schema.Literals(['category', 'product', 'variant', 'article', 'page', 'document']),
      target: Schema.String,
    }),
  ),
});
export type MigrationSnapshot = typeof snapshotSchema.Encoded;
const isSnapshot = Schema.is(Schema.toEncoded(snapshotSchema));
const isManifest = Schema.is(AkrosManifestSchema);

const isRequestUrl = (value: string) =>
  !/[\\\s]/u.test(value) && (value.startsWith('/') || (/^https?:\/\//iu.test(value) && URL.canParse(value)));

const targetCounts = (keys: readonly string[]) => {
  const counts = new Map<string, number>();
  for (const key of keys) {
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
};

export const reconcileMigration = (
  source: MigrationSnapshot,
  destination: MigrationSnapshot,
  manifest: AkrosManifest,
) => {
  const failures: string[] = [];
  if (!isSnapshot(source)) {
    failures.push('invalid source snapshot');
  }
  if (!isSnapshot(destination)) {
    failures.push('invalid destination snapshot');
  }
  if (!isManifest(manifest)) {
    failures.push('invalid catalog manifest');
  }
  if (failures.length > 0) {
    return failures;
  }
  if (manifest.dryRun || manifest.unresolved.length > 0) {
    failures.push('incomplete catalog import');
  }
  const compare = <K extends keyof MigrationSnapshot>(name: K) => {
    const expected = source[name];
    const actual = destination[name];
    const index = (rows: readonly MigrationSnapshot[K][number][], side: string) => {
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
    for (const id of after.keys()) {
      if (!before.has(id)) {
        failures.push(`${name}: unexpected ${id}`);
      }
    }
    return before;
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
    const linked = new Map<string, Map<string, Set<string>>>();
    for (const row of source.memberships) {
      if (!accounts.has(row.account) || !companies.has(row.company) || !priceLists.has(row.priceList)) {
        failures.push(`broken membership ${row.id}`);
      }
      const affiliations = linked.get(row.account) ?? new Map<string, Set<string>>();
      const lists = affiliations.get(row.company) ?? new Set<string>();
      if (lists.has(row.priceList)) {
        failures.push(`duplicate membership ${row.id}`);
      }
      lists.add(row.priceList);
      affiliations.set(row.company, lists);
      linked.set(row.account, affiliations);
    }
    for (const row of source.accounts) {
      if (row.activeApprovedB2B && !linked.has(row.id)) {
        failures.push(`unlinked B2B account ${row.id}`);
      }
    }
    return linked;
  };
  const companiesByAccount = checkMemberships();
  // Buyers in the same company can use one another's delivery addresses (DOM-14).
  const shareCompany = (first: string, second: string) => {
    const left = companiesByAccount.get(first);
    const right = companiesByAccount.get(second);
    return left !== undefined && right !== undefined && left.keys().some((company) => right.has(company));
  };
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
      const buyer = row.order === null ? null : (orders.get(row.order)?.account ?? null);
      if (
        (row.account === null && row.order === null) ||
        (row.account !== null && !accounts.has(row.account)) ||
        (row.order !== null && !orders.has(row.order)) ||
        (row.account !== null && buyer !== null && row.account !== buyer && !shareCompany(row.account, buyer))
      ) {
        failures.push(`broken address ${row.id}`);
      }
    }
  };
  checkOrders();
  const targets = {
    category: targetCounts(manifest.categories.map((row) => row.sourceId)),
    product: targetCounts(manifest.groups.map((row) => row.groupId)),
    variant: targetCounts(manifest.groups.flatMap((group) => group.members.map((row) => row.memberId))),
  };
  const resolves = (route: MigrationSnapshot['routes'][number]) => {
    if (!isRequestUrl(route.id) || !route.accessPolicy.trim() || !route.target.trim()) {
      return false;
    }
    if (route.kind === 'document') {
      return documents.get(route.target)?.accessPolicy === route.accessPolicy;
    }
    return route.kind === 'article' || route.kind === 'page' || targets[route.kind].get(route.target) === 1;
  };
  const linkedDocuments = new Set<string>();
  for (const row of source.routes) {
    if (!resolves(row)) {
      failures.push(`invalid resolution ${row.id}`);
    } else if (row.kind === 'document') {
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
