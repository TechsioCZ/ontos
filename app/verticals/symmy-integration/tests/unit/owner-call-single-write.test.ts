import { NodeServices } from '@effect/platform-node';
import { Effect, FileSystem } from 'effect';
import { expect, it } from 'effect-rstest';

const migrations = new URL('../../drizzle/', import.meta.url).pathname;
const flat = (text: string) => text.replaceAll(/\s+/gu, ' ').trim();

const creates = (statement: string, name: string) =>
  statement.includes(`CREATE FUNCTION symmy_integration.${name}(`) ||
  statement.includes(`CREATE OR REPLACE FUNCTION symmy_integration.${name}(`);

/** The newest migrated version of a routine, and the migration it is in. */
const newest = Effect.fnUntraced(function* newestRoutine(name: string) {
  const files = yield* FileSystem.FileSystem;
  const names = (yield* files.readDirectory(migrations)).filter((each) => /^\d{14}_/u.test(each)).toSorted();
  const versions = yield* Effect.forEach(
    names,
    (migration) =>
      files.readFileString(`${migrations}${migration}/migration.sql`).pipe(
        Effect.map((text) =>
          text
            .split('--> statement-breakpoint')
            .filter((statement) => creates(statement, name))
            .map((body) => ({ body, migration })),
        ),
      ),
    { concurrency: 16 },
  );
  const version = versions.flat().at(-1);
  if (version === undefined) {
    throw new Error(`No migration creates ${name}`);
  }
  return version;
});

it.layer(NodeServices.layer)((suite) => {
  // An owner call checks the commands and receipts of a new product itself, to store them in its one write. Whoever
  // changes what the canonical routine accepts has to change the owner call with it, and then the names here.
  for (const { blocks, call, canonical, own, reviewed, theirs } of [
    {
      blocks: 5,
      call: 'pin_symmy_owner_call',
      canonical: 'record_symmy_resolved_effect',
      own: 'v_resolved',
      reviewed: '20270101120000_symmy-company-price-group',
      theirs: 'p_resolved',
    },
    {
      blocks: 2,
      call: 'answer_symmy_owner_call',
      canonical: 'record_symmy_owner_receipt',
      own: 'v_receipt',
      reviewed: '20261231155500_symmy-complete-source-products',
      theirs: 'p_receipt',
    },
  ]) {
    suite.effect(`checks in ${call} exactly what ${canonical} checks`, () =>
      Effect.gen(function* sameChecks() {
        const routine = yield* newest(canonical);
        expect(routine.migration).toBe(reviewed);
        const checks = [...(yield* newest(call)).body.matchAll(/-- canonical\n(?<check>.*?)-- end canonical/gsu)];
        expect(checks).toHaveLength(blocks);
        for (const { groups } of checks) {
          expect(flat(routine.body)).toContain(flat((groups?.['check'] ?? '').replaceAll(own, theirs)));
        }
      }),
    );
  }
});
