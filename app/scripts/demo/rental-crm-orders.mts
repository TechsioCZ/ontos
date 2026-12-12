import { ApplyCommandPayloadSchema } from '../../verticals/crm/shared/actions/apply-command.ts';
import { Console, DateTime, Effect, Schema } from 'effect';

import { EntityIdSchema, ShortTextSchema } from '../../verticals/crm/shared/domain/common.ts';

import { DemoSeedError, ownerAction } from './seed-client.mts';
import type { SeedClient } from './seed-client.mts';

const source = 'Správa pronájmů';
/** Nájempark CRM clients (scripts/demo/seed-siampark-crm.mts), found by name; the key is the source's customer id. */
const clients = [
  { amount: '24000.00', key: 'siampark-kavarna-nabrezi', name: 'Kavárna Na Nábřeží s.r.o.' },
  { amount: '18500.00', key: 'siampark-ak-horak', name: 'Advokátní kancelář Horák & partneři' },
  { amount: '42000.00', key: 'siampark-fyzio-pohyb', name: 'Fyzioterapie Pohyb s.r.o.' },
] as const;
const Records = Schema.Struct({
  revision: Schema.Int,
  state: Schema.Struct({
    clients: Schema.Struct({
      items: Schema.Array(Schema.Struct({ id: Schema.toEncoded(EntityIdSchema), name: Schema.String })),
    }),
    imports: Schema.Struct({
      customerLinks: Schema.Array(
        Schema.Struct({
          clientId: Schema.toEncoded(EntityIdSchema),
          externalCustomerId: ShortTextSchema,
          source: Schema.String,
        }),
      ),
      orders: Schema.Array(
        Schema.Struct({
          amount: Schema.optionalKey(Schema.String),
          clientId: Schema.optionalKey(Schema.toEncoded(EntityIdSchema)),
          currency: Schema.optionalKey(Schema.String),
          externalId: ShortTextSchema,
          pairing: Schema.String,
          source: Schema.String,
        }),
      ),
    }),
  }),
});
const applyCrm = ownerAction('apply-command', Schema.toEncoded(ApplyCommandPayloadSchema));
const header =
  'zdroj;id_objednavky;cislo_objednavky;datum_objednavky;id_zakaznika;nazev_zakaznika;castka;mena;stav;cas_udalosti;id_udalosti';
const csvCell = (value: string) => `"${value.replaceAll('"', '""')}"`;

export const rentalCrmOrderPlan = (asOf: Date) =>
  Array.from({ length: 4 }, (_, index) => {
    const month = DateTime.subtract(DateTime.startOf(DateTime.makeUnsafe(asOf), 'month'), { months: 3 - index });
    const period = DateTime.formatIsoDateUtc(month).slice(0, 7);
    return clients.map(({ amount, key, name }, position) => ({
      amount,
      client: name,
      externalCustomerId: key,
      externalId: `NAJ-${period}-${position + 1}`,
      orderedOn: `${period}-${String(index === 3 ? Math.min(DateTime.toPartsUtc(DateTime.makeUnsafe(asOf)).day, 3 + position * 6) : 3 + position * 6).padStart(2, '0')}`,
    }));
  }).flat();

type CrmSnapshot = typeof Records.Type;
/** The id of the Nájempark client named `name`, when the CRM holds exactly one. */
const clientIdOf = (snapshot: CrmSnapshot, name: string) => {
  const named = snapshot.state.clients.items.filter((item) => item.name === name);
  return named.length === 1 ? named[0]?.id : undefined;
};
const missingClients = () =>
  new DemoSeedError({
    reason: 'Seed the Nájempark CRM clients (pnpm demo:seed:crm) before rental orders; no client is invented here.',
  });

/** Read-only prerequisite check, before the rental seed performs any business write. */
export const preflightRentalCrmOrders = (client: SeedClient, asOf: Date) =>
  Effect.gen(function* checkOrderPrerequisites() {
    const snapshot = yield* client.read('crm', Records);
    for (const spec of rentalCrmOrderPlan(asOf)) {
      const clientId = clientIdOf(snapshot, spec.client);
      if (clientId === undefined) {
        return yield* missingClients();
      }
      const links = snapshot.state.imports.customerLinks.filter(
        (link) => link.source === source && link.externalCustomerId === spec.externalCustomerId,
      );
      const orders = snapshot.state.imports.orders.filter(
        (order) => order.source === source && order.externalId === spec.externalId,
      );
      if (
        links.length > 1 ||
        (links[0] !== undefined && links[0].clientId !== clientId) ||
        orders.length > 1 ||
        (orders[0] !== undefined &&
          (orders[0].amount !== spec.amount ||
            orders[0].currency !== 'CZK' ||
            orders[0].pairing !== 'paired' ||
            orders[0].clientId !== clientId))
      ) {
        return yield* new DemoSeedError({
          reason: `Rental order ${spec.externalId} conflicts with existing data; no overwrite performed.`,
        });
      }
    }
    return snapshot;
  });

/** The demo source goes through the same CSV import and approved customer links as a staff import. */
export const seedRentalCrmOrders = (client: SeedClient, asOf: Date) =>
  Effect.gen(function* seedOrders() {
    let snapshot = yield* preflightRentalCrmOrders(client, asOf);
    const plan = rentalCrmOrderPlan(asOf);
    for (const { client: name, externalCustomerId } of new Map(plan.map((order) => [order.client, order])).values()) {
      const clientId = clientIdOf(snapshot, name);
      if (clientId === undefined) {
        return yield* missingClients();
      }
      const linked = snapshot.state.imports.customerLinks.some(
        (link) => link.source === source && link.externalCustomerId === externalCustomerId,
      );
      if (!linked) {
        yield* client.apply(
          'crm',
          applyCrm,
          { _tag: 'LinkExternalCustomer', clientId, externalCustomerId, source },
          snapshot.revision,
        );
        snapshot = yield* client.read('crm', Records);
      }
    }
    const rows: string[] = [];
    for (const spec of plan) {
      const clientId = clientIdOf(snapshot, spec.client);
      const existing = snapshot.state.imports.orders.filter(
        (order) => order.source === source && order.externalId === spec.externalId,
      );
      if (existing.length > 1) {
        return yield* new DemoSeedError({ reason: 'Duplicate rental order source identity.' });
      }
      if (existing[0] !== undefined) {
        if (
          existing[0].amount !== spec.amount ||
          existing[0].currency !== 'CZK' ||
          existing[0].pairing !== 'paired' ||
          existing[0].clientId !== clientId
        ) {
          return yield* new DemoSeedError({
            reason: `Rental order ${spec.externalId} diverged; no overwrite performed.`,
          });
        }
        continue;
      }
      rows.push(
        [
          source,
          spec.externalId,
          spec.externalId,
          spec.orderedOn,
          spec.externalCustomerId,
          spec.client,
          spec.amount,
          'CZK',
          'Potvrzená',
          `${spec.orderedOn}T08:00:00Z`,
          `${spec.externalId}-confirmed`,
        ]
          .map(csvCell)
          .join(';'),
      );
    }
    if (rows.length > 0) {
      yield* client.apply(
        'crm',
        applyCrm,
        {
          _tag: 'ImportOrdersCsv',
          csv: [header, ...rows].join('\n'),
          fileName: `objednavky-pronajmu-${DateTime.formatIsoDateUtc(DateTime.makeUnsafe(asOf)).slice(0, 7)}.csv`,
        },
        snapshot.revision,
      );
    }
    yield* Console.log(
      `Rental CRM orders ready: ${plan.length}; imported ${rows.length} missing orders, including the current month.`,
    );
    return rows.length;
  });
