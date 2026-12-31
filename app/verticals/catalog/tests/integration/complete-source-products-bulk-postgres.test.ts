import { NodeCrypto } from '@effect/platform-node';
import { sql } from 'drizzle-orm';
import { Effect, Layer } from 'effect';
import type { Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { randomUUID } from 'node:crypto';

import { completeSourceProductsBulkAction } from '../../src/actions/complete-source-products-bulk.action.ts';
import { createProductAction } from '../../src/actions/create-product.action.ts';
import { createProductUnitAction } from '../../src/actions/create-product-unit.action.ts';
import { prepareSourceProductsBulkAction } from '../../src/actions/prepare-source-products-bulk.action.ts';
import { retireProductAction } from '../../src/actions/retire-product.action.ts';
import { setProductLocalizedFactsAction } from '../../src/actions/set-product-localized-facts.action.ts';
import { importWorkload } from '../support/import-workload.fixture.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

type Json = Schema.Json;
type JsonObject = Readonly<Record<string, Json>>;
const evidence = { evidenceRefs: ['fixture:erp'], reason: 'ERP product import' };
/** The same in every Tenant, so that what two of them hold differs in their ids and times alone. */
const source = { issuerId: 'erp-issuer', mappingRevision: 'mapping-v1', recordNamespace: 'erp', routeScope: 'route' };
const creationOf = (label: string) => ({
  description: `Popis ${label}`,
  name: `Karta ${label}`,
  sourceCorrelation: { ...source, initialVariantRecordId: `variant:${label}`, recordId: `product:${label}` },
});

/** A row with its known ids named, and every other id, time and digest masked. */
const masked = (row: string, names: ReadonlyMap<string, string>) =>
  row
    .replaceAll(/[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}/giu, (id) => names.get(id.toLowerCase()) ?? 'ID')
    .replaceAll(/\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:\d{2})/gu, 'AT')
    .replaceAll(/[\da-f]{64}/gu, 'DIGEST');
/**
 * One sequence numbers the search impacts and the statements of every Tenant, so no two Tenants hold the same numbers.
 * The epoch is the Tenant's own and stays compared; `searchEpochs` compares what the numbers order.
 */
const unnumbered = (name: string, row: string) =>
  name === 'search_source_impacts' ? row.replaceAll(/(?<="(?:impact_seq|statement_id)": )\d+/gu, '"NUMBER"') : row;
const withoutSearch = (rows: readonly string[]) => rows.filter((row) => !row.startsWith('search_source_'));
interface SearchImpact {
  /** The whole impact but its epoch and its numbers. */
  readonly held: string;
  readonly names: string;
}
const byContent = (left: SearchImpact, right: SearchImpact) => (left.held < right.held ? -1 : 1);
const namesOfEach = (epochs: readonly (readonly SearchImpact[])[]) =>
  epochs.map((impacts) => impacts.map(({ names }) => names));
/** What each statement of a completion that search depends on changes, in the order of the six steps. */
const COMPLETION_FAMILIES = [
  'VARIANT_AXES',
  'VARIANT_LIFECYCLE',
  'VARIANT_LIFECYCLE',
  'PRODUCT_LOCALIZED',
  'PRODUCT_LOCALIZED',
  'PRODUCT',
] as const;
const withoutReads = (rows: readonly string[]) => rows.filter((row) => !row.startsWith('data_access_events'));
const naming = (rows: readonly string[], label: string) => rows.filter((row) => row.includes(`-${label}`));

