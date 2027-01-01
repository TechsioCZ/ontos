// Which companies' orders may leave for the ERP (`catalog_heads.erp_export_party_ids`). NULL: every company, no list is
// configured. A list, also an empty one, lets out only the orders whose `partyId` it names: the identity the storefront
// edge proved or staff chose. The IČO an order carries is typed by the buyer, so it never decides.
import { and, eq, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { Equal, Effect, Option, Schema } from 'effect';

import { PartyIdSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
import type { PartyId } from '@app/merchandise-storefront-contracts/merchandise-model';
import { catalogHeads, orders } from '../database/schema.ts';
import { query, whereScope } from './merchandise-store.ts';
import type { MerchandiseDb, StoreScope } from './merchandise-store.ts';

/** Predicate on the `orders` row of the consuming statement: a list is configured and does not name its company. */
export const erpExportBlocked = (scope: StoreScope): SQL<boolean> => sql<boolean>`exists (
  select 1 from ${catalogHeads} h
  where h.tenant_id = ${scope.tenantId}::uuid and h.legal_entity_id = ${scope.legalEntityId}::uuid
    and ${orders.partyId} <> all(h.erp_export_party_ids)
)`;

/** Whether this order is kept from the ERP; an order the company does not have is not. */
export const orderBlockedFromErp = (db: MerchandiseDb, scope: StoreScope, orderId: string) =>
  query(
    db
      .select({ id: orders.id })
      .from(orders)
      .where(and(whereScope(orders, scope), eq(orders.id, orderId), erpExportBlocked(scope)))
      .limit(1),
    'The ERP export allowlist could not be read',
  ).pipe(Effect.map((rows) => rows.length > 0));

const decodePartyIds = Schema.decodeUnknownEffect(Schema.Array(PartyIdSchema));

/** The configured list; none when every company's orders are exported. */
export const loadErpExportAllowlist = Effect.fn('ErpExportAllowlist.load')(function* loadErpExportAllowlist(
  db: MerchandiseDb,
  scope: StoreScope,
) {
  const rows = yield* query(
    db
      .select({ partyIds: catalogHeads.erpExportPartyIds })
      .from(catalogHeads)
      .where(whereScope(catalogHeads, scope))
      .limit(1),
    'The ERP export allowlist could not be read',
  );
  const partyIds = rows[0]?.partyIds ?? null;
  return partyIds === null
    ? Option.none<readonly PartyId[]>()
    : Option.some(yield* query(decodePartyIds(partyIds), 'The ERP export allowlist does not decode'));
});

/** Replaces the list on the company's (locked) head row; answers whether it changed. */
export const writeErpExportAllowlist = Effect.fn('ErpExportAllowlist.write')(function* writeErpExportAllowlist(
  db: MerchandiseDb,
  scope: StoreScope,
  approved: Option.Option<readonly PartyId[]>,
) {
  const next = approved.pipe(Option.map((partyIds) => [...new Set(partyIds)].toSorted()));
  if (Equal.equals(yield* loadErpExportAllowlist(db, scope), next)) {
    return false;
  }
  yield* query(
    db
      .update(catalogHeads)
      .set({ erpExportPartyIds: Option.getOrNull(next) })
      .where(whereScope(catalogHeads, scope)),
    'The ERP export allowlist could not be written',
  );
  return true;
});
