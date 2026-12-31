import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import type { CoreSearchStaffEntryWriteInput } from '@app/core-runtime/search/foundation/contracts';
import { NodeCrypto } from '@effect/platform-node';
import { Effect, Schema } from 'effect';
import { assert, expect, it } from 'effect-rstest';

import { ConfirmVariantCombinationPayloadSchema } from '../../shared/actions/confirm-variant-combination.ts';
import { DecideProductTypeUnnecessaryPayloadSchema } from '../../shared/actions/decide-product-type-unnecessary.ts';
import { GovernVariantAxesPayloadSchema } from '../../shared/actions/govern-variant-axes.ts';
import { SetProductLocalizedFactsPayloadSchema } from '../../shared/actions/localized-facts.ts';
import {
  confirmVariantCombinationServiceFactory,
  handleConfirmVariantCombination,
} from '../../src/actions/confirm-variant-combination.action.ts';
import {
  decideProductTypeUnnecessaryServiceFactory,
  handleDecideProductTypeUnnecessary,
} from '../../src/actions/decide-product-type-unnecessary.action.ts';
import {
  governVariantAxesActionServices,
  handleGovernVariantAxes,
} from '../../src/actions/govern-variant-axes.action.ts';
import {
  handleSetProductLocalizedFacts,
  setProductLocalizedFactsSnapshotServiceFactory,
} from '../../src/actions/set-product-localized-facts.action.ts';
import {
  handleSetProductUnitTargetDivisibility,
  setProductUnitTargetDivisibilityServiceFactory,
} from '../../src/actions/set-product-unit-target-divisibility.action.ts';
import { handleUpdateProduct, updateProductServiceFactory } from '../../src/actions/update-product.action.ts';
import { catalogProductCreateFingerprint } from '../../src/persistence/catalog-source-product-intent.ts';
import {
  completeSourceProductByStep,
  SourceProductReadinessSchema,
  sourceProductReadinessAccesses,
  sourceProductReadinessEvents,
  sourceProductReadinessPersistenceForScope,
} from '../../src/persistence/source-product-readiness-persistence.ts';
import type {
  SourceProductReadinessCommand,
  SourceProductReadinessItem,
  SourceProductReadinessSteps,
} from '../../src/persistence/source-product-readiness-persistence.ts';
import {
  LEDGER_INSTANT,
  ledgerPrincipalId,
  ledgerScope,
  ledgerTenantId as tenantId,
  recordStatements,
} from '../support/import-statement-ledger.ts';
import type { LedgerRow, LedgerStatement, LedgerTables } from '../support/import-statement-ledger.ts';
import { recordingStaffWriters } from '../support/recording-staff-writers.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

type Transaction = Parameters<Parameters<typeof recordStatements>[1]>[0];
const uuidOf = (kind: number, index: number) =>
  `${String(kind).padStart(8, '0')}-0000-4000-8000-${String(index).padStart(12, '0')}`;
