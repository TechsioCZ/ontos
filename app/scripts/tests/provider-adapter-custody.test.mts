import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { parseSync } from 'oxc-parser';
import { parse } from 'yaml';

/**
 * External providers are reached only through their owner-private HTTP adapter: ARES through Party Registry's
 * adapter, and GoPay, Stripe and Comgate through Payment's adapters over the Effect `HttpClient`, never a provider
 * SDK. A browser, another module or a shared package that names a provider API host bypasses the adapter's
 * timeout, retry, evidence and error mapping.
 */
const appRoot = path.resolve(import.meta.dirname, '../..');

const PROVIDER_API_HOSTS: readonly (readonly [host: string, ownerDirectory: string])[] = [
  ['ares.gov.cz', 'verticals/party-registry/src/integrations/ares/'],
  ['api.stripe.com', 'verticals/payment/src/integrations/stripe/'],
  ['gate.gopay.cz', 'verticals/payment/src/integrations/gopay/'],
  ['gw.sandbox.gopay.com', 'verticals/payment/src/integrations/gopay/'],
  ['payments.comgate.cz', 'verticals/payment/src/integrations/comgate/'],
];
const PROVIDER_SDK_PATTERN = /^(?:stripe|@stripe\/.+|.*gopay.*|.*comgate.*)$/iu;
const SOURCE_FILE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/u;

const isTestPath = (relative: string) =>
  relative.split('/').includes('tests') || /\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(relative);

const trackedFiles = (...pathspecs: readonly string[]): readonly string[] =>
  execFileSync('/usr/bin/git', ['ls-files', '-z', '--', ...pathspecs], {
    cwd: appRoot,
    encoding: 'utf-8',
    maxBuffer: 64 * 1024 * 1024,
  })
    .split('\0')
    .filter((file) => file !== '' && existsSync(path.join(appRoot, file)));

const Dependencies = Schema.optionalKey(Schema.Record(Schema.String, Schema.String));
const ManifestSchema = Schema.Struct({
  dependencies: Dependencies,
  devDependencies: Dependencies,
  optionalDependencies: Dependencies,
  peerDependencies: Dependencies,
});
const WorkspaceSchema = Schema.Struct({
  catalog: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  catalogs: Schema.optionalKey(Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.String))),
  packages: Schema.Array(Schema.String),
});
type Workspace = typeof WorkspaceSchema.Type;

/** The package a dependency installs: a `catalog:` entry is resolved first, then an `npm:` alias names its target. */
const canonicalPackage = (name: string, specifier: string, workspace: Workspace): string => {
  const catalog = /^catalog:(?<name>.*)$/u.exec(specifier)?.groups?.['name'];
  const resolved =
    catalog === undefined
      ? specifier
      : ((catalog === '' || catalog === 'default'
          ? (workspace.catalog?.[name] ?? workspace.catalogs?.['default']?.[name])
          : workspace.catalogs?.[catalog]?.[name]) ?? specifier);
  const alias = /^npm:(?<target>@?[^@]+)/u.exec(resolved)?.groups?.['target'];
  return alias ?? name;
};

/** Every declared dependency whose installed package is a payment provider SDK. */
const providerSdks = (
  manifests: Readonly<Record<string, typeof ManifestSchema.Type>>,
  workspace: Workspace,
): readonly string[] =>
  Object.entries(manifests).flatMap(([directory, manifest]) =>
    [manifest.dependencies, manifest.devDependencies, manifest.optionalDependencies, manifest.peerDependencies]
      .flatMap((group) => Object.entries(group ?? {}))
      .filter(([name, specifier]) => PROVIDER_SDK_PATTERN.test(canonicalPackage(name, specifier, workspace)))
      .map(([name, specifier]) => `${directory}: ${name}@${specifier}`),
  );

/** Source text with every comment blanked, so a host named only in a comment is not a use. */
const withoutComments = (file: string, source: string): string =>
  parseSync(file, source).comments.reduce(
    (text, comment) => text.slice(0, comment.start) + ' '.repeat(comment.end - comment.start) + text.slice(comment.end),
    source,
  );

const misplacedHosts = (file: string, source: string): readonly string[] => {
  const candidates = PROVIDER_API_HOSTS.filter(([host, owner]) => source.includes(host) && !file.startsWith(owner));
  if (candidates.length === 0) {
    return [];
  }
  const code = withoutComments(file, source);
  return candidates.filter(([host]) => code.includes(host)).map(([host]) => `${file}: ${host}`);
};

it('declares no payment provider SDK in any workspace manifest, directly, by npm alias or through a catalog', () => {
  const workspace = Schema.decodeUnknownSync(WorkspaceSchema)(
    parse(readFileSync(path.join(appRoot, 'pnpm-workspace.yaml'), 'utf-8')),
  );
  const manifests = Object.fromEntries(
    trackedFiles('package.json', ...workspace.packages.map((glob) => `:(glob)${glob}/package.json`)).map((file) => [
      path.dirname(file),
      Schema.decodeUnknownSync(Schema.fromJsonString(ManifestSchema))(readFileSync(path.join(appRoot, file), 'utf-8')),
    ]),
  );
  expect(Object.keys(manifests)).toContain('verticals/payment');
  expect(providerSdks(manifests, workspace)).toEqual([]);
});

it('resolves npm aliases and catalog entries to the package they install', () => {
  const workspace = { catalogs: { psp: { 'pay-client': 'npm:@stripe/stripe-js@7.0.0' } }, packages: [] };
  expect(
    providerSdks(
      {
        'verticals/payment': {
          dependencies: { effect: '4.1.4', 'http-client': 'npm:stripe@18.0.0', 'pay-client': 'catalog:psp' },
        },
      },
      workspace,
    ),
  ).toEqual(['verticals/payment: http-client@npm:stripe@18.0.0', 'verticals/payment: pay-client@catalog:psp']);
});

it('names each provider API host in code only inside its owner-private adapter', () => {
  const misplaced = trackedFiles('apps', 'packages', 'verticals')
    .filter((file) => SOURCE_FILE.test(file) && !isTestPath(file))
    .flatMap((file) => misplacedHosts(file, readFileSync(path.join(appRoot, file), 'utf-8')));
  expect(misplaced).toEqual([]);
});

it('reports a provider host outside its adapter and ignores one named only in a comment', () => {
  expect(misplacedHosts('verticals/catalog/src/a.ts', '// see https://api.stripe.com\n/* ares.gov.cz */')).toEqual([]);
  expect(misplacedHosts('verticals/catalog/src/a.ts', "const url = 'https://api.stripe.com/v1';")).toEqual([
    'verticals/catalog/src/a.ts: api.stripe.com',
  ]);
  expect(
    misplacedHosts('verticals/payment/src/integrations/stripe/a.ts', "const url = 'https://api.stripe.com/v1';"),
  ).toEqual([]);
});