const completionFixture = Effect.fnUntraced(function* completionFixture() {
  const { admin, principal, run, staffWrites, tenantId } = yield* importWorkload();
  const unitRef = {
    moduleId: 'commerce.catalog' as const,
    resourceId: randomUUID(),
    resourceType: 'commerce.catalog.product-unit' as const,
    tenantId,
  };
  yield* run(createProductUnitAction, {
    ...evidence,
    code: 'PCE',
    label: 'Piece',
    rule: { rounding: 'UP', step: '1' },
    unitRef,
  });
  const draft = Effect.fnUntraced(function* draft(label: string) {
    const created = yield* run(createProductAction, creationOf(label));
    const { productRef } = created.product;
    return {
      command: {
        ...evidence,
        divisible: false,
        expectedProductRevision: 1,
        expectedVariantRevision: 1,
        locale: 'cs-CZ',
        name: `Karta ${label}`,
        productRef,
        sourceProduct: creationOf(label),
        unitRef,
        variantRef: { ...productRef, resourceId: created.variantId, resourceType: 'commerce.catalog.variant' as const },
      },
      label,
    };
  });
  type Draft = Effect.Success<ReturnType<typeof draft>>;
  /** The six steps as a job sends them today, each in a call of its own. */
  const steps = ({ command }: Draft): readonly (readonly [string, JsonObject])[] => {
    const stated = { productRef: command.productRef, reason: command.reason, sourceProduct: command.sourceProduct };
    const { evidenceRefs, variantRef } = command;
    return [
      [
        'AXES',
        {
          ...stated,
          axes: [],
          classification: { ...evidence, kind: 'AXIS_INITIALIZATION' },
          expectedAxisRevision: 0,
        },
      ],
      ['CONFIRM', { ...stated, evidenceRefs, expectedAxisRevision: 1, expectedVariantRevision: 1, variantRef }],
      ['NAME', { ...stated, evidenceRefs, expectedRevision: 0, facts: { name: command.name }, locale: command.locale }],
      ['ACTIVATE', { ...stated, expectedRevision: 1, targetLifecycle: 'ACTIVE' }],
      [
        'UNIT',
        {
          divisible: command.divisible,
          evidenceRefs,
          expectedSources: {
            product: { resourceRef: command.productRef, revision: 2 },
            variant: { resourceRef: variantRef, revision: 2 },
          },
          reason: command.reason,
          sourceProduct: command.sourceProduct,
          target: {
            targetId: variantRef.resourceId,
            targetType: 'commerce.catalog.variant',
            tenantId,
            unit: command.unitRef,
          },
        },
      ],
      [
        'UNTYPED',
        {
          ...stated,
          decisionState: 'CONFIRMED',
          evidenceRefs,
          expectedAxisRevision: 1,
          expectedDecisionRevision: 0,
          expectedProductRevision: 2,
          expectedValueRevisionTokens: [],
          expectedVariantRevisionTokens: [`${variantRef.resourceId}:2`],
          structuredAttributesRequired: false,
          variantAxesRequired: false,
        },
      ],
    ];
  };
  const runSteps = (target: Draft, count = 6) =>
    Effect.forEach(
      steps(target).slice(0, count),
      ([step, command]) =>
        run(prepareSourceProductsBulkAction, {
          items: [{ itemKey: `${step}:${target.label}`, payload: { command, step } }],
        }),
      { concurrency: 1 },
    );
  const complete = (
    targets: readonly { readonly command: JsonObject; readonly label: string }[],
    idempotencyKey: string = randomUUID(),
  ) =>
    run(
      completeSourceProductsBulkAction,
      { items: targets.map(({ command, label }) => ({ itemKey: `effect:${label}`, payload: command })) },
      { idempotencyKey, savedReply: 'answer' },
    );

  const tables = yield* admin.execute<{ name: string }>(
    sql`select c.table_name as name from information_schema.columns c
      join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name
      where c.table_schema = 'catalog' and c.column_name = 'tenant_id' and t.table_type = 'BASE TABLE'
        and c.table_name <> 'catalog_result_snapshots' order by c.table_name`,
    'objects',
  );
  const namesOf = (targets: readonly Draft[]) =>
    new Map([
      [tenantId, 'TENANT'],
      [principal.principalId, 'PRINCIPAL'],
      [unitRef.resourceId, 'UNIT'],
      ...targets.flatMap(({ command, label }) => [
        [command.productRef.resourceId, `PRODUCT-${label}`] as const,
        [command.variantRef.resourceId, `VARIANT-${label}`] as const,
      ]),
    ]);
  /**
   * Everything the Tenant holds and publishes. Ids known by their meaning are named, all others, times and digests are
   * masked. A saved result and the record of a call are left out: one call has one where six have six.
   */
  const held = (targets: readonly Draft[]) => {
    const names = namesOf(targets);
    return admin
      .execute<{ held: string; name: string }>(
        sql
          .join(
            [
              ...tables.map(
                ({ name }) => sql`select ${name}::text as name, to_jsonb(held)::text as held
                  from ${sql.identifier('catalog')}.${sql.identifier(name)} held where held.tenant_id = ${tenantId}::uuid`,
              ),
              sql`select 'domain_events' as name, jsonb_build_object('type', held.event_type, 'payload', held.payload_json,
                'subject', held.subject_resource_id)::text as held
                from core.domain_events held where held.tenant_id = ${tenantId}::uuid`,
              sql`select 'outbox_messages' as name, jsonb_build_object('topic', held.topic, 'payload', held.payload_json)::text
                as held from core.outbox_messages held where held.tenant_id = ${tenantId}::uuid`,
              sql`select 'data_access_events' as name, jsonb_build_object('query', held.query_hash,
                'target', held.target_resource_id, 'type', held.target_resource_type)::text as held
                from core.data_access_events held where held.tenant_id = ${tenantId}::uuid and held.query_hash is not null`,
            ],
            sql` union all `,
          )
          .append(sql` order by 1, 2`),
        'objects',
      )
      .pipe(
        Effect.map((rows) =>
          rows.map(({ held: row, name }) => `${name} ${masked(unnumbered(name, row), names)}`).toSorted(),
        ),
      );
  };
  /**
   * The search impacts of the Tenant by epoch, in the order search reads them. Each source statement has one epoch, the
   * epochs follow the statements without a gap, and the Tenant's own is the last of them.
   */
  const searchEpochs = Effect.fnUntraced(function* searchEpochs(targets: readonly Draft[]) {
    const names = namesOf(targets);
    const impacts = yield* admin.execute<{
      epoch: number;
      family: string;
      held: string;
      product: string | null;
      statement: number;
    }>(
      sql`select impact.epoch::int as epoch, impact.family, impact.product_id::text as product,
          dense_rank() over (order by impact.statement_id)::int as statement,
          (to_jsonb(impact) - array['epoch', 'impact_seq', 'statement_id']::text[])::text as held
        from catalog.search_source_impacts impact where impact.tenant_id = ${tenantId}::uuid order by impact.impact_seq`,
      'objects',
    );
    const heads = yield* admin.execute<{ epoch: number }>(
      sql`select epoch::int as epoch from catalog.search_source_epochs where tenant_id = ${tenantId}::uuid`,
      'objects',
    );
    const epochs = Map.groupBy(impacts, ({ epoch }) => epoch);
    const inOrder = impacts.map(({ epoch }) => epoch);
    expect([...epochs.keys()]).toEqual([...epochs.keys()].map((_epoch, index) => index + 1));
    expect(inOrder).toEqual(inOrder.toSorted((left, right) => left - right));
    expect(inOrder).toEqual(impacts.map(({ statement }) => statement));
    expect(heads).toEqual([{ epoch: epochs.size }]);
    return [...epochs.values()].map((group) =>
      group
        .map(({ family, held: row, product }): SearchImpact => ({
          held: masked(row, names),
          names: `${family} ${product === null ? 'SHARED' : (names.get(product) ?? 'ID')}`,
        }))
        .toSorted(byContent),
    );
  });
  /** The staff search entries of the calls so far. */
  const staffEntries = (targets: readonly Draft[]) =>
    staffWrites.map((entry) => masked(JSON.stringify(entry), namesOf(targets))).toSorted();
  return { admin, complete, draft, held, run, runSteps, searchEpochs, staffEntries, tenantId };
});
const outcomes = ({ items }: { readonly items: readonly { readonly outcome: string }[] }) =>
  items.map(({ outcome }) => outcome);

