import { readFileSync } from 'node:fs';
import csImports from '../../locales/cs/crm-imports.json';
import enImports from '../../locales/en/crm-imports.json';
import { describe, expect, it } from 'effect-rstest';
import { DateTime, Effect, Exit, Schema } from 'effect';
import { CrmCommandSchema, dispatchCrmCommand } from '../../shared/commands/index.ts';
import type { CrmCommandInput } from '../../shared/commands/index.ts';
import type { ClientSchema } from '../../shared/domain/clients.ts';
import { CrmViewerSchema } from '../../shared/domain/access.ts';
import type { CrmViewer } from '../../shared/domain/access.ts';
import { needsReview, openReviewEvents, orderDateText } from '../../shared/domain/imports.ts';
import type { CrmState } from '../../shared/domain/state.ts';
import { CrmStateSchema, initialCrmState, projectCrmState } from '../../shared/domain/state.ts';
import { parseCsvTime, parseOrdersCsv } from '../../shared/imports/csv.ts';
import { czechCsvProblemCopy, czechCsvProblemMessage } from '../../shared/imports/csv-problem.ts';
import { demoCustomerLinks } from '../../shared/imports/demo-seed.ts';
import { initialOrdersSample, ordersCsvSamples } from '../../shared/imports/samples.ts';
import { buildSalesReport } from '../../shared/domain/reports.ts';

const at = '2026-10-20T08:00:00.000Z';
const client = (
  id: string,
  owner?: string,
  extra: Partial<typeof ClientSchema.Encoded> = {},
): typeof ClientSchema.Encoded => {
  const value = {
    createdAt: at,
    createdBy: 'p-admin',
    id,
    kind: 'organization' as const,
    name: id,
    status: 'active' as const,
    updatedAt: at,
  };
  if (owner === undefined) {
    return { ...value, ...extra };
  }
  return { ...value, ownerSalespersonId: owner, ...extra };
};
const keysA = ['pekarna-mala', 'zlata-husa', 'potraviny-cerna', 'hotel-podhradi', 'zs-blansko', 'kavarna-na-rohu'];
const keysB = ['bistro-kral', 'zamecka-restaurace', 'minimarket-hodonin', 'lazensky-hotel', 'catering-vsetin'];
const base = Schema.decodeUnknownSync(CrmStateSchema)({
  ...Schema.encodeSync(CrmStateSchema)(initialCrmState),
  clients: {
    assignmentHistory: [],
    contacts: [],
    items: [
      ...keysA.map((key) => {
        if (key === 'zlata-husa') {
          return client(key, 'a', { email: 'objednavky@restaurace-u-zlate-husy.demo', regNo: '90000102' });
        }
        if (key === 'pekarna-mala') {
          return client(key, 'a', { regNo: '90000101' });
        }
        return client(key, 'a');
      }),
      ...keysB.map((key) => client(key, 'b')),
      client('sladka-tecka', undefined, { email: 'cukrarna@sladka-tecka.demo', regNo: '90000112' }),
    ],
  },
  salespeople: [
    { active: true, id: 'a', name: 'A', principalId: 'p-a' },
    { active: true, id: 'b', name: 'B', principalId: 'p-b' },
  ],
});
const lead = Schema.decodeUnknownSync(CrmViewerSchema)({
  assign: true,
  principalId: 'p-lead',
  readAll: true,
  readAssigned: false,
  writeAll: true,
  writeAssigned: false,
});
const repA = Schema.decodeUnknownSync(CrmViewerSchema)({
  assign: false,
  principalId: 'p-a',
  readAll: false,
  readAssigned: true,
  salespersonId: 'a',
  writeAll: false,
  writeAssigned: true,
});

let invocation = 0;
const run = (state: CrmState, command: CrmCommandInput, viewer: CrmViewer = lead) => {
  invocation += 1;
  const invocationId = `i${invocation}`;
  return Schema.decodeUnknownEffect(CrmCommandSchema)(command).pipe(
    Effect.flatMap((decoded) =>
      dispatchCrmCommand(state, decoded, { invocationId, now: DateTime.makeUnsafe(at), viewer }),
    ),
    Effect.exit,
  );
};
const runOk = (state: CrmState, command: CrmCommandInput, viewer: CrmViewer = lead) =>
  Effect.gen(function* effectGenerator1() {
    const exit = yield* run(state, command, viewer);
    if (Exit.isFailure(exit)) {
      throw new Error(`command failed: ${String(exit.cause)}`);
    }
    return exit.value.state;
  });
/** The demo imports as scripts/demo/seed-crm-demo.mts commits them: the approved links, then the initial sample. */
const seededEffect = Effect.gen(function* seedDemoImports() {
  let state = base;
  for (const link of demoCustomerLinks) {
    state = yield* runOk(state, {
      _tag: 'LinkExternalCustomer',
      clientId: link.clientKey,
      externalCustomerId: link.externalCustomerId,
      source: link.source,
    });
  }
  const { csv, fileName } = initialOrdersSample();
  return yield* runOk(state, { _tag: 'ImportOrdersCsv', csv, fileName });
});
const sample = (key: string) => {
  const found = ordersCsvSamples.find((entry) => entry.key === key);
  if (found === undefined) {
    throw new Error(key);
  }
  return { _tag: 'ImportOrdersCsv' as const, csv: found.csv, fileName: found.fileName };
};
const order = (state: CrmState, externalId: string, source = 'E-shop') => {
  const found = state.imports.orders.find((entry) => entry.externalId === externalId && entry.source === source);
  if (found === undefined) {
    throw new Error(`order ${externalId}`);
  }
  return found;
};

