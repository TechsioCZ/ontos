/**
 * Nájempark (0021) CRM data for S00 "Externí obchodník smí číst jen svěřené kontakty a případy".
 *
 * Six prospective tenants (none has a lease yet). Vedení entrusts three of them to the external salesperson
 * (external@najempark.demo); the other three stay with Vedení or unassigned. external@ holds only
 * `demo.crm.read_assigned` (scripts/demo/permissions.mts), so the crm owner returns just the three entrusted
 * clients with their contacts, calls/meetings and planned contacts. scripts/demo/seed-crm-demo.mts creates them
 * through the CRM's own Actions as Vedení.
 */
import { DateTime, Effect } from 'effect';

import { definedOnly } from '../../verticals/crm/shared/commands/context.ts';
import type { CrmSeedPlan } from './crm-seed.mts';
import { siamparkRentalPersonas } from './permissions.mts';
import { DemoSeedError } from './seed-client.mts';

interface ContactSeed {
  readonly email?: string;
  readonly name: string;
  readonly note?: string;
  readonly phone?: string;
  readonly primary?: boolean;
  readonly role?: string;
}
interface VisitSeed {
  readonly daysAgo: number;
  readonly hour: number;
  readonly key: string;
  readonly kind: 'visit' | 'call' | 'video' | 'email';
  readonly nextStep?: string;
  readonly nextStepInDays?: number;
  readonly note?: string;
  readonly result: string;
}
interface ClientSeed {
  readonly address?: string;
  readonly contacts: readonly ContactSeed[];
  readonly email?: string;
  readonly key: string;
  readonly kind?: 'organization' | 'person';
  readonly name: string;
  readonly note: string;
  /** Who holds the client: the external salesperson (entrusted), Vedení, or nobody. */
  readonly owner?: 'externi' | 'vedeni';
  readonly phone?: string;
  readonly plan?: { readonly dueInDays: number; readonly key: string; readonly note: string };
  readonly regNo?: string;
  readonly segment?: string;
  readonly visits: readonly VisitSeed[];
  readonly website?: string;
}

const clients: readonly ClientSeed[] = [
  {
    address: 'Nábřežní 14, 602 00 Brno',
    contacts: [
      {
        email: 'jana.koubkova@kavarna-nabrezi.demo',
        name: 'Jana Koubková',
        phone: '+420 736 410 221',
        primary: true,
        role: 'Jednatelka',
      },
      {
        email: 'provoz@kavarna-nabrezi.demo',
        name: 'Ondřej Bláha',
        note: 'Řeší technické zázemí: odvětrání, přípojka vody, sklad.',
        phone: '+420 736 410 222',
        role: 'Provozní',
      },
    ],
    email: 'info@kavarna-nabrezi.demo',
    key: 'siampark-kavarna-nabrezi',
    name: 'Kavárna Na Nábřeží s.r.o.',
    note: 'Hledá obchodní prostor v přízemí s výlohou, 60–80 m², nástup od ledna 2027.',
    owner: 'externi',
    phone: '+420 515 410 220',
    plan: { dueInDays: 2, key: 'siampark-kavarna-nabrezi', note: 'Poslat půdorys R101 a podmínky nájmu.' },
    regNo: '91000211',
    segment: 'cafe',
    visits: [
      {
        daysAgo: 9,
        hour: 10,
        key: 'siampark-kavarna-nabrezi-telefon',
        kind: 'call',
        note: 'Zájem o přízemí v Riverside Office Park, preferuje výlohu do ulice.',
        result: 'Úvodní telefonát, upřesněna plocha',
      },
      {
        daysAgo: 4,
        hour: 14,
        key: 'siampark-kavarna-nabrezi-prohlidka',
        kind: 'visit',
        nextStep: 'Poslat půdorys R101 a podmínky nájmu.',
        nextStepInDays: 2,
        note: 'Prohlídka jednotky R101 s jednatelkou a provozním. Řešili odvětrání a sklad.',
        result: 'Prohlídka prostoru proběhla',
      },
    ],
  },
  {
    address: 'Husova 8, 602 00 Brno',
    contacts: [
      {
        email: 'm.horak@ak-horak.demo',
        name: 'JUDr. Michal Horák',
        phone: '+420 777 520 101',
        primary: true,
        role: 'Partner kanceláře',
      },
      {
        email: 'recepce@ak-horak.demo',
        name: 'Lenka Pospíšilová',
        phone: '+420 777 520 102',
        role: 'Office manažerka',
      },
    ],
    email: 'kancelar@ak-horak.demo',
    key: 'siampark-ak-horak',
    name: 'Advokátní kancelář Horák & partneři',
    note: 'Rozšiřuje tým, potřebuje kanceláře kolem 120 m² se zasedačkou a dvěma parkovacími místy.',
    owner: 'externi',
    phone: '+420 515 520 100',
    plan: { dueInDays: 5, key: 'siampark-ak-horak', note: 'Domluvit druhou prohlídku s partnery kanceláře.' },
    regNo: '91000212',
    visits: [
      {
        daysAgo: 6,
        hour: 9,
        key: 'siampark-ak-horak-email',
        kind: 'email',
        note: 'Zaslán přehled volných kanceláří ve 2. patře a orientační cena za m².',
        result: 'Odeslána nabídka volných kanceláří',
      },
    ],
  },
  {
    contacts: [],
    email: 'pavel.stastny@posta.demo',
    key: 'siampark-pavel-stastny',
    kind: 'person',
    name: 'Ing. Pavel Šťastný',
    note: 'Živnostník, hledá suchý sklad 30–40 m² s přístupem pro dodávku.',
    owner: 'externi',
    phone: '+420 605 330 418',
    visits: [
      {
        daysAgo: 2,
        hour: 16,
        key: 'siampark-pavel-stastny-telefon',
        kind: 'call',
        note: 'Volný sklad je jen v areálu Jih; nabídnuta prohlídka příští týden.',
        result: 'Telefonát, zájem o sklad v areálu Jih',
      },
    ],
  },
  {
    address: 'Lidická 22, 602 00 Brno',
    contacts: [
      {
        email: 'vedeni@fyzio-pohyb.demo',
        name: 'Mgr. Tereza Navrátilová',
        phone: '+420 739 610 330',
        primary: true,
        role: 'Majitelka',
      },
    ],
    email: 'recepce@fyzio-pohyb.demo',
    key: 'siampark-fyzio-pohyb',
    name: 'Fyzioterapie Pohyb s.r.o.',
    note: 'Vyjednává Vedení přímo: bezbariérový prostor 150 m², sleva za delší nájem.',
    owner: 'vedeni',
    phone: '+420 515 610 330',
    regNo: '91000213',
    visits: [
      {
        daysAgo: 3,
        hour: 11,
        key: 'siampark-fyzio-pohyb-schuzka',
        kind: 'visit',
        note: 'Jednání o slevě za pětiletý nájem; čeká se na schválení vedením.',
        result: 'Jednání o podmínkách nájmu',
      },
    ],
  },
  {
    address: 'Technická 3, 616 00 Brno',
    contacts: [
      {
        email: 'facility@dataservis-morava.demo',
        name: 'Radek Kolář',
        phone: '+420 731 720 440',
        primary: true,
        role: 'Facility manažer',
      },
    ],
    email: 'info@dataservis-morava.demo',
    key: 'siampark-dataservis',
    name: 'DataServis Morava a.s.',
    note: 'Strategický zájemce o celé patro; důvěrné podmínky, řeší jen Vedení.',
    owner: 'vedeni',
    phone: '+420 515 720 440',
    regNo: '91000214',
    visits: [],
  },
  {
    address: 'Kounicova 41, 602 00 Brno',
    contacts: [{ name: 'Alena Marková', phone: '+420 608 810 551', primary: true, role: 'Majitelka' }],
    key: 'siampark-kvetinarstvi-lilie',
    name: 'Květinářství Lilie',
    note: 'Poptávka z webu, zatím nikomu nesvěřena.',
    phone: '+420 608 810 550',
    segment: 'retail',
    visits: [],
  },
];

