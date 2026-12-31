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
 * A row of the search source without its place in the Tenant's order of writes: one call writes several Products in one
 * statement where single steps need one each. What changed, and for which Product, stays compared.
 */
const unplaced = (name: string, row: string) =>
  name.startsWith('search_source_')
    ? row.replaceAll(/(?<="(?:epoch|impact_seq|statement_id)": )\d+/gu, '"PLACE"')
    : row;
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
          rows.map(({ held: row, name }) => `${name} ${masked(unplaced(name, row), names)}`).toSorted(),
        ),
      );
  };
  /** The staff search entries of the calls so far. */
  const staffEntries = (targets: readonly Draft[]) =>
    staffWrites.map((entry) => masked(JSON.stringify(entry), namesOf(targets))).toSorted();
  return { admin, complete, draft, held, run, runSteps, staffEntries, tenantId };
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
        expect(after).toEqual(yield* stepwise.held(byStep));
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