describe('CRM order CSV parser', () => {
  it('preserves local ISO fractional seconds through Prague time conversion in winter and summer', () => {
    for (const { local, utc } of [
      { local: '2026-01-15T14:10:20.1', utc: '2026-01-15T13:10:20.100Z' },
      { local: '2026-07-15T14:10:20.12', utc: '2026-07-15T12:10:20.120Z' },
      { local: '2026-07-15T14:10:20.123', utc: '2026-07-15T12:10:20.123Z' },
    ]) {
      expect(parseCsvTime(local, true)).toBe(utc);
      const parsed = parseOrdersCsv(`source;order_id;status;order_date;event_time\nE-shop;1;nova;${local};${local}`);
      const [first] = parsed.rows;
      expect(first).toMatchObject({ kind: 'ok' });
      if (first?.kind === 'ok') {
        expect(orderDateText(first.value.orderedAt)).toBe(utc);
        expect(orderDateText(first.value.eventAt)).toBe(utc);
      }
    }
    expect(parseCsvTime('15. 7. 2026 14:10:20', true)).toBe('2026-07-15T12:10:20.000Z');
    expect(parseCsvTime('2026-07-15', false)).toBe('2026-07-15');
    expect(parseCsvTime('2026-07-15T14:10:20.123+02:00', true)).toBe('2026-07-15T12:10:20.123Z');
  });
  it('refuses sub-millisecond timestamp precision instead of silently losing accepted digits', () => {
    const parsed = parseOrdersCsv('source;order_id;status;event_time\nE-shop;1;nova;2026-07-15T14:10:20.1234\n');
    expect(parsed.rows[0]).toMatchObject({ kind: 'error', row: 2 });
  });
  it('rejects every overlong destination text field with a bounded column error', () => {
    const columns = [
      'zdroj',
      'id_objednavky',
      'stav',
      'cislo_objednavky',
      'id_zakaznika',
      'nazev_zakaznika',
      'ico_zakaznika',
      'email_zakaznika',
      'id_udalosti',
    ];
    for (const column of columns) {
      const header = [...new Set(['zdroj', 'id_objednavky', 'stav', column])];
      const cells = header.map((key) => (key === column ? 'x'.repeat(4001) : 'valid'));
      const parsed = parseOrdersCsv(`${header.join(';')}\n${cells.join(';')}\n`);
      const [rejected] = parsed.rows;
      expect(rejected).toMatchObject({
        kind: 'error',
        problem: { _tag: 'InvalidText', column, maxLength: 200, row: 2 },
        row: 2,
      });
      if (rejected?.kind === 'error') {
        expect(rejected.externalId).not.toBe('x'.repeat(4001));
        expect(czechCsvProblemMessage(rejected.problem)).not.toContain('xxx');
      }
    }
  });
  it('rejects overlong line names and SKUs without echoing their contents', () => {
    for (const line of [`SKU:${'x'.repeat(4001)}:1`, `${'x'.repeat(4001)}:Name:1`]) {
      const parsed = parseOrdersCsv(`source;order_id;status;lines\nE-shop;1;nova;${line}\n`);
      expect(parsed.rows[0]).toEqual({
        externalId: '1',
        kind: 'error',
        problem: { _tag: 'InvalidLine', item: 1, maxLength: 200, row: 2 },
        row: 2,
      });
    }
  });
  it.effect('persists valid boundary-length rows beside rejected rows without corrupting CRM state', () =>
    Effect.gen(function* boundedRowValidation() {
      const name = 'x'.repeat(200);
      const state = yield* runOk(base, {
        _tag: 'ImportOrdersCsv',
        csv: `source;order_id;status;customer_name;lines\nE-shop;valid;nova;${name};SKU:${name}:1\nE-shop;bad;nova;${name}x;\n`,
        fileName: 'text-boundaries.csv',
      });
      const persisted = yield* Schema.encodeEffect(CrmStateSchema)(state).pipe(
        Effect.flatMap(Schema.decodeEffect(CrmStateSchema)),
      );
      expect(persisted.imports.batches[0]).toMatchObject({ accepted: 1, rejected: 1 });
      expect(persisted.imports.orders).toHaveLength(1);
      expect(order(persisted, 'valid').customerName).toBe(name);
      expect(order(persisted, 'valid').lines?.[0]?.name).toBe(name);
      return yield* Effect.void;
    }),
  );
  it('refuses an unterminated quote instead of absorbing later orders', () => {
    const parsed = parseOrdersCsv('zdroj;id_objednavky;stav\nE-shop;1;"nova\nE-shop;2;paid\n');
    expect(parsed).toEqual({
      fileError: { _tag: 'UnterminatedQuote', position: 3, row: 2 },
      rows: [],
      unknownColumns: [],
    });
    expect(parseOrdersCsv('zdroj;id_objednavky;stav\nE-shop;1;"nova"').rows[0]).toMatchObject({
      kind: 'ok',
      value: { rawStatus: 'nova' },
    });
  });
  it('keeps valid quoted multiline cells and doubled quotes', () => {
    const parsed = parseOrdersCsv('zdroj;id_objednavky;stav\nE-shop;1;"První\n""druhý"""\nE-shop;2;nova\n');
    expect(parsed.fileError).toBeUndefined();
    expect(parsed.rows).toMatchObject([
      { kind: 'ok', value: { rawStatus: 'První\n"druhý"', row: 2 } },
      { kind: 'ok', value: { externalId: '2', row: 4 } },
    ]);
  });
  it('rejects surplus cells per row without discarding the next valid order', () => {
    const parsed = parseOrdersCsv('zdroj;id_objednavky;stav\nE-shop;1;nova;unexpected\nE-shop;2;nova\n');
    expect(parsed.rows[0]).toMatchObject({
      kind: 'error',
      problem: { _tag: 'SurplusCells', position: 3, row: 2 },
      row: 2,
    });
    expect(parsed.rows[1]).toMatchObject({ kind: 'ok', value: { externalId: '2' } });
  });
  it('refuses duplicate canonical columns, including aliases and accented headers', () => {
    for (const extra of ['stav', 'status', 'Stáv']) {
      const parsed = parseOrdersCsv(`zdroj;id_objednavky;stav;${extra}\nE-shop;1;nova;paid\n`);
      expect(parsed).toEqual({ fileError: { _tag: 'DuplicateHeader', column: 'stav' }, rows: [], unknownColumns: [] });
    }
    const parsed = parseOrdersCsv('source;order_id;status\nE-shop;1;nova\n');
    expect(parsed.fileError).toBeUndefined();
    expect(parsed.rows[0]).toMatchObject({ kind: 'ok' });
  });
  it('reports row problems as codes with their parameters, echoing only bounded values', () => {
    const parsed = parseOrdersCsv(
      [
        'zdroj;id_objednavky;stav;castka;mena;datum_objednavky',
        ';1;nova;;;',
        'E-shop;2;nova;12,5x;CZK;',
        'E-shop;3;nova;10;CZKK;',
        'E-shop;4;nova;10;;',
        'E-shop;5;nova;;;31. 2. 2026',
      ].join('\n'),
    );
    expect(parsed.rows.map((row) => (row.kind === 'error' ? row.problem : undefined))).toEqual([
      { _tag: 'MissingValue', column: 'zdroj', row: 2 },
      { _tag: 'InvalidAmount', row: 3, value: '12,5x' },
      { _tag: 'InvalidCurrency', row: 4, value: 'CZKK' },
      { _tag: 'AmountWithoutCurrency', row: 5 },
      { _tag: 'InvalidTime', column: 'datum_objednavky', row: 6 },
    ]);
    expect(parseOrdersCsv('')).toEqual({ fileError: { _tag: 'EmptyFile' }, rows: [], unknownColumns: [] });
    expect(parseOrdersCsv(`zdroj;${'x'.repeat(201)};stav\n`)).toEqual({
      fileError: { _tag: 'InvalidHeaderCell', maxLength: 200, position: 2 },
      rows: [],
      unknownColumns: [],
    });
  });
  it('stores the Czech sentence beside the code, worded exactly like the Czech screen copy', () => {
    expect(czechCsvProblemCopy).toEqual(csImports.imports.csv);
    expect(new Set(Object.keys(enImports.imports.csv.problem))).toEqual(
      new Set(Object.keys(czechCsvProblemCopy.problem)),
    );
    expect(new Set(Object.keys(enImports.imports.csv.column))).toEqual(
      new Set(Object.keys(czechCsvProblemCopy.column)),
    );
    expect(czechCsvProblemMessage({ _tag: 'InvalidText', column: 'nazev_zakaznika', maxLength: 200, row: 4 })).toBe(
      'Řádek 4, sloupec „Název zákazníka“: text musí mít 1 až 200 znaků.',
    );
    expect(czechCsvProblemMessage({ _tag: 'MissingColumns', columns: ['zdroj', 'stav'] })).toBe(
      'Řádek 1: v hlavičce chybí povinné sloupce Zdroj, Stav.',
    );
  });
  it('samples in TS are identical to demo-data files', () => {
    for (const entry of ordersCsvSamples) {
      const file = readFileSync(new URL(`../../demo-data/${entry.fileName}`, import.meta.url), 'utf-8');
      expect(entry.csv).toBe(file);
    }
  });
  it('normalizes decimals, dates and lines; reports readable row errors', () => {
    const parsed = parseOrdersCsv(sample('errors').csv);
    const errors = parsed.rows.filter((row) => row.kind === 'error');
    expect(errors.map((row) => row.row)).toEqual([2, 3, 4, 5, 6]);
    const [first] = parseOrdersCsv(sample('initial').csv).rows;
    expect(
      first?.kind === 'ok'
        ? {
            ...first.value,
            eventAt: orderDateText(first.value.eventAt),
            orderedAt: orderDateText(first.value.orderedAt),
          }
        : undefined,
    ).toMatchObject({
      amount: '11850.00',
      eventAt: '2026-05-09T08:20:00.000Z',
      orderedAt: '2026-05-06',
    });
    expect(first?.kind === 'ok' ? first.value.lines?.length : 0).toBe(3);
  });
  it('requires currency for supplied line amounts even when the order total is absent', () => {
    const parsed = parseOrdersCsv('zdroj;id_objednavky;stav;polozky\nE-shop;1;nova;SKU:Mouka:2:450.00\n');
    expect(parsed.rows[0]).toMatchObject({ kind: 'error', problem: { _tag: 'LineAmountWithoutCurrency', row: 2 } });
  });
  it('rejects a file without required columns', () => {
    expect(parseOrdersCsv('a;b\n1;2')).toEqual({
      fileError: { _tag: 'MissingColumns', columns: ['zdroj', 'id_objednavky', 'stav'] },
      rows: [],
      unknownColumns: ['a', 'b'],
    });
  });
});

