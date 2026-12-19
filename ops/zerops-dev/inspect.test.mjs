import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';

// Read-only guarantees of the DEV diagnosis SQL: it may only read, it may not carry personal or secret columns, and it
// must cover the post-deploy Search and Content state under the inspect job's read-only transaction.
const { parse } = createRequire(new URL('../../app/package.json', import.meta.url))('yaml');
const sql = readFileSync(new URL('./inspect.sql', import.meta.url), 'utf8');
const workflow = parse(readFileSync(new URL('../../.github/workflows/zerops-dev.yml', import.meta.url), 'utf8'));

const withoutComments = (text) => text.replace(/--[^\n]*/gu, '');
const statements = (text) =>
  withoutComments(text)
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('\\'))
    .join('\n')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement !== '');

test('every inspect statement only reads', () => {
  const forbidden =
    /\b(insert|update|delete|merge|alter|create|drop|truncate|grant|revoke|copy|call|lock|vacuum|refresh|nextval|setval|set_config|pg_terminate_backend|pg_cancel_backend)\b|for\s+(update|share)/iu;
  for (const statement of statements(sql)) {
    const first = statement.split(/\s+/u)[0].toLowerCase();
    assert.ok(['select', 'with', 'show'].includes(first), `inspect statement starts with ${first}`);
    assert.doesNotMatch(statement, forbidden, `inspect statement writes: ${statement.slice(0, 80)}`);
  }
});

test('inspect selects no personal or secret column', () => {
  assert.doesNotMatch(withoutComments(sql), /\w*(email|password|secret|token|display_name|address|phone|hash|digest)\w*/iu);
});

test('inspect reads the post-deploy Search and Content state', () => {
  const relations = new Set(
    [...sql.matchAll(/\b(?:from|join)\s+([a-z_]+\.[a-z_]+)/giu)].map(([, relation]) => relation.toLowerCase()),
  );
  for (const relation of [
    'catalog.search_source_impacts',
    'drizzle.__drizzle_migrations_content',
    'drizzle.__drizzle_migrations_commerce_search',
    'commerce_search.discovery_slices',
    'commerce_search.slice_lanes',
    'commerce_search.discovery_group_units',
    'content.content_change',
    'content.selection_event',
    'content.use_selection',
  ]) {
    assert.ok(relations.has(relation), `inspect reads ${relation}`);
  }

  const step = workflow.jobs.inspect.steps.find((candidate) => String(candidate.run ?? '').includes('inspect.sql'));
  assert.ok(step, 'inspect job runs inspect.sql');
  const run = String(step.run ?? '');
  assert.match(run, /default_transaction_read_only=on/u);
  assert.ok(run.includes('--file ops/zerops-dev/inspect.sql'));
  const secrets = [...JSON.stringify(step.env ?? {}).matchAll(/secrets\.([A-Z0-9_]+)/gu)].map(([, name]) => name);
  assert.deepEqual(secrets, ['STABLE_BOOTSTRAP_JSON']);
});
