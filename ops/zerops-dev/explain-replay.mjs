// Turns the staff search page transaction shell-sql-trace.mjs captured (its `capture <base64 JSON>` line) into one psql
// script that replays it as ontos_runtime and EXPLAINs (ANALYZE, BUFFERS) its last statement, the page, then rolls
// back. Usage: node explain-replay.mjs <trace file> > replay.sql. The script carries values: keep it private.
import { readFileSync } from 'node:fs';

const [file] = process.argv.slice(2);
const line = readFileSync(file, 'utf8')
  .split('\n')
  .find((text) => text.startsWith('capture '));
if (line === undefined) throw new Error('the trace captured no staff search page transaction');
const captured = JSON.parse(Buffer.from(line.slice('capture '.length), 'base64').toString('utf8'));
// A statement prepared on its connection before the trace began has no text here: it is skipped, and then the replay
// runs as the admin (row security does not hide the tenant's rows from it) instead of as ontos_runtime.
const statements = captured.filter(({ full }) => full.trim() !== '');
const literal = (value) => (value === null ? 'NULL' : `'${value.replaceAll("'", "''")}'`);
const out = [
  `\\echo replaying ${statements.length} of ${captured.length} statements of the page transaction`,
  '\\o /dev/null',
  ...(statements.length === captured.length ? ['SET ROLE ontos_runtime;'] : []),
  'BEGIN;',
];
for (const [index, { full, params }] of statements.entries()) {
  const last = index === statements.length - 1;
  if (params.length === 0 && !last) {
    out.push(`${full.trim().replace(/;$/u, '')};`);
    continue;
  }
  out.push(`PREPARE replay_${index} AS ${full.trim().replace(/;$/u, '')};`);
  const execute = `EXECUTE replay_${index}${params.length === 0 ? '' : `(${params.map(literal).join(', ')})`}`;
  out.push(...(last ? ['\\o', `EXPLAIN (ANALYZE, BUFFERS) ${execute};`] : [`${execute};`]));
}
out.push('ROLLBACK;');
process.stdout.write(`${out.join('\n')}\n`);