describe('CRM order import (C03)', () => {
  it.effect(
    'enriches replayed events, checks late numbers and links customers without duplicating status history',
    () =>
      Effect.gen(function* replayedEnrichment() {
        const linked = yield* runOk(base, {
          _tag: 'LinkExternalCustomer',
          clientId: 'pekarna-mala',
          externalCustomerId: 'known-replay-customer',
          source: 'Accounting',
        });
        const header = 'source;order_id;number;customer_id;status;event_time;amount;currency\n';
        const first = yield* runOk(linked, {
          _tag: 'ImportOrdersCsv',
          csv: `${header}E-shop;original-replay;REPLAY;;nova;2026-10-19T09:00:00Z;;\nAccounting;enriched-replay;;;nova;2026-10-19T09:00:00Z;;\n`,
          fileName: 'replay-first.csv',
        });
        const command = {
          _tag: 'ImportOrdersCsv',
          csv: `${header}Accounting;enriched-replay;REPLAY;known-replay-customer;nova;2026-10-19T09:00:00Z;25.00;CZK\n`,
          fileName: 'replay-enriched.csv',
        } satisfies CrmCommandInput;
        const next = yield* runOk(first, command);
        expect(order(next, 'enriched-replay', 'Accounting')).toMatchObject({
          amount: '25.00',
          clientId: 'pekarna-mala',
          currency: 'CZK',
          duplicateOf: order(next, 'original-replay').id,
          number: 'REPLAY',
          pairing: 'paired',
        });
        expect(order(next, 'enriched-replay', 'Accounting').statusHistory).toHaveLength(1);
        expect(next.imports.batches[0]).toMatchObject({ duplicates: 0, review: 1 });
        const replay = yield* runOk(next, command);
        expect(replay.imports.pairingHistory).toEqual(next.imports.pairingHistory);
        expect(replay.imports.batches[0]).toMatchObject({ accepted: 0, duplicates: 1 });
        return yield* Effect.void;
      }),
  );
  it.effect('deduplicates monetary conflicts even when they reuse an already-confirmed status event', () =>
    Effect.gen(function* replayedMonetaryConflict() {
      const header = 'source;order_id;status;event_time;amount;currency\n';
      const first = yield* runOk(base, {
        _tag: 'ImportOrdersCsv',
        csv: `${header}E-shop;currency-replay;nova;2026-10-19T09:00:00Z;;CZK\n`,
        fileName: 'currency-first.csv',
      });
      const command = {
        _tag: 'ImportOrdersCsv',
        csv: `${header}E-shop;currency-replay;nova;2026-10-19T09:00:00Z;25.00;EUR\n`,
        fileName: 'currency-conflict.csv',
      } satisfies CrmCommandInput;
      const next = yield* runOk(first, command);
      expect(order(next, 'currency-replay').amount).toBeUndefined();
      expect(needsReview(order(next, 'currency-replay'))).toBe(true);
      const replay = yield* runOk(next, command);
      expect(order(replay, 'currency-replay').statusHistory).toHaveLength(2);
      expect(replay.imports.batches[0]?.duplicates).toBe(1);
      return yield* Effect.void;
    }),
  );
  it.effect('uses an approved link when customer identity arrives later, without overwriting manual pairing', () =>
    Effect.gen(function* lateCustomerLink() {
      const linked = yield* runOk(base, {
        _tag: 'LinkExternalCustomer',
        clientId: 'pekarna-mala',
        externalCustomerId: 'approved-customer',
        source: 'E-shop',
      });
      const header = 'source;order_id;customer_id;status;event_time;customer_name\n';
      const imported = yield* runOk(linked, {
        _tag: 'ImportOrdersCsv',
        csv: `${header}E-shop;late-customer;;nova;2026-10-19T09:00:00Z;pekarna-mala\nE-shop;manual-customer;;nova;2026-10-19T09:00:00Z;\n`,
        fileName: 'customers-first.csv',
      });
      const manual = yield* runOk(imported, {
        _tag: 'PairOrder',
        clientId: 'zlata-husa',
        orderId: order(imported, 'manual-customer').id,
        reason: 'Ručně ověřený zákazník',
      });
      const next = yield* runOk(manual, {
        _tag: 'ImportOrdersCsv',
        csv: `${header}E-shop;late-customer;approved-customer;paid;2026-10-19T10:00:00Z;\nE-shop;manual-customer;approved-customer;paid;2026-10-19T10:00:00Z;\n`,
        fileName: 'customers-next.csv',
      });
      const paired = order(next, 'late-customer');
      expect(paired).toMatchObject({ clientId: 'pekarna-mala', pairing: 'paired' });
      expect(paired.candidates).toBeUndefined();
      expect(next.imports.pairingHistory.filter((change) => change.orderId === paired.id)).toMatchObject([
        { at: DateTime.makeUnsafe(at), by: 'p-lead', toClientId: 'pekarna-mala', via: 'customer_link' },
      ]);
      expect(order(next, 'manual-customer')).toMatchObject({ clientId: 'zlata-husa', pairing: 'paired' });
      expect(
        next.imports.pairingHistory.filter((change) => change.orderId === order(next, 'manual-customer').id),
      ).toHaveLength(1);
      return yield* Effect.void;
    }),
  );
  it.effect('resolves late links to the current Counterparty holder and preserves a manual unpairing', () =>
    Effect.gen(function* lateLinkOwnership() {
      const holder = 'zlata-husa';
      const linked = Schema.decodeUnknownSync(CrmStateSchema)({
        ...Schema.encodeSync(CrmStateSchema)(base),
        clients: {
          ...Schema.encodeSync(CrmStateSchema)(base).clients,
          items: Schema.encodeSync(CrmStateSchema)(base).clients.items.map((entry) =>
            entry.id === holder
              ? { ...entry, partyRef: { counterpartyId: 'current-counterparty', partyId: 'current-party' } }
              : entry,
          ),
        },
        imports: {
          ...Schema.encodeSync(CrmStateSchema)(base).imports,
          customerLinks: [
            {
              clientId: 'pekarna-mala',
              counterpartyId: 'current-counterparty',
              createdAt: at,
              createdBy: 'p-lead',
              externalCustomerId: 'moved-customer',
              source: 'E-shop',
            },
          ],
        },
      });
      const header = 'source;order_id;customer_id;status;event_time\n';
      const first = yield* runOk(linked, {
        _tag: 'ImportOrdersCsv',
        csv: `${header}E-shop;current-holder;;nova;2026-10-19T09:00:00Z\nE-shop;unpaired-manually;;nova;2026-10-19T09:00:00Z\n`,
        fileName: 'holder-first.csv',
      });
      const paired = yield* runOk(first, {
        _tag: 'PairOrder',
        clientId: holder,
        orderId: order(first, 'unpaired-manually').id,
        reason: 'Ověřené ruční přiřazení',
      });
      const manual = yield* runOk(paired, {
        _tag: 'UnpairOrder',
        orderId: order(paired, 'unpaired-manually').id,
        reason: 'Ověřené ruční odebrání',
      });
      const next = yield* runOk(manual, {
        _tag: 'ImportOrdersCsv',
        csv: `${header}E-shop;current-holder;moved-customer;paid;2026-10-19T10:00:00Z\nE-shop;unpaired-manually;moved-customer;paid;2026-10-19T10:00:00Z\n`,
        fileName: 'holder-next.csv',
      });
      expect(order(next, 'current-holder').clientId).toBe(holder);
      expect(order(next, 'unpaired-manually').clientId).toBeUndefined();
      expect(order(next, 'unpaired-manually').pairing).toBe('unpaired');
      expect(
        next.imports.pairingHistory.filter((change) => change.orderId === order(next, 'current-holder').id),
      ).toMatchObject([{ toClientId: holder, via: 'customer_link' }]);
      return yield* Effect.void;
    }),
  );
  it.effect('rechecks cross-source duplicates when an existing order first receives its number', () =>
    Effect.gen(function* enrichedNumberCorrelation() {
      const header = 'source;order_id;number;status;event_time\n';
      const first = yield* runOk(base, {
        _tag: 'ImportOrdersCsv',
        csv: `${header}E-shop;original;SHARED;nova;2026-10-19T09:00:00Z\nAccounting;late-number;;nova;2026-10-19T09:00:00Z\nAccounting;distinct;;nova;2026-10-19T09:00:00Z\n`,
        fileName: 'numbers-first.csv',
      });
      const next = yield* runOk(first, {
        _tag: 'ImportOrdersCsv',
        csv: `${header}Accounting;late-number;SHARED;paid;2026-10-19T10:00:00Z\nAccounting;distinct;UNIQUE;paid;2026-10-19T10:00:00Z\n`,
        fileName: 'numbers-next.csv',
      });
      const duplicate = order(next, 'late-number', 'Accounting');
      expect(duplicate).toMatchObject({ duplicateOf: order(next, 'original').id, number: 'SHARED' });
      expect(needsReview(duplicate)).toBe(true);
      expect(order(next, 'distinct', 'Accounting').duplicateOf).toBeUndefined();
      expect(next.imports.batches[0]).toMatchObject({ review: 1, updated: 1 });
      const paired = Schema.decodeUnknownSync(CrmStateSchema)({
        ...Schema.encodeSync(CrmStateSchema)(next),
        imports: {
          ...Schema.encodeSync(CrmStateSchema)(next).imports,
          orders: Schema.encodeSync(CrmStateSchema)(next).imports.orders.map((entry) => ({
            ...entry,
            clientId: 'pekarna-mala',
            pairing: 'paired',
          })),
        },
      });
      expect(buildSalesReport(paired).count).toBe(2);
      expect(buildSalesReport(paired).excluded).toEqual([{ count: 1, reason: 'duplicate' }]);
      return yield* Effect.void;
    }),
  );
  it.effect('fills missing monetary snapshots only when their currencies agree, including priced lines', () =>
    Effect.gen(function* monetarySnapshots() {
      const header = 'source;order_id;status;event_time;amount;currency;lines\n';
      for (const { amount, currency, review } of [
        { amount: '25.00', currency: 'CZK', review: false },
        { amount: '25.00', currency: 'EUR', review: true },
        { amount: '', currency: 'CZK', review: false },
        { amount: '', currency: 'EUR', review: true },
      ]) {
        const first = yield* runOk(base, {
          _tag: 'ImportOrdersCsv',
          csv: `${header}E-shop;money;nova;2026-10-19T09:00:00Z;;CZK;\n`,
          fileName: 'money-first.csv',
        });
        const next = yield* runOk(first, {
          _tag: 'ImportOrdersCsv',
          csv: `${header}E-shop;money;paid;2026-10-19T10:00:00Z;${amount};${currency};SKU:Name:1:25.00\n`,
          fileName: 'money-next.csv',
        });
        const imported = order(next, 'money');
        expect(imported.currency).toBe('CZK');
        expect(imported.amount).toBe(review || amount === '' ? undefined : '25.00');
        expect(imported.lines?.[0]?.amount).toBe(review ? undefined : '25.00');
        expect(imported.rawStatus).toBe(review ? 'nova' : 'paid');
        expect(needsReview(imported)).toBe(review);
        expect(next.imports.batches[0]).toMatchObject({ review: review ? 1 : 0, updated: review ? 0 : 1 });
      }
      return yield* Effect.void;
    }),
  );
  it.effect('does not attach a new currency to old order or line amounts without a currency', () =>
    Effect.gen(function* incompleteMonetarySnapshots() {
      for (const monetary of [{ amount: '50.00' }, { lines: [{ amount: '50.00', name: 'Name', quantity: '1' }] }]) {
        const first = Schema.decodeUnknownSync(CrmStateSchema)({
          ...Schema.encodeSync(CrmStateSchema)(base),
          imports: {
            ...Schema.encodeSync(CrmStateSchema)(base).imports,
            orders: [
              {
                externalId: 'incomplete',
                id: 'incomplete-order',
                lastEventAt: '2026-10-19T09:00:00Z',
                pairing: 'unpaired',
                rawStatus: 'nova',
                receivedAt: at,
                source: 'E-shop',
                statusHistory: [],
                ...monetary,
              },
            ],
          },
        });
        const next = yield* runOk(first, {
          _tag: 'ImportOrdersCsv',
          csv: 'source;order_id;status;event_time;amount;currency;lines\nE-shop;incomplete;paid;2026-10-19T10:00:00Z;10.00;EUR;SKU:New:1:10.00\n',
          fileName: 'incomplete-money.csv',
        });
        expect(order(next, 'incomplete')).toMatchObject(monetary);
        expect(order(next, 'incomplete').currency).toBeUndefined();
        expect(order(next, 'incomplete').rawStatus).toBe('nova');
        expect(needsReview(order(next, 'incomplete'))).toBe(true);
      }
      return yield* Effect.void;
    }),
  );
  it.effect('takes amount and currency together when no monetary snapshot exists', () =>
    Effect.gen(function* freshMonetarySnapshot() {
      const header = 'source;order_id;status;event_time;amount;currency;lines\n';
      const first = yield* runOk(base, {
        _tag: 'ImportOrdersCsv',
        csv: `${header}E-shop;fresh-money;nova;2026-10-19T09:00:00Z;;;\n`,
        fileName: 'no-money.csv',
      });
      const next = yield* runOk(first, {
        _tag: 'ImportOrdersCsv',
        csv: `${header}E-shop;fresh-money;paid;2026-10-19T10:00:00Z;25.00;EUR;SKU:Name:1:25.00\n`,
        fileName: 'fresh-money.csv',
      });
      expect(order(next, 'fresh-money')).toMatchObject({
        amount: '25.00',
        currency: 'EUR',
        lines: [{ amount: '25.00' }],
      });
      expect(needsReview(order(next, 'fresh-money'))).toBe(false);
      return yield* Effect.void;
    }),
  );
  it.effect('persists a multi-source import whose combined source names exceed the batch limit', () =>
    Effect.gen(function* boundedBatchSource() {
      const sources = ['a'.repeat(120), 'b'.repeat(120)];
      const state = yield* runOk(base, {
        _tag: 'ImportOrdersCsv',
        csv: `zdroj;id_objednavky;stav\n${sources[0]};1;nova\n${sources[1]};2;nova\n`,
        fileName: 'vice-zdroju.csv',
      });
      const encoded = yield* Schema.encodeEffect(CrmStateSchema)(state);
      const persisted = yield* Schema.decodeEffect(CrmStateSchema)(encoded);
      expect(persisted.imports.batches[0]).toMatchObject({
        accepted: 2,
        created: 2,
        rejected: 0,
        source: `${sources[0]}, …`,
        status: 'completed',
      });
      expect(persisted.imports.orders.map((entry) => entry.source)).toEqual(sources);
      expect(persisted.imports.orders.map((entry) => entry.statusHistory[0]?.source)).toEqual(sources);
    }),
  );
  it.effect('keeps complete source summaries through the exact persisted length limit', () =>
    Effect.gen(function* batchSourceBoundary() {
      for (const sources of [['a'.repeat(200)], ['a'.repeat(100), 'b'.repeat(98)]]) {
        const rows = sources.map((source, index) => `${source};${index};nova`).join('\n');
        const state = yield* runOk(base, {
          _tag: 'ImportOrdersCsv',
          csv: `zdroj;id_objednavky;stav\n${rows}\n`,
          fileName: 'zdroje-na-limitu.csv',
        });
        const encoded = yield* Schema.encodeEffect(CrmStateSchema)(state);
        expect(encoded.imports.batches[0]?.source).toBe(sources.join(', '));
      }
    }),
  );
  it.effect('bounds an over-limit summary without shortening Unicode source identities', () =>
    Effect.gen(function* unicodeBatchSource() {
      const firstSource = '🛒'.repeat(50);
      for (const { sources, summary } of [
        { sources: [firstSource, 'Ž'.repeat(99)], summary: `${firstSource}, …` },
        { sources: ['🛒'.repeat(100), 'Ž'], summary: '…' },
      ]) {
        const state = yield* runOk(base, {
          _tag: 'ImportOrdersCsv',
          csv: `zdroj;id_objednavky;stav\n${sources[0]};1;nova\n${sources[1]};2;nova\n`,
          fileName: 'zdroje-unicode.csv',
        });
        const encoded = yield* Schema.encodeEffect(CrmStateSchema)(state);
        expect(encoded.imports.batches[0]?.source).toBe(summary);
        expect(encoded.imports.orders.map((entry) => entry.source)).toEqual(sources);
      }
    }),
  );
  it.effect('C03-01 seeded import keeps source, number and raw state; pairs only approved links (C04-01)', () =>
    Effect.gen(function* effectGenerator2() {
      const seeded = yield* seededEffect;
      expect(seeded.imports.orders).toHaveLength(28);
      expect(seeded.imports.batches[0]).toMatchObject({
        created: 28,
        rejected: 0,
        rowCount: 29,
        status: 'completed',
        updated: 1,
      });
      expect(order(seeded, '100201')).toMatchObject({
        clientId: 'pekarna-mala',
        number: 'OBJ-2026-0201',
        pairing: 'paired',
        rawStatus: 'dorucena',
        source: 'E-shop',
      });
      expect(order(seeded, '100281').statusHistory).toHaveLength(2);
    }),
  );
  it.effect('C03-04 unknown customer stays unpaired; IČO/e-mail match is only a candidate', () =>
    Effect.gen(function* effectGenerator3() {
      const seeded = yield* seededEffect;
      expect(order(seeded, '100274')).toMatchObject({ pairing: 'unpaired' });
      expect(order(seeded, '100274').clientId).toBeUndefined();
      const sweet = order(seeded, '100277');
      expect(sweet.pairing).toBe('review');
      expect(sweet.clientId).toBeUndefined();
      expect(sweet.candidates?.[0]?.clientId).toBe('sladka-tecka');
    }),
  );
  it.effect('C03-05 the same order from a second source is flagged, not counted twice', () =>
    Effect.gen(function* effectGenerator4() {
      const seeded = yield* seededEffect;
      const twin = order(seeded, 'UO-26-0129', 'Účetní systém');
      expect(twin.duplicateOf).toBe(order(seeded, '100266').id);
      expect(needsReview(twin)).toBe(true);
    }),
  );
  it.effect('C03-02 status update adds history to the same order; older event is flagged, not applied', () =>
    Effect.gen(function* effectGenerator5() {
      const seeded = yield* seededEffect;
      const next = yield* runOk(seeded, sample('statusUpdates'));
      expect(next.imports.orders).toHaveLength(29);
      const first = order(next, '100266');
      expect(first.rawStatus).toBe('dorucena');
      expect(first.statusHistory.map((event) => event.rawStatus)).toEqual(['odeslana', 'dorucena']);
      const late = order(next, '100285');
      expect(late.rawStatus).toBe('zaplacena');
      expect(openReviewEvents(late)).toHaveLength(1);
      expect(next.imports.batches[0]).toMatchObject({ created: 1, duplicates: 1, review: 1, updated: 6 });
    }),
  );
  it.effect('C03-03 importing the same file again changes no counts and no history', () =>
    Effect.gen(function* effectGenerator6() {
      const seeded = yield* seededEffect;
      const once = yield* runOk(seeded, sample('statusUpdates'));
      const twice = yield* runOk(once, sample('statusUpdates'));
      expect(twice.imports.orders).toHaveLength(once.imports.orders.length);
      expect(twice.imports.orders.map((entry) => entry.statusHistory.length)).toEqual(
        once.imports.orders.map((entry) => entry.statusHistory.length),
      );
      expect(twice.imports.batches[0]).toMatchObject({ accepted: 0, duplicates: 9, rejected: 0 });
      const again = yield* runOk(seeded, sample('initial'));
      expect(again.imports.orders).toHaveLength(28);
    }),
  );
  it.effect('preserves the current state when the previous event has no timestamp', () =>
    Effect.gen(function* effectGenerator7() {
      const first = yield* runOk(base, {
        _tag: 'ImportOrdersCsv',
        csv: 'zdroj;id_objednavky;stav\nE-shop;1;dorucena\n',
        fileName: 'bez-casu.csv',
      });
      const next = yield* runOk(first, {
        _tag: 'ImportOrdersCsv',
        csv: 'zdroj;id_objednavky;stav;cas_udalosti\nE-shop;1;nova;2026-10-19T10:00:00+02:00\n',
        fileName: 'stav.csv',
      });
      expect(order(next, '1').rawStatus).toBe('dorucena');
      expect(openReviewEvents(order(next, '1'))).toHaveLength(1);
      expect(next.imports.batches[0]?.results?.[0]?.message).toContain('Předchozí stav nemá čas');
    }),
  );
  it.effect('keeps conflicting payloads of the same event ID for review and deduplicates their replay', () =>
    Effect.gen(function* effectGenerator8() {
      const header = 'zdroj;id_objednavky;stav;cas_udalosti;id_udalosti\n';
      const first = yield* runOk(base, {
        _tag: 'ImportOrdersCsv',
        csv: `${header}E-shop;1;dorucena;2026-10-19T10:00:00+02:00;event-1\n`,
        fileName: 'prvni.csv',
      });
      const command = {
        _tag: 'ImportOrdersCsv' as const,
        csv: `${header}E-shop;1;stornovana;2026-10-20T10:00:00+02:00;event-1\n`,
        fileName: 'konflikt.csv',
      };
      const next = yield* runOk(first, command);
      expect(order(next, '1').rawStatus).toBe('dorucena');
      expect(openReviewEvents(order(next, '1'))).toHaveLength(1);
      expect(next.imports.batches[0]?.results?.[0]?.message).toContain('Stejné ID události');
      const replay = yield* runOk(next, command);
      expect(order(replay, '1').statusHistory).toHaveLength(2);
      expect(replay.imports.batches[0]?.duplicates).toBe(1);
    }),
  );
  it.effect('bad rows produce readable errors and do not block good rows', () =>
    Effect.gen(function* effectGenerator9() {
      const seeded = yield* seededEffect;
      const next = yield* runOk(seeded, sample('errors'));
      const [batch] = next.imports.batches;
      expect(batch).toMatchObject({ rejected: 5, status: 'completed_with_errors' });
      expect(batch?.errors.map((error) => error.row)).toEqual([2, 3, 4, 5, 6]);
      expect(batch?.errors.map((error) => error.problem)).toEqual([
        { _tag: 'MissingValue', column: 'id_objednavky', row: 2 },
        { _tag: 'InvalidAmount', row: 3, value: '12,3,4' },
        { _tag: 'AmountWithoutCurrency', row: 4 },
        { _tag: 'InvalidTime', column: 'datum_objednavky', row: 5 },
        { _tag: 'InvalidCurrency', row: 6, value: 'Kč' },
      ]);
      expect(batch?.errors[0]?.message).toBe('Řádek 2, sloupec „ID objednávky“: chybí hodnota.');
      expect(batch?.results?.find((result) => result.row === 3)).toMatchObject({
        message: 'Řádek 3, sloupec „Částka“: „12,3,4“ není platné desetinné číslo.',
        outcome: 'error',
        problem: { _tag: 'InvalidAmount', row: 3, value: '12,3,4' },
      });
      expect(order(next, '100301').pairing).toBe('paired');
      const emailOnly = order(next, '100295');
      expect(emailOnly.clientId).toBeUndefined();
      expect(emailOnly.candidates?.[0]?.reason).toContain('e-mail');
      expect(order(next, 'UO-26-0140', 'Účetní systém').duplicateOf).toBe(order(next, '100285').id);
      expect(openReviewEvents(order(next, '100257'))).toHaveLength(1);
    }),
  );
  it.effect('a salesperson cannot import and sees only own paired orders without candidates', () =>
    Effect.gen(function* effectGenerator10() {
      const seeded = yield* seededEffect;
      expect(Exit.isFailure(yield* run(seeded, sample('statusUpdates'), repA))).toBe(true);
      const view = projectCrmState(seeded, repA).imports;
      expect(view.batches).toHaveLength(0);
      expect(view.orders.every((entry) => entry.clientId !== undefined && keysA.includes(entry.clientId))).toBe(true);
      expect(view.orders.some((entry) => entry.externalId === '100274')).toBe(false);
    }),
  );
});