const [management] = siamparkRentalPersonas;
const externalEmail = 'external@najempark.demo';
const assignReasons = {
  externi: 'Svěřeno externímu obchodníkovi: zájemce přišel z jeho sítě, vede jednání o pronájmu.',
  vedeni: 'Jednání vede přímo Vedení.',
} as const;
const salespersonOf = (seed: ClientSeed) => (seed.owner === 'externi' ? 'externi' : 'vedeni');

/** The Nájempark CRM plan at `now`: dates are relative to the seed day. */
export const najemparkCrmPlan = Effect.fn('NajemparkCrm.plan')(function* najemparkCrmPlan(now: DateTime.Utc) {
  const external = siamparkRentalPersonas.find(({ email }) => email === externalEmail);
  if (external === undefined) {
    return yield* new DemoSeedError({ reason: `Nájempark persona ${externalEmail} is missing.` });
  }
  const today = DateTime.startOf(now, 'day');
  // Prague is UTC+1/UTC+2; one hour offset keeps every seeded time inside working hours.
  const at = (daysAgo: number, hour: number) =>
    DateTime.formatIso(DateTime.add(DateTime.subtract(today, { days: daysAgo }), { minutes: (hour - 1) * 60 }));
  const day = (inDays: number) => DateTime.formatIso(DateTime.add(today, { days: inDays })).slice(0, 10);
  const plan: CrmSeedPlan = {
    clients: clients.map(({ key, kind, owner, plan: _plan, visits: _visits, ...create }) => ({
      assignReason: owner === undefined ? undefined : assignReasons[owner],
      create: { ...create, kind: kind ?? 'organization' },
      key,
      owner,
    })),
    imports: [],
    label: 'Nájempark CRM',
    links: [],
    plan: clients.flatMap((seed) =>
      seed.plan === undefined
        ? []
        : [
            {
              client: seed.key,
              plan: { dueDate: day(seed.plan.dueInDays), note: seed.plan.note },
              salesperson: salespersonOf(seed),
            },
          ],
    ),
    salespeople: [
      {
        key: 'vedeni',
        register: {
          email: management.email,
          name: 'Vedení Nájempark',
          phone: '+420 515 900 100',
          principalId: management.principalId,
        },
      },
      {
        key: 'externi',
        register: {
          email: external.email,
          name: 'Martin Krejčí',
          phone: '+420 724 518 330',
          principalId: external.principalId,
        },
      },
    ],
    visits: clients.flatMap((seed) =>
      seed.visits.map(({ daysAgo, hour, key: _key, nextStepInDays, ...record }) => ({
        client: seed.key,
        record: {
          ...record,
          ...definedOnly({ nextStepDate: nextStepInDays === undefined ? undefined : day(nextStepInDays) }),
          occurredAt: at(daysAgo, hour),
        },
        salesperson: salespersonOf(seed),
      })),
    ),
  };
  return plan;
});
