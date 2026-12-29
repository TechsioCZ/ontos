import { readFileSync } from 'node:fs';

import { NodeServices } from '@effect/platform-node';
import { createPresetUltramodernWorkspaceConfig } from '@modern-js/ultramodern-app-tools';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { parse } from 'yaml';

import { readHostedUnits } from '../zerops/hosted-units.mts';
import { readZeropsDeploymentYaml } from './zerops-deployment.fixture.mts';

// The development overlay's `ports` is the one local port map. Every other place that names a delivery
// unit's local port (its dev server default, the Shell's federation remotes, the browser-test web servers,
// the reference topology and the overlay's own URLs) must agree with it.
const appRoot = new URL('../../', import.meta.url);
const readText = (path: string) => readFileSync(new URL(path, appRoot), 'utf-8');

const UnitUrlsSchema = Schema.Record(Schema.String, Schema.String);
const OverlaySchema = Schema.Struct({
  apis: UnitUrlsSchema,
  manifests: UnitUrlsSchema,
  ontosModuleManifests: UnitUrlsSchema,
  ports: Schema.Record(Schema.String, Schema.Number),
  serverExecution: Schema.Record(Schema.String, Schema.Json),
});
const VerticalSchema = Schema.Struct({
  id: Schema.String,
  // Headless (api-only) units have no UI Module Federation boundary.
  moduleFederation: Schema.optional(Schema.Struct({ name: Schema.String })),
  path: Schema.String,
});
const TopologySchema = Schema.Struct({
  shell: Schema.Struct({ id: Schema.String, path: Schema.String }),
  storefrontApplications: Schema.Array(Schema.Struct({ developmentPort: Schema.Number, path: Schema.String })),
  verticals: Schema.Array(Schema.Json),
});
const ZeropsYamlSchema = Schema.Struct({
  zerops: Schema.Array(
    Schema.Struct({
      run: Schema.Struct({
        envVariables: Schema.Struct({ PORT: Schema.optionalKey(Schema.String) }),
        ports: Schema.Array(Schema.Struct({ port: Schema.Number })),
      }),
      setup: Schema.String,
    }),
  ),
});

const overlay = Schema.decodeUnknownSync(Schema.fromJsonString(OverlaySchema))(
  readText('topology/local-overlays/development.json'),
);
const topology = Schema.decodeUnknownSync(Schema.fromJsonString(TopologySchema))(
  readText('topology/reference-topology.json'),
);
const verticals = topology.verticals.map((source) => ({
  ...Schema.decodeUnknownSync(VerticalSchema)(source),
  source,
}));
const unitIds = [topology.shell.id, ...verticals.map(({ id }) => id)];
const { ports } = overlay;

const portOf = (unitId: string): number => {
  const port = ports[unitId];
  if (port === undefined) {
    throw new Error(`topology/local-overlays/development.json ports has no entry for ${unitId}`);
  }
  return port;
};

/** Every `localhost` or `127.0.0.1` port a unit's entry names, each against the unit's own port. */
const localPortMismatches = (label: string, unitId: string, entry: Schema.Json): readonly string[] =>
  [...JSON.stringify(entry).matchAll(/\/\/(?:localhost|127\.0\.0\.1):(?<port>\d+)/gu)]
    .map((match) => Number(match.groups?.['port']))
    .filter((port) => port !== portOf(unitId))
    .map((port) => `${label}.${unitId} uses ${port}, expected ${portOf(unitId)}`);

it('gives every delivery unit its own local port', () => {
  expect(new Set(Object.keys(ports))).toEqual(new Set(unitIds));
  const owners = new Map<number, string[]>();
  for (const [unitId, port] of Object.entries(ports)) {
    owners.set(port, [...(owners.get(port) ?? []), unitId]);
  }
  expect([...owners.values()].filter((ids) => ids.length > 1)).toEqual([]);
});

it('gives every storefront application a local port of its own that its dev server defaults to', () => {
  const storefrontPorts = topology.storefrontApplications.map(({ developmentPort }) => developmentPort);
  expect(new Set([...Object.values(ports), ...storefrontPorts]).size).toBe(
    Object.keys(ports).length + storefrontPorts.length,
  );
  for (const { developmentPort, path } of topology.storefrontApplications) {
    expect(readText(`${path}/modern.config.ts`), path).toContain(`const DEFAULT_PORT = ${String(developmentPort)};`);
  }
});

