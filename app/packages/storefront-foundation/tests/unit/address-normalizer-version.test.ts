import { NORMALIZER_VERSION, normalizeRequestHost, normalizeRequestPath } from '@app/storefront-foundation/address';
import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

/**
 * What every version of the normalizer answers for this corpus, as a digest. A change of what `normalizeRequestHost` or
 * `normalizeRequestPath` answers for any input of the corpus changes the digest of the version that is current, so it
 * fails here until `NORMALIZER_VERSION` is raised and the digest of the new version is added: a stored address is
 * checked against new rules only for a profile that names them, so a silent change of the rules would spell the stored
 * addresses differently from the requests with no profile to say so. The entries of earlier versions stay as they were.
 */
const pinned = new Map([[2, '22e31b40be4744828c303256829a2f281e09e22929b0fd2ce5080e70dd72689d']]);

const hosts = [
  'obchod.example.test',
  'Obchod.Example.TEST',
  'obchod.example.test.',
  'obchod.example.test:443',
  'obchod.example.test:65536',
  'obchod.example.test:0',
  'xn--obod-gqa.example.test',
  'obchod.example.test:',
  '[::1]',
  '127.0.0.1',
  'a_b.example.test',
  'obchod..example.test',
  '-obchod.example.test',
  'obchod.example.test/',
  'obchod.example.test ',
  'obсhod.example.test',
  'OBCHOD.EXAMPLE.TEST:80',
  '',
  'localhost',
  `${'a'.repeat(64)}.example.test`,
];

const paths = [
  '/',
  '',
  'cs/produkty',
  '/cs/produkty/aku-vrtacka',
  '/CS/Produkty/Aku-Vrtacka',
  '/cs/produkty/aku-vrtacka/',
  '/cs/produkty/%61ku-vrtacka',
  '/cs/produkty/aku%2Dvrtacka',
  '/cs/produkty/AKU%2dVRTACKA/',
  '/cs/produkty/vrta%C4%8Dka',
  '/cs/produkty/vrtačka',
  '/cs/produkty/vrta%c4%8dka',
  '/cs/produkty/a%2Fb',
  '/cs/produkty/a%252Fb',
  '/cs//produkty',
  '/cs/./produkty',
  '/cs/../produkty',
  '/cs/produkty/..',
  '/cs/produkty/%2e%2e/x',
  '/cs/produkty/a b',
  '/cs/produkty/a%20b',
  '/cs/produkty/a\tb',
  '/cs/produkty/a%00b',
  String.raw`/cs/produkty/a\b`,
  '/cs/produkty/a;b',
  '/cs/produkty/a?b',
  '/cs/produkty/a#b',
  '/cs/produkty/%',
  '/cs/produkty/%zz',
  '/cs/produkty/%E0%A4%A',
  '/cs/produkty/\uD800',
  '/İ/x',
  '/cs/produkty/straße',
  '/cs/produkty/é',
  '/cs/produkty/é',
  `/${'a'.repeat(300)}`,
  '/cs/produkty/-',
  '/cs/produkty/_a',
  '/cs/produkty/a.b',
  '//',
  '/cs/produkty//',
];

const answers = (): string =>
  JSON.stringify({
    hosts: hosts.map((host) => normalizeRequestHost(host)),
    paths: paths.map((path) => normalizeRequestPath(path)),
  });

const digestOf = (text: string): string => createHash('sha256').update(text).digest('hex');

it('ties what the normalizer answers to the version that names it', () => {
  const digest = digestOf(answers());
  // a failure here is a change of the rules: raise NORMALIZER_VERSION, and add `[new version]: digest` to `pinned`
  expect({ digest, version: NORMALIZER_VERSION }).toEqual({
    digest: pinned.get(NORMALIZER_VERSION),
    version: NORMALIZER_VERSION,
  });
});

it('has a corpus that tells the spellings it names apart', () => {
  const distinct = new Set(paths.map((path) => JSON.stringify(normalizeRequestPath(path))));
  expect(distinct.size).toBeGreaterThan(15);
  expect(new Set(hosts.map((host) => JSON.stringify(normalizeRequestHost(host)))).size).toBeGreaterThan(4);
});

/**
 * The second guard, which does not depend on the first: what the normalizer answers, input by input, is a file that is read
 * in the diff, and the version it belongs to has its digest recorded in an append-only snapshot of versions. Changing an
 * answer therefore means changing the golden file, which changes its digest, which has to be recorded under a version
 * that is raised: three edits that a review sees side by side, instead of one digest that can be edited alone.
 * Review rules: an entry of `address-normalizer-versions.json` is never edited, only added; a golden file of an earlier
 * version is never edited; `NORMALIZER_VERSION` is raised in the same change as every new entry.
 */
const fixture = (name: string): string => readFileSync(new URL(`fixtures/${name}`, import.meta.url), 'utf-8');

const Cases = Schema.Array(Schema.Struct({ input: Schema.String, output: Schema.Unknown }));
const Golden = Schema.fromJsonString(Schema.Struct({ hosts: Cases, paths: Cases, version: Schema.Number }));
const Versions = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));

const golden = Schema.decodeUnknownSync(Golden)(fixture('address-normalizer-golden.json'));
const recorded = Schema.decodeUnknownSync(Versions)(fixture('address-normalizer-versions.json'));

it('answers every input of the golden file as the golden file says, and the golden file is of this version', () => {
  expect(golden.version).toBe(NORMALIZER_VERSION);
  expect(golden.hosts.map(({ input }) => input)).toEqual(hosts);
  expect(golden.paths.map(({ input }) => input)).toEqual(paths);
  expect(golden.hosts.map(({ input }) => normalizeRequestHost(input))).toEqual(
    golden.hosts.map(({ output }) => output),
  );
  expect(golden.paths.map(({ input }) => normalizeRequestPath(input))).toEqual(
    golden.paths.map(({ output }) => output),
  );
});

it('records the digest of the golden file under the version it belongs to, and under no later version', () => {
  expect(recorded[String(NORMALIZER_VERSION)]).toBe(digestOf(fixture('address-normalizer-golden.json')));
  expect(Math.max(...Object.keys(recorded).map(Number))).toBe(NORMALIZER_VERSION);
});
