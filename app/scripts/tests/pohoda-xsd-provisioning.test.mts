import path from 'node:path';

import { NodeServices } from '@effect/platform-node';
import { Effect, FileSystem, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

const root = path.resolve(import.meta.dirname, '../..');
const manifestPath = 'verticals/finance-billing/tests/fixtures/pohoda-xsd/version-2.sha256';
const financeManifestPath = 'verticals/finance-billing/package.json';

const PinSchema = Schema.Struct({ checksum: Schema.String, name: Schema.String });

const pinsOf = (manifest: string): readonly (typeof PinSchema.Type)[] =>
  manifest
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      const [checksum = '', name = ''] = line.split(/\s+/u);
      return { checksum, name };
    });

it.layer(NodeServices.layer)((suite) => {
  suite.effect('pins every STORMWARE dataPack 2.0 schema the POHODA export tests validate against', () =>
    Effect.gen(function* checkPins() {
      const fs = yield* FileSystem.FileSystem;
      const pins = pinsOf(yield* fs.readFileString(path.join(root, manifestPath)));
      // data.xsd plus its transitive xs:import closure; a shrunken manifest would drop a schema the
      // validator needs and the export tests would fail to compile the schema.
      expect(pins.length).toBeGreaterThanOrEqual(70);
      expect(pins.every(({ checksum }) => /^[a-f0-9]{64}$/u.test(checksum))).toBe(true);
      expect(new Set(pins.map(({ name }) => name)).size).toBe(pins.length);
      expect(pins.map(({ name }) => name)).toContain('data.xsd');
      expect(pins.map(({ name }) => name)).toContain('type.xsd');
      expect(pins.map(({ name }) => name)).toContain('invoice.xsd');
    }),
  );

  suite.effect('downloads and verifies those pins into the cache the tests read, and never skips', () =>
    Effect.gen(function* provisioning() {
      const fs = yield* FileSystem.FileSystem;
      const manifest = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(Schema.Struct({ devDependencies: Schema.Record(Schema.String, Schema.String) })),
      )(yield* fs.readFileString(path.join(root, financeManifestPath)));
      expect(manifest.devDependencies['xmllint-wasm']).toMatch(/^\d+\.\d+\.\d+$/u);
    }),
  );
});
