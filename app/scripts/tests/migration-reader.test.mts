import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'effect-rstest';
import { readMigrations } from '../../packages/core-runtime/src/testing/migration-reader.ts';

it('reads ordered non-empty Drizzle statements and the original hash through a URL containing spaces', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'migration history '));
  try {
    const earlier = '20260101000000_first';
    const later = '20260102000000_second';
    const sql = 'SELECT 1--> statement-breakpoint \n--> statement-breakpointSELECT 2--> statement-breakpoint';
    for (const [name, source] of [
      [later, 'SELECT 3'],
      [earlier, sql],
    ] as const) {
      mkdirSync(path.join(root, name));
      writeFileSync(path.join(root, name, 'migration.sql'), source);
    }
    const migrations = readMigrations(pathToFileURL(root));
    expect(migrations.map(({ name, statements }) => ({ name, statements }))).toEqual([
      { name: earlier, statements: ['SELECT 1', 'SELECT 2'] },
      { name: later, statements: ['SELECT 3'] },
    ]);
    expect(migrations[0]?.hash).toBe(createHash('sha256').update(sql).digest('hex'));
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});
