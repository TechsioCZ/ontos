import { Console, Effect, Schema } from 'effect';

import {
  ApplyCommandPayloadSchema,
  ApplyCommandResultSchema,
} from '../../verticals/crm/shared/actions/apply-command.ts';
import type { CrmCommandInput } from '../../verticals/crm/shared/actions/apply-command.ts';
import { RecordsResponseSchema } from '../../verticals/crm/shared/apis/records.ts';
import { definedOnly } from '../../verticals/crm/shared/commands/context.ts';
import { DemoSeedError } from './seed-client.mts';
import type { SeedClient } from './seed-client.mts';

/*
 * A company's CRM demo data, written only through the CRM's own apply-command Action as a signed-in person of that
 * company, so every client, contact and visit is indexed for staff search in the same commit as the business write.
 * Each record is created only when the company does not hold it yet (a salesperson by principal, a client by name, a
 * visit by its client and result, a plan item by its client and note, a link by source and customer id, an import by
 * file name): a rerun writes nothing twice and never overwrites what people changed since.
 */

type CommandOf<Tag extends CrmCommandInput['_tag']> = Omit<Extract<CrmCommandInput, { readonly _tag: Tag }>, '_tag'>;

export interface CrmSeedClient {
  /** Archived after it is created (kept in history, hidden from the active list). */
  readonly archived?: boolean;
  readonly assignReason?: string | undefined;
  readonly create: Omit<CommandOf<'CreateClient'>, 'ownerSalespersonId' | 'partyRef'>;
  readonly key: string;
  /** The salesperson key that holds the client; undefined leaves it unassigned. */
  readonly owner?: string | undefined;
  /** The salesperson key that held the client before the reassignment to `owner`. */
  readonly previousOwner?: string | undefined;
}

export interface CrmSeedVisit {
  readonly client: string;
  /** Applied right after the visit is recorded; the visit keeps it in its corrections. */
  readonly correction?: Omit<CommandOf<'CorrectVisit'>, 'visitId'> | undefined;
  readonly record: Omit<CommandOf<'RecordVisit'>, 'addToPlan' | 'clientId' | 'salespersonId'>;
  /** The salesperson key the visit is recorded for; undefined records it as the signed-in person. */
  readonly salesperson?: string | undefined;
}

export interface CrmSeedPlanItem {
  readonly client: string;
  /** Completes the item right after it is planned. */
  readonly done?: Omit<CommandOf<'CompletePlanItem'>, 'planItemId' | 'visit'> | undefined;
  readonly plan: Omit<CommandOf<'PlanContact'>, 'clientId' | 'salespersonId' | 'sourceVisitId'>;
  readonly salesperson: string;
}

export interface CrmSeedPlan {
  readonly clients: readonly CrmSeedClient[];
  readonly imports: readonly CommandOf<'ImportOrdersCsv'>[];
  readonly label: string;
  readonly links: readonly {
    readonly client: string;
    readonly link: Omit<CommandOf<'LinkExternalCustomer'>, 'clientId'>;
  }[];
  readonly plan: readonly CrmSeedPlanItem[];
  readonly salespeople: readonly { readonly key: string; readonly register: CommandOf<'RegisterSalesperson'> }[];
  readonly visits: readonly CrmSeedVisit[];
}

const Records = Schema.toEncoded(RecordsResponseSchema);
const Payload = Schema.toEncoded(ApplyCommandPayloadSchema);
const Result = Schema.toEncoded(ApplyCommandResultSchema);
const AUDIENCE = 'crm';
const pair = (left: string, right: string) => `${left}\u0000${right}`;

/** One company's CRM session: its records as first read, and the Action that commits one command after another. */
const crmSession = Effect.fn('CrmSeed.session')(function* crmSession(client: CrmSeedOwnerClient, label: string) {
  const read = () => client.read(AUDIENCE, Records);
  const initial = yield* read();
  let { revision } = initial;
  let written = 0;
  const apply = Effect.fn('CrmSeed.apply')(function* apply(command: CrmCommandInput) {
    const result = yield* client.call(
      AUDIENCE,
      `/${AUDIENCE}/actions/apply-command`,
      Payload,
      { command, expectedRevision: revision },
      Result,
      true,
    );
    ({ revision } = result);
    written += 1;
    return result.entityIds[0] ?? '';
  });
  const idOf = (ids: ReadonlyMap<string, string>, key: string) => {
    const id = ids.get(key);
    return id === undefined
      ? Effect.fail(new DemoSeedError({ reason: `${label}: the seed names an unknown record ${key}.` }))
      : Effect.succeed(id);
  };
  return { apply, idOf, initial, read, written: () => written };
});
type CrmSession = Effect.Success<ReturnType<typeof crmSession>>;

const ensureSalespeople = Effect.fn('CrmSeed.salespeople')(function* ensureSalespeople(
  session: CrmSession,
  plan: CrmSeedPlan,
) {
  const ids = new Map<string, string>();
  for (const { key, register } of plan.salespeople) {
    const existing = session.initial.state.salespeople.find(({ principalId }) => principalId === register.principalId);
    ids.set(key, existing?.id ?? (yield* session.apply({ ...register, _tag: 'RegisterSalesperson' })));
  }
  return ids;
});

