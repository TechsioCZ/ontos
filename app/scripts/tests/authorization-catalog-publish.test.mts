import { DatabaseConfig } from '@app/core-runtime';
import { Effect, Layer } from 'effect';
import { expect, it } from 'effect-rstest';

import { publicationServices } from '../authorization-catalog-publish.mts';

/** A login that records each pool opened from it: a pool reads its connection string once, when it is built. */
const recordedLogin = (name: string, role: string, opened: string[]) =>
  Layer.succeed(DatabaseConfig, {
    get connectionString() {
      opened.push(name);
      return `postgresql://${role}@127.0.0.1:9/ontos`;
    },
    expectedRole: role,
  });

it.effect('opens the release stores and the tenant intent reader each on its own login', () =>
  Effect.gen(function* publicationLogins() {
    const opened: string[] = [];
    yield* Layer.build(
      publicationServices({
        administrative: recordedLogin('administrative', 'postgres', opened),
        runtime: recordedLogin('runtime', 'ontos_runtime', opened),
      }),
    ).pipe(Effect.scoped);
    // Building opens no connection. Had both shared one memoized pool, only the login built first would be read, and
    // the tenant intent read would install its scope over the administrative login, which refuses it.
    expect(opened).toHaveLength(2);
    expect(opened).toEqual(expect.arrayContaining(['administrative', 'runtime']));
  }),
);