it.layer(Layer.merge(NodeCrypto.layer, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect('leaves of three drafts exactly what their six steps leave, in one call and once', () =>
    Effect.scoped(
      Effect.gen(function* equivalent() {
        const labels = ['A', 'B', 'C'];
        const stepwise = yield* completionFixture();
        const byStep = yield* Effect.forEach(labels, stepwise.draft, { concurrency: 1 });
        yield* Effect.forEach(byStep, (target) => stepwise.runSteps(target), { concurrency: 1 });

        const whole = yield* completionFixture();
        const together = yield* Effect.forEach(labels, whole.draft, { concurrency: 1 });
        const key = randomUUID();
        const reply = yield* whole.complete(together, key);
        expect(reply.items).toEqual(
          together.map(({ command, label }) => ({
            itemKey: `effect:${label}`,
            outcome: 'COMPLETED',
            result: { changed: true, lifecycle: 'ACTIVE', productRef: command.productRef, productRevision: 2 },
          })),
        );
        const after = yield* whole.held(together);
        expect(withoutSearch(after)).toEqual(withoutSearch(yield* stepwise.held(byStep)));
        // The Unit and the three creations are written alike. Then each step alone is an epoch of one Product, and each
        // statement of the one call is one epoch of all three, with the same impacts.
        const alone = yield* stepwise.searchEpochs(byStep);
        const joined = yield* whole.searchEpochs(together);
        const created = 11;
        expect(joined.slice(0, created)).toEqual(alone.slice(0, created));
        const single = alone.slice(created);
        expect(namesOfEach(single)).toEqual(
          labels.flatMap((label) => COMPLETION_FAMILIES.map((family) => [`${family} PRODUCT-${label}`])),
        );
        expect(namesOfEach(joined.slice(created))).toEqual(
          COMPLETION_FAMILIES.map((family) => labels.map((label) => `${family} PRODUCT-${label}`)),
        );
        expect(joined.slice(created)).toEqual(
          COMPLETION_FAMILIES.map((_family, step) =>
            labels
              .flatMap((_label, index) => single[index * COMPLETION_FAMILIES.length + step] ?? [])
              .toSorted(byContent),
          ),
        );
        const entries = whole.staffEntries(together);
        // At least one of each creation and one of each name.
        expect(entries.length).toBeGreaterThanOrEqual(6);
        expect(entries).toEqual(stepwise.staffEntries(byStep));

        // The same request again answers the same and writes nothing; a new one finds every Product done.
        expect(yield* whole.complete(together, key)).toEqual(reply);
        expect(yield* whole.held(together)).toEqual(after);
        const again = yield* whole.complete(together);
        expect(again.items).toEqual(
          together.map(({ command, label }) => ({
            itemKey: `effect:${label}`,
            outcome: 'COMPLETED',
            result: { changed: false, lifecycle: 'ACTIVE', productRef: command.productRef, productRevision: 2 },
          })),
        );
        expect(yield* whole.held(together)).toEqual(after);
        expect(whole.staffEntries(together)).toEqual(entries);
      }),
    ),
  );

  for (const done of [1, 2, 3, 4, 5]) {
    suite.effect(`finishes a draft whose first ${done} steps are done as its remaining steps would`, () =>
      Effect.scoped(
        Effect.gen(function* resumes() {
          const stepwise = yield* completionFixture();
          const expected = yield* stepwise.draft('A');
          // An active Product is what its source wants, so nothing of a later step is added to it.
          yield* stepwise.runSteps(expected, done < 4 ? 6 : done);
          const whole = yield* completionFixture();
          const target = yield* whole.draft('A');
          yield* whole.runSteps(target, done);
          const { items } = yield* whole.complete([target]);
          expect(items).toMatchObject([{ outcome: 'COMPLETED', result: { changed: done < 4, productRevision: 2 } }]);
          expect(withoutReads(yield* whole.held([target]))).toEqual(withoutReads(yield* stepwise.held([expected])));
          expect(yield* whole.searchEpochs([target])).toEqual(yield* stepwise.searchEpochs([expected]));
        }),
      ),
    );
  }

  suite.effect('keeps the name a draft already has, and gives the stated one only to a draft without', () =>
    Effect.scoped(
      Effect.gen(function* keepsName() {
        const { admin, complete, draft, run, tenantId } = yield* completionFixture();
        const named = yield* draft('NAMED');
        const described = yield* draft('DESCRIBED');
        yield* run(setProductLocalizedFactsAction, {
          ...evidence,
          expectedRevision: 0,
          facts: { description: 'Přeložený popis', name: 'Přeložený název' },
          locale: 'cs-CZ',
          productRef: named.command.productRef,
        });
        yield* run(setProductLocalizedFactsAction, {
          ...evidence,
          expectedRevision: 0,
          facts: { description: 'D', shortDescription: 'S' },
          locale: 'cs-CZ',
          productRef: described.command.productRef,
        });
        expect(outcomes(yield* complete([named, described]))).toEqual(['COMPLETED', 'COMPLETED']);
        const texts = [
          { description: 'D', name: 'Karta DESCRIBED', revision: 2, short: 'S' },
          { description: 'Přeložený popis', name: 'Přeložený název', revision: 1, short: null },
        ];
        expect(
          yield* admin.execute(
            sql`select name, description, short_description as short, current_revision as revision
              from catalog.product_localized_facts where tenant_id = ${tenantId}::uuid order by revision desc`,
            'objects',
          ),
        ).toEqual(texts);
        // The history keeps the text of staff, and then the same text with the name.
        expect(
          yield* admin.execute(
            sql`select name, description, short_description as short, revision
              from catalog.product_localized_fact_revisions
              where tenant_id = ${tenantId}::uuid and product_id = ${described.command.productRef.resourceId}::uuid
              order by revision`,
            'objects',
          ),
        ).toEqual([{ description: 'D', name: null, revision: 1, short: 'S' }, texts[0]]);
      }),
    ),
  );

  suite.effect('writes and publishes nothing of an item it refuses, and completes its neighbours', () =>
    Effect.scoped(
      Effect.gen(function* keepsApart() {
        const { complete, draft, held, run, runSteps } = yield* completionFixture();
        const [good, foreign, stale, retired, last] = yield* Effect.all(
          [draft('GOOD'), draft('FOREIGN'), draft('STALE'), draft('RETIRED'), draft('LAST')],
          { concurrency: 1 },
        );
        // Half prepared, so it goes step by step; its Unit is not there, which only the fifth step finds.
        yield* runSteps(stale, 1);
        yield* run(retireProductAction, {
          effectiveAt: '2026-01-01T00:00:00.000Z',
          expectedRevision: 1,
          productRef: retired.command.productRef,
          reason: 'Discontinued',
        });
        const targets = [good, foreign, stale, retired, last];
        const refusedRows = held(targets).pipe(
          Effect.map((rows) => ['FOREIGN', 'STALE', 'RETIRED'].map((label) => naming(rows, label))),
        );
        const before = yield* refusedRows;
        const { items } = yield* complete([
          good,
          { ...foreign, command: { ...foreign.command, sourceProduct: good.command.sourceProduct } },
          {
            ...stale,
            command: { ...stale.command, unitRef: { ...stale.command.unitRef, resourceId: randomUUID() } },
          },
          retired,
          last,
        ]);
        expect(items).toMatchObject([
          { outcome: 'COMPLETED' },
          { outcome: 'REFUSED', refusal: { code: 'variant_axis_write_conflict', kind: 'CONFLICT' } },
          { outcome: 'REFUSED' },
          { outcome: 'REFUSED', refusal: { code: 'product_lifecycle_conflict', kind: 'CONFLICT' } },
          { outcome: 'COMPLETED' },
        ]);
        expect(yield* refusedRows).toEqual(before);
      }),
    ),
  );

  suite.effect('refuses a Product to another source, whether it is half prepared, active or retired', () =>
    Effect.scoped(
      Effect.gen(function* refusesOthers() {
        const { complete, draft, held, run, runSteps } = yield* completionFixture();
        const partial = yield* draft('PARTIAL');
        const active = yield* draft('ACTIVE');
        const retired = yield* draft('RETIRED');
        yield* runSteps(partial, 1);
        yield* runSteps(active);
        yield* run(retireProductAction, {
          effectiveAt: '2026-01-01T00:00:00.000Z',
          expectedRevision: 1,
          productRef: retired.command.productRef,
          reason: 'Discontinued',
        });
        const targets = [partial, active, retired];
        const before = yield* held(targets);
        const { items } = yield* complete(
          targets.map((target) => ({
            ...target,
            command: {
              ...target.command,
              sourceProduct: {
                ...target.command.sourceProduct,
                sourceCorrelation: { ...target.command.sourceProduct.sourceCorrelation, issuerId: 'other-issuer' },
              },
            },
          })),
        );
        expect(items).toMatchObject([
          { outcome: 'REFUSED', refusal: { code: 'variant_axis_write_conflict', kind: 'CONFLICT' } },
          { outcome: 'REFUSED', refusal: { code: 'product_revision_conflict', kind: 'CONFLICT' } },
          { outcome: 'REFUSED', refusal: { code: 'product_revision_conflict', kind: 'CONFLICT' } },
        ]);
        expect(yield* held(targets)).toEqual(before);
      }),
    ),
  );

  suite.effect('writes a Product two items name once, and answers the second that nothing changed', () =>
    Effect.scoped(
      Effect.gen(function* writesOnce() {
        const once = yield* completionFixture();
        const single = yield* once.draft('A');
        yield* once.complete([single]);
        const twice = yield* completionFixture();
        const target = yield* twice.draft('A');
        const { items } = yield* twice.complete([target, { ...target, label: 'A-AGAIN' }]);
        expect(items).toMatchObject([
          { itemKey: 'effect:A', outcome: 'COMPLETED', result: { changed: true, productRevision: 2 } },
          { itemKey: 'effect:A-AGAIN', outcome: 'COMPLETED', result: { changed: false, productRevision: 2 } },
        ]);
        expect(yield* twice.held([target])).toEqual(yield* once.held([single]));
        expect(yield* twice.searchEpochs([target])).toEqual(yield* once.searchEpochs([single]));
      }),
    ),
  );

  suite.effect('completes the others one by one when PostgreSQL fails the set for one of them', () =>
    Effect.scoped(
      Effect.gen(function* setFails() {
        const { admin, complete, draft, held, tenantId } = yield* completionFixture();
        const targets = yield* Effect.forEach(['A', 'DOWN', 'C'], draft, { concurrency: 1 });
        const down = targets[1]?.command.productRef.resourceId ?? '';
        const name = `test_complete_${tenantId.replaceAll('-', '')}`;
        const before = naming(yield* held(targets), 'DOWN');
        // The last row of a completed Product cannot be written for this one.
        yield* admin.execute(
          sql.raw(`create function catalog.${name}() returns trigger language plpgsql as $$ begin
            if new.product_id = '${down}'::uuid then raise exception 'gone' using errcode = '58030'; end if;
            return new; end $$`),
          'objects',
        );
        yield* Effect.acquireRelease(
          admin.execute(
            sql.raw(
              `create trigger ${name} before insert on catalog.product_type_untyped_decisions
                for each row execute function catalog.${name}()`,
            ),
            'objects',
          ),
          () =>
            admin
              .execute(sql.raw(`drop trigger ${name} on catalog.product_type_untyped_decisions`), 'objects')
              .pipe(Effect.andThen(admin.execute(sql.raw(`drop function catalog.${name}()`), 'objects')), Effect.orDie),
        );
        expect(outcomes(yield* complete(targets))).toEqual(['COMPLETED', 'UNAVAILABLE', 'COMPLETED']);
        expect(naming(yield* held(targets), 'DOWN')).toEqual(before);
      }),
    ),
  );
});