const ensureClients = Effect.fn('CrmSeed.clients')(function* ensureClients(
  session: CrmSession,
  plan: CrmSeedPlan,
  salespeople: ReadonlyMap<string, string>,
) {
  const ids = new Map<string, string>();
  const created = new Map<string, CrmSeedClient>();
  for (const seed of plan.clients) {
    const existing = session.initial.state.clients.items.find(({ name }) => name === seed.create.name);
    if (existing !== undefined) {
      ids.set(seed.key, existing.id);
      continue;
    }
    // The client is created with its first owner; a reason for the owner goes into the assignment below.
    const firstOwner = seed.previousOwner ?? (seed.assignReason === undefined ? seed.owner : undefined);
    const id = yield* session.apply({
      ...seed.create,
      ...definedOnly({ ownerSalespersonId: firstOwner === undefined ? undefined : salespeople.get(firstOwner) }),
      _tag: 'CreateClient',
    });
    ids.set(seed.key, id);
    created.set(id, seed);
  }
  // A client created by a registered salesperson defaults to that person, so each one ends with its seeded owner.
  const items = (yield* session.read()).state.clients.items.filter(({ id }) => created.has(id));
  for (const item of items) {
    const seed = created.get(item.id);
    const owner = seed?.owner === undefined ? undefined : yield* session.idOf(salespeople, seed.owner);
    if (seed !== undefined && item.ownerSalespersonId !== owner) {
      yield* session.apply({
        ...definedOnly({ reason: seed.assignReason, toSalespersonId: owner }),
        _tag: 'AssignClient',
        clientId: item.id,
      });
    }
    if (seed?.archived === true) {
      yield* session.apply({ _tag: 'ArchiveClient', id: item.id });
    }
  }
  return { created: created.size, ids };
});

const ensureVisits = Effect.fn('CrmSeed.visits')(function* ensureVisits(
  session: CrmSession,
  plan: CrmSeedPlan,
  ids: { readonly clients: ReadonlyMap<string, string>; readonly salespeople: ReadonlyMap<string, string> },
) {
  const { visits } = session.initial.state;
  const visited = new Set(visits.items.map(({ clientId, result }) => pair(clientId, result)));
  for (const visit of plan.visits) {
    const clientId = yield* session.idOf(ids.clients, visit.client);
    if (visited.has(pair(clientId, visit.correction?.result ?? visit.record.result))) {
      continue;
    }
    const visitId = yield* session.apply({
      ...visit.record,
      ...definedOnly({
        salespersonId: visit.salesperson === undefined ? undefined : ids.salespeople.get(visit.salesperson),
      }),
      _tag: 'RecordVisit',
      clientId,
    });
    if (visit.correction !== undefined) {
      yield* session.apply({ ...visit.correction, _tag: 'CorrectVisit', visitId });
    }
  }
  const planned = new Set(visits.plan.map(({ clientId, note }) => pair(clientId, note ?? '')));
  for (const item of plan.plan) {
    const clientId = yield* session.idOf(ids.clients, item.client);
    if (planned.has(pair(clientId, item.plan.note ?? ''))) {
      continue;
    }
    const planItemId = yield* session.apply({
      ...item.plan,
      _tag: 'PlanContact',
      clientId,
      salespersonId: yield* session.idOf(ids.salespeople, item.salesperson),
    });
    if (item.done !== undefined) {
      yield* session.apply({ ...item.done, _tag: 'CompletePlanItem', planItemId });
    }
  }
});

const ensureImports = Effect.fn('CrmSeed.imports')(function* ensureImports(
  session: CrmSession,
  plan: CrmSeedPlan,
  clients: ReadonlyMap<string, string>,
) {
  const { imports } = session.initial.state;
  const linked = new Set(
    imports.customerLinks.map(({ externalCustomerId, source }) => pair(source, externalCustomerId)),
  );
  for (const { client, link } of plan.links) {
    if (!linked.has(pair(link.source, link.externalCustomerId))) {
      yield* session.apply({ ...link, _tag: 'LinkExternalCustomer', clientId: yield* session.idOf(clients, client) });
    }
  }
  for (const file of plan.imports) {
    if (!imports.batches.some(({ fileName }) => fileName === file.fileName)) {
      yield* session.apply({ ...file, _tag: 'ImportOrdersCsv' });
    }
  }
});

/** What the seed asks of an owner session: its records read and its Actions. */
export type CrmSeedOwnerClient = Pick<SeedClient, 'call' | 'read'>;

export const seedCrmPlan = Effect.fn('CrmSeed.plan')(function* seedCrmPlan(
  client: CrmSeedOwnerClient,
  plan: CrmSeedPlan,
) {
  const session = yield* crmSession(client, plan.label);
  const salespeople = yield* ensureSalespeople(session, plan);
  const clients = yield* ensureClients(session, plan, salespeople);
  yield* ensureVisits(session, plan, { clients: clients.ids, salespeople });
  yield* ensureImports(session, plan, clients.ids);
  return yield* Console.log(
    `${plan.label}: ${clients.created} of ${plan.clients.length} clients created, ${session.written()} CRM Actions.`,
  );
});
