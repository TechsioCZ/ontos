import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'effect-rstest';

const migrations = path.join(import.meta.dirname, '../../drizzle');
const FUNCTION = '"inventory"."verify_reservation_shortage_impact_decisions"';

const definitions = readdirSync(migrations)
  .toSorted()
  .map((directory) => ({ directory, sql: readFileSync(path.join(migrations, directory, 'migration.sql'), 'utf-8') }))
  .filter(({ sql }) => sql.includes(`FUNCTION ${FUNCTION}()`));

describe('Reservation shortage impact decision-set check', () => {
  it('is last defined without `pg_catalog.greatest`, which is no function: it made every impact fail to commit', () => {
    const last = definitions.at(-1);
    // Defined once, and replaced by the migration that states why.
    expect(definitions).toHaveLength(2);
    expect(last?.directory).toContain('fix-shortage-impact-decision-verification');
    expect(last?.sql).toContain(`CREATE OR REPLACE FUNCTION ${FUNCTION}()`);
    const statements = (last?.sql ?? '').replaceAll(/^--.*$/gmu, '');
    expect(statements).not.toMatch(/pg_catalog\.(?:greatest|least)\s*\(/u);
    expect(last?.sql).toMatch(/GREATEST\(impact\.available_amount - impact\.fenced_amount, 0\)/u);
  });
});
