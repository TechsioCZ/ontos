import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { createPresetUltramodernWorkspaceConfig } from '@modern-js/ultramodern-app-tools';
import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

const appRoot = path.resolve(import.meta.dirname, '../..');

const TopologyUnitSchema = Schema.Struct({
  cloudflare: Schema.Struct({ workerName: Schema.String }),
  id: Schema.String,
  path: Schema.String,
});
const TopologyFromJson = Schema.fromJsonString(
  Schema.Struct({ shell: TopologyUnitSchema, verticals: Schema.Array(TopologyUnitSchema) }),
);

const topology = Schema.decodeUnknownSync(TopologyFromJson)(
  readFileSync(path.join(appRoot, 'topology/reference-topology.json'), 'utf-8'),
);

// CI deploys, snapshots and restores each placed unit under its topology `cloudflare.workerName`,
// while Wrangler deploys the name its Modern config bakes into `.output/wrangler.json`. They must be
// the same Worker. Immutable module releases have separate native Worker identities.
it('resolves every Worker identity from the topology through the published workspace preset', () => {
  for (const unit of [topology.shell, ...topology.verticals]) {
    const config = createPresetUltramodernWorkspaceConfig({
      appId: unit.id,
      deployTarget: 'cloudflare',
      environment: {},
      from: pathToFileURL(path.join(appRoot, unit.path, 'modern.config.ts')),
    });
    expect(config.deploy?.worker?.name, unit.id).toBe(unit.cloudflare.workerName);
  }
});
