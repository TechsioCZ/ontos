import { fileURLToPath } from 'node:url';
import type { AppUserConfig } from '@modern-js/app-tools';
import { resolveUltramodernReleaseIdentity } from '@modern-js/app-tools-extensions/release-identity';
import { getOrThrow } from 'effect/Result';
import {
  decodeUnknownResult,
  encodeResult,
  fromJsonString,
  Record,
  String as StringSchema,
  Struct,
} from 'effect/Schema';
import { createJiti } from 'jiti';
import topology from '../../topology/reference-topology.json' with { type: 'json' };

const readConfig = decodeUnknownResult(
  Struct({ default: Struct({ exposes: Record(StringSchema, StringSchema), name: StringSchema }) }),
);
const literal = encodeResult(fromJsonString(StringSchema));
const identity = encodeResult(fromJsonString(Record(StringSchema, StringSchema)));

/** Link only authored Federation page exports. Never execute a browser manifest URL on the server. */
const releasePages = async () => {
  const root = new URL('../../', import.meta.url);
  const load = createJiti(import.meta.url, { interopDefault: false });
  const owners = topology.verticals.filter((unit) => unit.moduleFederation?.ssr === true);
  const entries = await Promise.all(
    owners.map(async (unit) => {
      const directory = new URL(`${unit.path}/`, root);
      const config = getOrThrow(
        readConfig(await load.import(new URL('module-federation.config.ts', directory).href)),
      ).default;
      const { buildMarker } = resolveUltramodernReleaseIdentity({
        generationBuildMarker: unit.deliveryUnit.buildMarker,
        unitId: unit.deliveryUnit.unitId,
        workspaceRoot: fileURLToPath(root),
      });
      const pages = [];
      for (const [expose, source] of Object.entries(config.exposes)) {
        if (!expose.startsWith('./Page') && expose !== './Route') {
          continue;
        }
        const key = getOrThrow(identity({ appId: unit.id, buildMarker, expose, remoteName: config.name }));
        const entry = getOrThrow(literal(fileURLToPath(new URL(source, directory))));
        pages.push(`{...${key}, load: () => require(${entry}).default}`);
      }
      return pages;
    }),
  );
  return {
    [fileURLToPath(new URL('src/release-pages.js', import.meta.url))]:
      `export const pages = [${entries.flat().join(',')}];`,
  };
};

export const releasePageTools = {
  rspack: async (_config, { appendPlugins, rspack }) => {
    appendPlugins(new rspack.experiments.VirtualModulesPlugin(await releasePages()));
  },
} satisfies NonNullable<AppUserConfig['tools']>;