const productIdOf = (index: number) => uuidOf(1, index);
const variantIdOf = (index: number) => uuidOf(2, index);
const invocationOf = (index: number) => uuidOf(3, index);
const unitId = uuidOf(4, 1);
const refOf = (kind: string, resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: `commerce.catalog.${kind}`,
  tenantId,
});
const commandParts = Schema.decodeUnknownSync(ConfirmVariantCombinationPayloadSchema);
const axesParts = Schema.decodeUnknownSync(GovernVariantAxesPayloadSchema);
const textParts = Schema.decodeUnknownSync(SetProductLocalizedFactsPayloadSchema);
const decisionParts = Schema.decodeUnknownSync(DecideProductTypeUnnecessaryPayloadSchema);
const reason = 'ERP product import';
const evidenceRefs = ['fixture:erp'];
const creationOf = (index: number) => ({
  name: `Card ${index}`,
  sourceCorrelation: {
    initialVariantRecordId: `variant:${index}`,
    issuerId: 'erp',
    mappingRevision: 'v1',
    recordId: `product:${index}`,
    recordNamespace: 'cards',
    routeScope: 'route',
  },
});
const unitRefOf = (resourceId: string): SourceProductReadinessCommand['unitRef'] => ({
  ...refOf('product-unit', resourceId),
  moduleId: 'commerce.catalog',
  resourceType: 'commerce.catalog.product-unit',
  tenantId: axesParts({ axes: [], expectedAxisRevision: 0, productRef: refOf('product', productIdOf(1)), reason })
    .productRef.tenantId,
});
const commandOf = (index: number): SourceProductReadinessCommand => {
  const productRef = refOf('product', productIdOf(index));
  const sourceProduct = creationOf(index);
  const confirm = commandParts({
    evidenceRefs,
    expectedAxisRevision: 1,
    expectedVariantRevision: 1,
    productRef,
    reason,
    sourceProduct,
    variantRef: refOf('variant', variantIdOf(index)),
  });
  const text = textParts({
    evidenceRefs,
    expectedRevision: 0,
    facts: { name: 'Vrut' },
    locale: 'cs-CZ',
    productRef,
    reason,
  });
  const { expectedProductRevision } = decisionParts({
    decisionState: 'CONFIRMED',
    evidenceRefs,
    expectedAxisRevision: 1,
    expectedDecisionRevision: 0,
    expectedProductRevision: 1,
    expectedValueRevisionTokens: [],
    expectedVariantRevisionTokens: [],
    productRef,
    reason,
    structuredAttributesRequired: false,
    variantAxesRequired: false,
  });
  assert(confirm.sourceProduct !== undefined && text.facts.name !== undefined);
  return {
    divisible: false,
    evidenceRefs: confirm.evidenceRefs,
    expectedProductRevision,
    expectedVariantRevision: 1,
    locale: text.locale,
    name: text.facts.name,
    productRef: confirm.productRef,
    reason: confirm.reason,
    sourceProduct: confirm.sourceProduct,
    unitRef: unitRefOf(unitId),
    variantRef: confirm.variantRef,
  };
};
const itemOf = (index: number, command = commandOf(index), itemKey = `item-${index}`): SourceProductReadinessItem => ({
  actionInvocationId: invocationOf(index),
  command,
  itemKey,
});

const createdRow = { created_at: LEDGER_INSTANT, created_by_action_invocation_id: uuidOf(9, 1), tenant_id: tenantId };
/** The rows a creation by this source leaves of each Product, and the Unit all of them are sold in. */
const draftsOf = Effect.fnUntraced(function* draftsOf(count: number) {
  const indexes = Array.from({ length: count }, (_, index) => index + 1);
  const sources = yield* Effect.forEach(
    indexes,
    Effect.fnUntraced(function* sourceRows(index) {
      const { initialVariantRecordId, issuerId, mappingRevision, recordId, recordNamespace, routeScope } =
        creationOf(index).sourceCorrelation;
      const shared: LedgerRow = {
        acting_principal_id: ledgerPrincipalId,
        action_invocation_id: uuidOf(9, 1),
        intent_fingerprint: yield* catalogProductCreateFingerprint(commandOf(index).sourceProduct),
        issuer_id: issuerId,
        mapping_revision: mappingRevision,
        product_id: productIdOf(index),
        record_namespace: recordNamespace,
        recorded_at: LEDGER_INSTANT,
        route_scope: routeScope,
        tenant_id: tenantId,
        variant_id: variantIdOf(index),
      };
      return [
        { ...shared, entity_kind: 'PRODUCT', record_id: recordId },
        { ...shared, entity_kind: 'VARIANT', record_id: initialVariantRecordId },
      ];
    }),
    { concurrency: 1 },
  );
  const tables = {
    catalog_source_correlations: sources.flat(),
    product_unit_rule_revisions: [
      {
        acting_principal_id: ledgerPrincipalId,
        action_invocation_id: uuidOf(9, 2),
        change_kind: 'CREATED',
        evidence_refs: ['fixture:erp'],
        lifecycle_state: 'ACTIVE',
        reason,
        recorded_at: LEDGER_INSTANT,
        revision: 1,
        rounding: 'UP',
        step: '1',
        tenant_id: tenantId,
        unit_id: unitId,
      },
    ],
    product_units: [
      {
        code: 'PCE',
        created_at: LEDGER_INSTANT,
        current_rule_revision: 1,
        label: 'Piece',
        lifecycle_state: 'ACTIVE',
        tenant_id: tenantId,
        unit_id: unitId,
      },
    ],
    product_variants: indexes.map((index) => ({
      ...createdRow,
      combination_axis_revision: null,
      combination_key: null,
      created_by_principal_id: ledgerPrincipalId,
      current_revision: 1,
      lifecycle_state: 'WORK_IN_PROGRESS',
      product_id: productIdOf(index),
      updated_at: LEDGER_INSTANT,
      variant_id: variantIdOf(index),
    })),
    products: indexes.map((index) => ({
      ...createdRow,
      created_by_principal_id: ledgerPrincipalId,
      current_revision: 1,
      description: null,
      lifecycle_state: 'DRAFT',
      name: `Card ${index}`,
      product_id: productIdOf(index),
      retired_effective_at: null,
      retired_reason: null,
      updated_at: LEDGER_INSTANT,
    })),
  };
  return tables satisfies LedgerTables;
});

