import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

/**
 * External providers are reached only through their owner-private HTTP adapter: ARES through Party Registry's
 * adapter, and GoPay, Stripe and Comgate through Payment's adapters over the Effect `HttpClient`, never a provider
 * SDK. A browser, another module or a shared package that names a provider API host bypasses the adapter's
 * timeout, retry, evidence and error mapping.
 */
const appRoot = path.resolve(import.meta.dirname, '../..');
const WORKSPACE_PARENTS = ['apps', 'packages', 'verticals'] as const;
const SKIPPED_DIRECTORIES = new Set([
  'node_modules',
  'dist',
  'dist-cloudflare',
  'cloudflare-dist',
  '.output',
  '.modern',
]);

const PROVIDER_API_HOSTS: readonly (readonly [host: string, ownerDirectory: string])[] = [
  ['ares.gov.cz', 'verticals/party-registry/src/integrations/ares/'],
  ['api.stripe.com', 'verticals/payment/src/integrations/stripe/'],
  ['gate.gopay.cz', 'verticals/payment/src/integrations/gopay/'],
  ['gw.sandbox.gopay.com', 'verticals/payment/src/integrations/gopay/'],
  ['payments.comgate.cz', 'verticals/payment/src/integrations/comgate/'],
];
const PROVIDER_SDK_PATTERN = /^(?:stripe|@stripe\/.+|.*gopay.*|.*comgate.*)$/iu;

const isTestPath = (relative: string) =>
  relative.split('/').includes('tests') || /\.(?:test|spec)\.[cm]?tsx?$/u.test(relative);

const productionSources = (directory: string): readonly string[] =>
  readdirSync(path.join(appRoot, directory), { withFileTypes: true }).flatMap((entry) => {
    if (SKIPPED_DIRECTORIES.has(entry.name)) {
      return [];
    }
    const relative = `${directory}/${entry.name}`;
    if (entry.isDirectory()) {
      return productionSources(relative);
    }
    return /\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/u.test(entry.name) && !isTestPath(relative) ? [relative] : [];
  });

const ManifestSchema = Schema.Struct({
  dependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  devDependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  optionalDependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  peerDependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});
const manifestDirectories = [
  '.',
  ...WORKSPACE_PARENTS.flatMap((parent) =>
    readdirSync(path.join(appRoot, parent), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => `${parent}/${entry.name}`),
  ),
].filter((directory) => {
  try {
    readFileSync(path.join(appRoot, directory, 'package.json'));
    return true;
  } catch {
    return false;
  }
});

it('declares no payment provider SDK in any workspace manifest', () => {
  const declared = manifestDirectories.flatMap((directory) => {
    const manifest = Schema.decodeUnknownSync(Schema.fromJsonString(ManifestSchema))(
      readFileSync(path.join(appRoot, directory, 'package.json'), 'utf-8'),
    );
    return [
      manifest.dependencies,
      manifest.devDependencies,
      manifest.optionalDependencies,
      manifest.peerDependencies,
    ].flatMap((group) =>
      Object.keys(group ?? {})
        .filter((name) => PROVIDER_SDK_PATTERN.test(name))
        .map((name) => `${directory}: ${name}`),
    );
  });
  expect(manifestDirectories).toContain('verticals/payment');
  expect(declared).toEqual([]);
});

it('names each provider API host only inside its owner-private adapter', () => {
  const sources = WORKSPACE_PARENTS.flatMap(productionSources);
  const misplaced = sources.flatMap((file) => {
    const source = readFileSync(path.join(appRoot, file), 'utf-8');
    return PROVIDER_API_HOSTS.filter(([host, owner]) => source.includes(host) && !file.startsWith(owner)).map(
      ([host]) => `${file}: ${host}`,
    );
  });
  const owners = PROVIDER_API_HOSTS.filter(([host, owner]) =>
    sources.some((file) => file.startsWith(owner) && readFileSync(path.join(appRoot, file), 'utf-8').includes(host)),
  ).map(([host]) => host);
  expect(owners).toEqual(PROVIDER_API_HOSTS.map(([host]) => host));
  expect(misplaced).toEqual([]);
});
