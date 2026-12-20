import { readFileSync } from 'node:fs';

import { createPresetUltramodernWorkspaceConfig } from '@modern-js/ultramodern-app-tools';
import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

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

it('gives every storefront application a local port of its own', () => {
  const storefrontPorts = topology.storefrontApplications.map(({ developmentPort }) => developmentPort);
  expect(new Set([...Object.values(ports), ...storefrontPorts]).size).toBe(
    Object.keys(ports).length + storefrontPorts.length,
  );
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

it('starts the Shell on the Shell overlay port', () => {
  const shellPort = portOf(topology.shell.id);
  const config = createPresetUltramodernWorkspaceConfig({
    appId: topology.shell.id,
    deployTarget: 'node',
    environment: {},
    from: new URL(`${topology.shell.path}/modern.config.ts`, appRoot),
  });
  expect(config.server?.port).toBe(shellPort);
});
