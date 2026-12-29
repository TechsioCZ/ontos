import { readFileSync } from 'node:fs';

import { ConfigProvider, Effect, FileSystem, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { releaseN1Grants } from './n1-release-grants.mts';
import { N1StageGrantError } from './n1-stage-grants.mts';

it.effect('reads the reviewed access file but refuses to apply the retired grants on stage', () =>
  Effect.gen(function* refusesRelease() {
    const reads: string[] = [];
    const failure = yield* releaseN1Grants.pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({ ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: 'stage' }),
      ),
      Effect.provideService(
        FileSystem.FileSystem,
        FileSystem.makeNoop({
          readFileString: (file) => {
            reads.push(file);
            return Effect.succeed(readFileSync(new URL('n1-stage-access.json', import.meta.url), 'utf-8'));
          },
        }),
      ),
      Effect.flip,
    );
    expect(reads).toEqual(['scripts/demo/n1-stage-access.json']);
    expect(Schema.is(N1StageGrantError)(failure)).toBe(true);
  }),
);