it('names each unit only by its own port in the overlay and the reference topology', () => {
  const sections = {
    apis: overlay.apis,
    manifests: overlay.manifests,
    ontosModuleManifests: overlay.ontosModuleManifests,
    serverExecution: overlay.serverExecution,
  };
  const mismatches = [
    ...Object.entries(sections).flatMap(([section, entries]) =>
      Object.entries(entries).flatMap(([unitId, entry]) => localPortMismatches(`overlay.${section}`, unitId, entry)),
    ),
    // The Shell's topology entry also names its verticals' URLs, so only each vertical's own entry is checked.
    ...verticals.flatMap(({ id, source }) => localPortMismatches('topology.verticals', id, source)),
  ];
  expect(mismatches).toEqual([]);
});

it('starts each vertical dev server on its overlay port', () => {
  for (const vertical of verticals) {
    const config = createPresetUltramodernWorkspaceConfig({
      appId: vertical.id,
      deployTarget: 'node',
      environment: {},
      from: new URL(`${vertical.path}/modern.config.ts`, appRoot),
    });
    expect(config.server?.port, vertical.id).toBe(portOf(vertical.id));
  }
});

it('starts the Shell and its browser tests on the Shell overlay port', () => {
  const shellPort = portOf(topology.shell.id);
  const config = createPresetUltramodernWorkspaceConfig({
    appId: topology.shell.id,
    deployTarget: 'node',
    environment: {},
    from: new URL(`${topology.shell.path}/modern.config.ts`, appRoot),
  });
  expect(config.server?.port).toBe(shellPort);
  expect(readText(`${topology.shell.path}/playwright.config.ts`)).toContain(
    `playwrightConfig.SHELL_SUPER_APP_PORT ?? ${shellPort};`,
  );
});

it('loads remotes from approved composition and waits for verticals on their overlay ports', () => {
  const federationConfig = readText(`${topology.shell.path}/module-federation.config.ts`);
  expect(federationConfig).toContain('remotes: {}');

  const readinessUrls = [
    ...readText(`${topology.shell.path}/playwright.config.ts`).matchAll(
      /url: 'http:\/\/127\.0\.0\.1:(?<port>\d+)\/(?<unit>[a-z-]+)-api\//gu,
    ),
  ].map((match) => ({ port: match.groups?.['port'], unitId: match.groups?.['unit'] ?? '' }));
  expect(readinessUrls.length).toBeGreaterThan(0);
  for (const { port, unitId } of readinessUrls) {
    expect(`${unitId} ${port}`).toBe(`${unitId} ${portOf(unitId)}`);
  }
});

// Demo co-hosts the Shell, owners and Outbox behind one public port. Only browser units use
// their overlay ports on loopback; the host assigns server-only ports separately.
it.layer(NodeServices.layer)((suite) => {
  suite.effect('keeps hosted browser ports aligned with the overlay and all unit ports off the public listener', () =>
    Effect.gen(function* hostedPorts() {
      const { zerops } = yield* Schema.decodeUnknownEffect(ZeropsYamlSchema)(parse(readZeropsDeploymentYaml()));
      const host = zerops.find(({ setup }) => setup === 'app');
      const publicPort = Number(host?.run.envVariables.PORT);
      expect(host?.run.ports).toEqual([{ port: publicPort }]);
      const units = yield* readHostedUnits;
      expect(new Set([publicPort, ...units.map(({ port }) => port)]).size).toBe(units.length + 1);
      for (const { browser, id, port } of units) {
        if (browser) {
          expect(port, id).toBe(portOf(id));
        }
      }
    }),
  );
});

it('serves each vertical development module contract the Shell discovers', () => {
  const PackageScriptsSchema = Schema.Struct({ scripts: Schema.Record(Schema.String, Schema.String) });
  const discovered = new Set(Object.keys(overlay.ontosModuleManifests));
  const missing = verticals.flatMap(({ id, path }) => {
    const { dev } = Schema.decodeUnknownSync(Schema.fromJsonString(PackageScriptsSchema))(
      readText(`${path}/package.json`),
    ).scripts;
    if (dev === undefined || !discovered.has(id)) {
      return [];
    }
    const config = readText(`${path}/modern.config.ts`);
    return [
      ...(dev.startsWith(`node ../../scripts/prepare-dev-module-contract.mts ${id} && `)
        ? []
        : [`${id} dev script does not prepare its module contract`]),
      ...(/createModernConfig\(|createHeadlessModernConfig\(|createWorkspaceModernConfig\(|createDevelopmentContractMiddleware\(|'\/\.well-known\/ontos-module-manifest\.json'/u.test(
        config,
      )
        ? []
        : [`${id} dev server does not serve /.well-known/ontos-module-manifest.json`]),
    ];
  });
  expect(missing).toEqual([]);
});