describe('CRM order pairing (C04)', () => {
  it.effect('C04-03 manual pairing stores reason, author and can approve the customer link', () =>
    Effect.gen(function* effectGenerator11() {
      const seeded = yield* seededEffect;
      const target = order(seeded, '100277');
      const next = yield* runOk(seeded, {
        _tag: 'PairOrder',
        approveCustomerLink: true,
        clientId: 'sladka-tecka',
        orderId: target.id,
        reason: 'Ověřeno telefonicky s majitelkou',
      });
      expect(order(next, '100277')).toMatchObject({ clientId: 'sladka-tecka', pairing: 'paired' });
      expect(next.imports.pairingHistory.at(-1)).toMatchObject({
        by: 'p-lead',
        orderId: target.id,
        reason: 'Ověřeno telefonicky s majitelkou',
        toClientId: 'sladka-tecka',
        via: 'manual',
      });
      expect(next.imports.customerLinks.some((link) => link.externalCustomerId === 'ESH-1100')).toBe(true);
    }),
  );
  it.effect('correction keeps the old and new binding; reps cannot pair', () =>
    Effect.gen(function* effectGenerator12() {
      const seeded = yield* seededEffect;
      const target = order(seeded, '100201');
      const moved = yield* runOk(seeded, {
        _tag: 'PairOrder',
        clientId: 'zlata-husa',
        orderId: target.id,
        reason: 'Oprava chybného přiřazení',
      });
      expect(moved.imports.pairingHistory.at(-1)).toMatchObject({
        fromClientId: 'pekarna-mala',
        toClientId: 'zlata-husa',
      });
      const unpaired = yield* runOk(moved, { _tag: 'UnpairOrder', orderId: target.id, reason: 'Nejasný odběratel' });
      expect(order(unpaired, '100201').pairing).toBe('unpaired');
      expect(
        Exit.isFailure(
          yield* run(seeded, { _tag: 'PairOrder', clientId: 'pekarna-mala', orderId: target.id, reason: 'xxx' }, repA),
        ),
      ).toBe(true);
    }),
  );
  it.effect('applying a reviewed event establishes the timestamp used by later imports', () =>
    Effect.gen(function* reviewedEventTimestamp() {
      const header = 'zdroj;id_objednavky;stav;cas_udalosti\n';
      const imported = yield* runOk(base, {
        _tag: 'ImportOrdersCsv',
        csv: `${header}E-shop;review-time;nova;\n`,
        fileName: 'bez-casu.csv',
      });
      const pending = yield* runOk(imported, {
        _tag: 'ImportOrdersCsv',
        csv: `${header}E-shop;review-time;prijata;2026-10-19T10:00:00Z\n`,
        fileName: 'ke-kontrole.csv',
      });
      const target = order(pending, 'review-time');
      expect(target.lastEventAt).toBeUndefined();
      const applied = yield* runOk(pending, {
        _tag: 'ResolveOrderStatusEvent',
        decision: 'apply',
        eventIndex: 1,
        orderId: target.id,
        reason: 'Potvrzen aktuální stav ze zdroje',
      });
      expect(orderDateText(order(applied, 'review-time').lastEventAt)).toBe('2026-10-19T10:00:00.000Z');
      const newer = yield* runOk(applied, {
        _tag: 'ImportOrdersCsv',
        csv: `${header}E-shop;review-time;zaplacena;2026-10-19T11:00:00Z\n`,
        fileName: 'novejsi.csv',
      });
      expect(order(newer, 'review-time').rawStatus).toBe('zaplacena');
      expect(openReviewEvents(order(newer, 'review-time'))).toHaveLength(0);
    }),
  );
  it.effect('applying an untimed event cannot retain another status timestamp', () =>
    Effect.gen(function* untimedReviewedEvent() {
      const header = 'zdroj;id_objednavky;stav;cas_udalosti\n';
      const imported = yield* runOk(base, {
        _tag: 'ImportOrdersCsv',
        csv: `${header}E-shop;untimed-review;nova;2026-10-19T10:00:00Z\n`,
        fileName: 's-casem.csv',
      });
      const pending = yield* runOk(imported, {
        _tag: 'ImportOrdersCsv',
        csv: `${header}E-shop;untimed-review;prijata;\n`,
        fileName: 'bez-casu.csv',
      });
      const applied = yield* runOk(pending, {
        _tag: 'ResolveOrderStatusEvent',
        decision: 'apply',
        eventIndex: 1,
        orderId: order(pending, 'untimed-review').id,
        reason: 'Potvrzen stav bez známého času',
      });
      expect(order(applied, 'untimed-review').lastEventAt).toBeUndefined();
      const later = yield* runOk(applied, {
        _tag: 'ImportOrdersCsv',
        csv: `${header}E-shop;untimed-review;zaplacena;2026-10-19T11:00:00Z\n`,
        fileName: 'dalsi.csv',
      });
      expect(order(later, 'untimed-review').rawStatus).toBe('prijata');
      expect(openReviewEvents(order(later, 'untimed-review'))).toHaveLength(1);
    }),
  );
  it.effect('review decisions resolve the flag with author and reason', () =>
    Effect.gen(function* effectGenerator13() {
      const seeded = yield* seededEffect;
      const next = yield* runOk(seeded, sample('statusUpdates'));
      const late = order(next, '100285');
      const index = openReviewEvents(late)[0]?.index ?? -1;
      const resolved = yield* runOk(next, {
        _tag: 'ResolveOrderStatusEvent',
        decision: 'dismiss',
        eventIndex: index,
        orderId: late.id,
        reason: 'Opožděná zpráva, platí zaplaceno',
      });
      expect(needsReview(order(resolved, '100285'))).toBe(false);
      expect(order(resolved, '100285').rawStatus).toBe(late.rawStatus);
      expect(order(resolved, '100285').lastEventAt).toEqual(late.lastEventAt);
      const twin = order(seeded, 'UO-26-0129', 'Účetní systém');
      const confirmed = yield* runOk(seeded, {
        _tag: 'ResolveOrderDuplicate',
        decision: 'confirmed_duplicate',
        orderId: twin.id,
        reason: 'Účetní systém převzal objednávku z e-shopu',
      });
      expect(order(confirmed, 'UO-26-0129', 'Účetní systém').duplicateOf).toBe(twin.duplicateOf);
      expect(needsReview(order(confirmed, 'UO-26-0129', 'Účetní systém'))).toBe(false);
    }),
  );
});
