import { operationalError } from '../rejection-test-helper.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { extendStageOwners, verifyStageOwners } from './stage-storefront-keys.mjs';

const original = {
  'shell-super-app': { BETTER_AUTH_SECRET: 'private-test-input' },
  'commerce-customer-context': { OTHER: 'held' },
};
const installed = (owners) => [{ key: 'ONTOS_OWNER_SECRETS_JSON', content: JSON.stringify(owners) }];
const customer = 'commerce-customer-context';
const edge = 'commerce-storefront-api';
const seal = 'ONTOS_PURCHASING_CONTEXT_KEY';
const cursor = 'ONTOS_STOREFRONT_CURSOR_KEY';

test('extend an installed bundle once, preserving existing owners and a partially provisioned key', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'stage-owners-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = join(dir, 'old');
  const output = join(dir, 'new');
  const again = join(dir, 'again');
  const source = { ...original, [customer]: { OTHER: 'held', [seal]: Buffer.alloc(32, 1).toString('base64') } };
  await writeFile(input, JSON.stringify(source), { mode: 0o600 });
  await extendStageOwners(input, output);
  assert.equal((await stat(output)).mode & 0o777, 0o600);
  const text = await readFile(output, 'utf8');
  verifyStageOwners(installed(source), text);
  const owners = JSON.parse(text);
  assert.equal(Buffer.from(owners[edge][cursor], 'base64').length, 32);
  delete owners[edge];
  assert.deepEqual(owners, source);
  await assert.rejects(extendStageOwners(input, output), { code: 'EEXIST' });
  await extendStageOwners(output, again);
  assert.equal(await readFile(again, 'utf8'), text);
});

test('both missing keys get independent values; malformed existing values are never replaced', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'stage-keys-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = join(dir, 'input');
  const output = join(dir, 'output');
  await writeFile(input, JSON.stringify(original), { mode: 0o600 });
  await extendStageOwners(input, output);
  const text = await readFile(output, 'utf8');
  const owners = JSON.parse(text);
  assert.notEqual(owners[customer][seal], owners[edge][cursor]);
  verifyStageOwners(installed(original), text);
  verifyStageOwners(installed(owners), text);
  assert.throws(() => verifyStageOwners(installed(original), JSON.stringify(original)), operationalError);
  assert.throws(() => verifyStageOwners([], text), operationalError);
  assert.throws(() => verifyStageOwners([...installed(original), ...installed(original)], text), operationalError);
  for (const [owner, key] of [[customer, seal], [edge, cursor]]) {
    const direct = { key, content: owners[owner][key] };
    verifyStageOwners([...installed(original), direct], text);
    assert.throws(() => verifyStageOwners([...installed(original), direct, direct], text), operationalError);
    assert.throws(() => verifyStageOwners([...installed(original), { key, content: 'other' }], text), operationalError);
  }
  for (const invalid of ['bad', owners[edge][cursor], owners[customer][seal] + '=']) {
    const broken = JSON.stringify({ ...owners, [customer]: { OTHER: 'held', [seal]: invalid } });
    await writeFile(input, broken);
    await assert.rejects(extendStageOwners(input, join(dir, 'bad')), operationalError);
    assert.throws(() => verifyStageOwners(installed(original), broken), operationalError);
  }
  for (const other of [{ EXTRA: 'held' }, { OTHER: 'changed' }]) {
    assert.throws(() => verifyStageOwners(installed({ ...original, [customer]: other }), text), operationalError);
  }
  for (const patch of [
    { 'shell-super-app': undefined },
    { [customer]: { [seal]: owners[customer][seal] } },
    { [edge]: { [cursor]: Buffer.alloc(32, 3).toString('base64') } },
  ]) {
    assert.throws(() => verifyStageOwners(installed(owners), JSON.stringify({ ...owners, ...patch })), operationalError);
  }
});