/** Every inserted row by table, each value as JSON, without what a clock states: no two runs state one instant. */
const insertedRows = (statements: readonly LedgerStatement[]) => {
  const rows = new Map<string, Readonly<Record<string, string>>[]>();
  for (const { kind, params, sql, table } of statements) {
    // Each single command also keeps its own answer; the item keeps one for all of them.
    if (kind === 'insert' && table !== 'catalog_result_snapshots') {
      const columns = sql
        .slice(sql.indexOf('(') + 1, sql.indexOf(')'))
        .replaceAll('"', '')
        .split(', ');
      const [tuples = ''] = (sql.split(' values ')[1] ?? '').split(' returning ');
      for (const tuple of tuples.slice(1, -1).split('), (')) {
        const cells = tuple.split(', ');
        const row = columns.flatMap((column, index): (readonly [string, string])[] => {
          const cell = cells[index] ?? '';
          const value = cell.startsWith('$') ? JSON.stringify(params[Number(cell.slice(1)) - 1]) : cell;
          return column.endsWith('_at') ? [] : [[column, value]];
        });
        rows.set(table, [...(rows.get(table) ?? []), Object.fromEntries(row)]);
      }
    }
  }
  return Object.fromEntries(rows);
};
const writesOf = (statements: readonly LedgerStatement[]) => statements.filter(({ kind }) => kind !== 'select');

const readJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));
/** A payload as it is sent, without the one instant two runs do not share. */
const comparable = (payload: Schema.Json) =>
  readJson(JSON.stringify(payload).replaceAll(/"updatedAt":"[^"]*"/gu, '"updatedAt":""'));
/** What a handler publishes, records and reads, kept in order. */
const publications = () => {
  const events: { readonly eventType: string; readonly payload: Schema.Json }[] = [];
  const accesses: string[] = [];
  const sent: string[] = [];
  const contextOf = <Services>(services: Services, actionInvocationId: string) => ({
    actionInvocationId,
    addDomainEvent: (event: { readonly eventType: string; readonly payloadJson: Schema.Json }) =>
      Effect.sync(() => {
        events.push({ eventType: event.eventType, payload: comparable(event.payloadJson) });
        return Object.create(null);
      }),
    addOutboxMessage: () =>
      Effect.sync(() => {
        sent.push(events.at(-1)?.eventType ?? '');
        return Object.create(null);
      }),
    compositionRevision: 'a'.repeat(64),
    recordAuditEvidence: () => Effect.void,
    recordDataAccess: (access: { readonly queryHash?: string | undefined }) =>
      Effect.sync(() => {
        accesses.push(access.queryHash ?? '');
      }),
    scope: ledgerScope,
    services,
  });
  return { accesses, contextOf, events, sent };
};
type Handlers =
  | typeof handleConfirmVariantCombination
  | typeof handleDecideProductTypeUnnecessary
  | typeof handleGovernVariantAxes
  | typeof handleSetProductLocalizedFacts
  | typeof handleSetProductUnitTargetDivisibility
  | typeof handleUpdateProduct;
type HandlerSteps = SourceProductReadinessSteps<
  Effect.Error<ReturnType<Handlers>>,
  Effect.Services<ReturnType<Handlers>>
>;

/** The six existing handlers on one transaction, exactly as the Actions of today run them. */
const handlersOn = Effect.fnUntraced(function* handlersOn(
  transaction: Transaction,
  actionInvocationId: string,
  published: ReturnType<typeof publications>,
) {
  const on = <Services>(services: Services) => published.contextOf(services, actionInvocationId);
  const axes = yield* governVariantAxesActionServices(transaction, { scope: ledgerScope });
  const combinations = yield* confirmVariantCombinationServiceFactory(transaction, ledgerScope);
  const decisions = yield* decideProductTypeUnnecessaryServiceFactory(transaction, ledgerScope);
  const catalog = yield* updateProductServiceFactory(transaction, ledgerScope);
  const texts = yield* setProductLocalizedFactsSnapshotServiceFactory(transaction, ledgerScope);
  const units = yield* setProductUnitTargetDivisibilityServiceFactory(transaction, ledgerScope);
  const steps: HandlerSteps = {
    activate: (payload) => handleUpdateProduct(payload, on(catalog)),
    axes: (payload) => handleGovernVariantAxes(payload, on(axes)),
    confirm: (payload) =>
      handleConfirmVariantCombination(payload, on(combinations)).pipe(
        Effect.flatMap(({ variantRevision, ...confirmed }) =>
          variantRevision === undefined
            ? Effect.die('A confirmation states its revision')
            : Effect.succeed({ ...confirmed, variantRevision }),
        ),
      ),
    measure: (payload) => handleSetProductUnitTargetDivisibility(payload, on(units)),
    name: (payload) => handleSetProductLocalizedFacts(payload, on(texts)),
    untype: (payload) => handleDecideProductTypeUnnecessary(payload, on(decisions)),
  };
  return steps;
});

const encodeReadiness = Schema.encodeEffect(SourceProductReadinessSchema);
const withoutClock = Effect.fnUntraced(function* withoutClock(readiness: typeof SourceProductReadinessSchema.Type) {
  const encoded = yield* encodeReadiness(readiness);
  const { updatedAt: _updatedAt, ...product } = encoded.activated.product;
  return { ...encoded, activated: { ...encoded.activated, product } };
});
const recorded = <Value, Failure, Requirements>(
  tables: LedgerTables,
  use: (transaction: Transaction) => Effect.Effect<Value, Failure, Requirements>,
) => {
  const staff: CoreSearchStaffEntryWriteInput[] = [];
  return recordStatements(tables, use).pipe(
    Effect.provideService(CoreSearchStaffWriters, recordingStaffWriters(staff)),
    Effect.map(({ statements, value }) => ({ staff, statements, value })),
  );
};
const completeIn = (tables: LedgerTables, items: readonly SourceProductReadinessItem[]) =>
  recorded(tables, (transaction) =>
    sourceProductReadinessPersistenceForScope(transaction, ledgerScope).completeUntouched(items),
  );

it.layer(NodeCrypto.layer, { excludeTestServices: true })((suite) => {
  suite.effect('writes, answers, publishes and records for an untouched draft what the six commands do', () =>
    Effect.gen(function* equalsSixSteps() {
      const command = commandOf(1);
      const published = publications();
      const byStep = yield* recorded(yield* draftsOf(1), (transaction) =>
        handlersOn(transaction, invocationOf(1), published).pipe(
          Effect.flatMap((steps) =>
            completeSourceProductByStep(
              command,
              sourceProductReadinessPersistenceForScope(transaction, ledgerScope).readHeldText(command),
              steps,
            ),
          ),
        ),
      );
      const together = yield* completeIn(yield* draftsOf(1), [itemOf(1)]);
      const answer = together.value.get('item-1');
      assert(answer !== undefined);
      expect(yield* withoutClock(answer)).toEqual(yield* withoutClock(byStep.value));
      const rows = insertedRows(together.statements);
      expect(rows).toEqual(insertedRows(byStep.statements));
      expect(Object.keys(rows).toSorted()).toEqual([
        'product_lifecycle_events',
        'product_localized_fact_revisions',
        'product_localized_facts',
        'product_revisions',
        'product_type_untyped_decisions',
        'product_variant_axis_events',
        'product_variant_revisions',
        'variant_unit_divisibility',
        'variant_unit_divisibility_revisions',
      ]);
      expect(together.staff).toEqual(byStep.staff);
      expect(together.staff).toMatchObject([
        {
          kind: 'upsert',
          resourceId: productIdOf(1),
          title: 'Card 1',
          version: '2',
        },
      ]);

      const events = sourceProductReadinessEvents(command, answer);
      expect(events.map(({ eventType, payload }) => [eventType, comparable(payload)])).toEqual(
        published.events.map(({ eventType, payload }) => [eventType, payload]),
      );
      expect(events.flatMap(({ eventType, outbox }) => (outbox ? [eventType] : []))).toEqual(published.sent);
      expect(sourceProductReadinessAccesses(command).map(({ queryHash }) => queryHash)).toEqual(published.accesses);
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('keeps a name staff gave the draft, and its search entry, while the real steps complete the rest', () =>
    Effect.gen(function* keepsOtherName() {
      const held: LedgerRow = {
        current_revision: 3,
        description: 'Text of staff',
        locale: 'cs-CZ',
        name: 'Name of staff',
        product_id: productIdOf(1),
        short_description: null,
        state: 'SET',
        tenant_id: tenantId,
        updated_at: LEDGER_INSTANT,
      };
      const tables = { ...(yield* draftsOf(1)), product_localized_facts: [held] };
      const command = commandOf(1);
      const { staff, statements, value } = yield* recorded(tables, (transaction) =>
        Effect.gen(function* completeAsCalled() {
          const readiness = sourceProductReadinessPersistenceForScope(transaction, ledgerScope);
          expect((yield* readiness.completeUntouched([itemOf(1)])).size).toBe(0);
          const steps = yield* handlersOn(transaction, invocationOf(1), publications());
          return yield* completeSourceProductByStep(command, readiness.readHeldText(command), steps);
        }),
      );
      expect(value.named).toEqual({ changed: false, revision: 3 });
      expect(value.activated.product.lifecycle).toBe('ACTIVE');
      expect(writesOf(statements).filter(({ table }) => table.startsWith('product_localized'))).toEqual([]);
      // The entry shows the text of staff already; no other step writes one.
      expect(staff).toEqual([]);
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('names a draft staff only described, and keeps both of their descriptions', () =>
    Effect.gen(function* keepsDescriptions() {
      const held: LedgerRow = {
        current_revision: 1,
        description: 'D',
        locale: 'cs-CZ',
        name: null,
        product_id: productIdOf(1),
        short_description: 'S',
        state: 'SET',
        tenant_id: tenantId,
        updated_at: LEDGER_INSTANT,
      };
      const tables = { ...(yield* draftsOf(1)), product_localized_facts: [held] };
      const command = commandOf(1);
      const { staff, statements, value } = yield* recorded(tables, (transaction) =>
        Effect.gen(function* completeAsCalled() {
          const readiness = sourceProductReadinessPersistenceForScope(transaction, ledgerScope);
          expect((yield* readiness.completeUntouched([itemOf(1)])).size).toBe(0);
          const steps = yield* handlersOn(transaction, invocationOf(1), publications());
          const completed = yield* completeSourceProductByStep(command, readiness.readHeldText(command), steps);
          return { completed, text: yield* readiness.readHeldText(command) };
        }),
      );
      expect(value.completed.named).toEqual({ changed: true, revision: 2 });
      expect(value.text).toEqual({ description: 'D', name: 'Vrut', revision: 2, shortDescription: 'S' });
      expect(insertedRows(statements)['product_localized_fact_revisions']).toMatchObject([
        { description: '"D"', name: '"Vrut"', revision: '2', short_description: '"S"' },
      ]);
      expect(staff).toHaveLength(1);
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('sends as many statements for sixteen drafts as for one, and locks them in the order of their ids', () =>
    Effect.gen(function* fixedStatements() {
      const one = yield* completeIn(yield* draftsOf(1), [itemOf(1)]);
      const items = Array.from({ length: 16 }, (_, index) => itemOf(16 - index));
      const sixteen = yield* completeIn(yield* draftsOf(16), items);
      expect([...sixteen.value.keys()]).toEqual(items.map(({ itemKey }) => itemKey));
      expect(one.statements).toHaveLength(23);
      expect(sixteen.statements).toHaveLength(23);
      expect(sixteen.statements.flatMap(({ lockSteps }) => lockSteps)).toEqual([
        'products update',
        'product_variants update',
        'product_units share',
      ]);
      expect(sixteen.statements[0]?.sql).toContain('order by "catalog"."products"."product_id" asc');
      expect(sixteen.statements[1]?.sql).toContain('order by "catalog"."product_variants"."variant_id" asc');
      // Each Product has its own search entry and is recorded under the id of its own item.
      expect(sixteen.staff).toHaveLength(16);
      const recordedUnder = (insertedRows(sixteen.statements)['product_revisions'] ?? []).map((row) => [
        row['product_id'],
        row['action_invocation_id'],
      ]);
      expect(recordedUnder).toEqual(
        items.map((_item, index) => [
          JSON.stringify(productIdOf(16 - index)),
          JSON.stringify(invocationOf(16 - index)),
        ]),
      );
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('writes nothing for a Product that is no untouched draft of this source, and completes the others', () =>
    Effect.gen(function* leavesOthers() {
      const base = yield* draftsOf(2);
      const changing = (table: keyof typeof base, change: LedgerRow): LedgerTables => ({
        ...base,
        [table]: base[table].map((row, index) => (index === 0 ? { ...row, ...change } : row)),
      });
      const ofFirst = { product_id: productIdOf(1), tenant_id: tenantId };
      const cases: readonly (readonly [string, LedgerTables])[] = [
        ['active', changing('products', { lifecycle_state: 'ACTIVE' })],
        ['edited', changing('products', { current_revision: 2 })],
        ['confirmed', changing('product_variants', { current_revision: 2 })],
        ['of another principal', changing('catalog_source_correlations', { acting_principal_id: uuidOf(8, 1) })],
        ['created with another text', changing('catalog_source_correlations', { intent_fingerprint: 'b'.repeat(64) })],
        ['mapped otherwise', changing('catalog_source_correlations', { mapping_revision: 'v2' })],
        [
          'of two Variants',
          {
            ...base,
            product_variants: [...base.product_variants, { ...base.product_variants[0], variant_id: uuidOf(2, 9) }],
          },
        ],
        ['with axes', { ...base, product_variant_axis_events: [ofFirst] }],
        ['typed', { ...base, product_type_assignments: [ofFirst] }],
        ['named', { ...base, product_localized_facts: [ofFirst] }],
        ['with a value', { ...base, attribute_value_sets: [ofFirst] }],
        ['decided', { ...base, product_type_untyped_decisions: [ofFirst] }],
        ['measured', { ...base, variant_unit_divisibility: [{ tenant_id: tenantId, variant_id: variantIdOf(1) }] }],
      ];
      for (const [name, tables] of cases) {
        const { statements, value } = yield* completeIn(tables, [itemOf(1), itemOf(2)]);
        expect([...value.keys()], name).toEqual(['item-2']);
        const written = Object.values(insertedRows(statements)).flat();
        expect(written.length, name).toBeGreaterThan(0);
        expect(JSON.stringify(written), name).not.toContain(productIdOf(1));
      }
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('judges the command as well: its revisions, its Tenant, its Unit and a Product named twice', () =>
    Effect.gen(function* judgesCommand() {
      const tables = yield* draftsOf(1);
      const command = commandOf(1);
      const foreign = { ...command, variantRef: { ...command.variantRef, resourceId: variantIdOf(7) } };
      for (const refused of [
        { ...command, expectedVariantRevision: 2 },
        { ...command, unitRef: unitRefOf(uuidOf(4, 9)) },
        foreign,
      ]) {
        const { statements, value } = yield* completeIn(tables, [itemOf(1, refused)]);
        expect(value.size).toBe(0);
        expect(writesOf(statements)).toEqual([]);
      }
      const retired = {
        ...tables,
        product_units: tables.product_units.map((row) => ({ ...row, lifecycle_state: 'RETIRED' })),
      };
      expect(writesOf((yield* completeIn(retired, [itemOf(1)])).statements)).toEqual([]);
      expect((yield* completeIn(tables, [])).statements).toEqual([]);

      const twice = yield* completeIn(tables, [
        itemOf(1),
        { ...itemOf(1), actionInvocationId: invocationOf(2), itemKey: 'again' },
      ]);
      expect([...twice.value.keys()]).toEqual(['item-1']);
      expect(insertedRows(twice.statements)['product_revisions']).toHaveLength(1);
    }).pipe(withStandInDatabaseClock),
  );
});

const stepAnswers = Effect.gen(function* stepAnswers() {
  const { value } = yield* completeIn(yield* draftsOf(1), [itemOf(1)]);
  const readiness = value.get('item-1');
  assert(readiness !== undefined);
  return readiness;
}).pipe(withStandInDatabaseClock);

/** Six commands that answer as for an untouched draft and record what they are asked. */
const recordingSteps = Effect.fnUntraced(function* recordingSteps() {
  const readiness = yield* stepAnswers;
  const asked: { readonly payload: string; readonly step: string }[] = [];
  const answering =
    <Payload, Answer>(step: string, answer: Answer) =>
    (payload: Payload) =>
      Effect.sync(() => {
        asked.push({ payload: JSON.stringify(payload), step });
        return answer;
      });
  const steps: SourceProductReadinessSteps<never, never> = {
    activate: answering('activate', readiness.activated),
    axes: answering('axes', readiness.axes),
    confirm: answering('confirm', readiness.confirmed),
    measure: answering('measure', readiness.measured),
    name: answering('name', readiness.named),
    untype: answering('untype', readiness.untyped),
  };
  return { asked, readiness, steps };
});

it.layer(NodeCrypto.layer)((suite) => {
  suite.effect('names each later step by what the earlier ones answered, and keeps the texts it did not write', () =>
    Effect.gen(function* feedsRevisions() {
      const { asked, readiness, steps } = yield* recordingSteps();
      const command = commandOf(1);
      const held = {
        description: 'Text of staff',
        revision: readiness.named.revision,
        shortDescription: 'Short text of staff',
      };
      expect(yield* completeSourceProductByStep(command, Effect.succeed(held), steps)).toEqual(readiness);
      expect(asked.map(({ step }) => step)).toEqual(['axes', 'confirm', 'name', 'activate', 'measure', 'untype']);
      const payloadOf = (index: number) => readJson(asked[index]?.payload);
      expect(payloadOf(1)).toMatchObject({ expectedAxisRevision: 1, expectedVariantRevision: 1 });
      expect(payloadOf(2)).toMatchObject({
        expectedRevision: 1,
        facts: { description: 'Text of staff', name: 'Vrut', shortDescription: 'Short text of staff' },
      });
      expect(payloadOf(3)).toMatchObject({ expectedRevision: 1, targetLifecycle: 'ACTIVE' });
      expect(payloadOf(4)).toMatchObject({
        expectedSources: { product: { revision: 2 }, variant: { revision: 2 } },
      });
      expect(payloadOf(5)).toMatchObject({
        expectedAxisRevision: 1,
        expectedDecisionRevision: 0,
        expectedProductRevision: 2,
        expectedVariantRevisionTokens: [`${variantIdOf(1)}:2`],
      });
      expect(asked.every(({ payload }) => payload.includes('"sourceProduct"'))).toBe(true);
    }),
  );

  suite.effect('leaves whatever name the Product holds, and stops at the first refusal', () =>
    Effect.gen(function* stopsAtRefusal() {
      const { asked, readiness, steps } = yield* recordingSteps();
      for (const name of [commandOf(1).name, 'Name of staff']) {
        const held = Effect.succeed({ name, revision: readiness.named.revision });
        const resumed = yield* completeSourceProductByStep(commandOf(1), held, steps);
        expect(resumed.named).toEqual({ changed: false, revision: 1 });
        expect(asked.map(({ step }) => step)).toEqual(['axes', 'confirm', 'activate', 'measure', 'untype']);
        asked.length = 0;
      }
      const held = Effect.succeed({ revision: readiness.named.revision });
      const refusing = { ...steps, activate: () => Effect.fail('refused' as const) };
      expect(yield* completeSourceProductByStep(commandOf(1), held, refusing).pipe(Effect.flip)).toBe('refused');
      expect(asked.map(({ step }) => step)).toEqual(['axes', 'confirm', 'name']);
    }),
  );
});
