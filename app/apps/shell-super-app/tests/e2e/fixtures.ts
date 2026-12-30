import { Effect } from 'effect';

import type config from '../../e2e.config.ts';
import { test as base } from '../support/shell-page.ts';
import { acquireAuthenticationFixture } from './auth-fixture.ts';
import type { AuthenticationFixture } from './auth-fixture.ts';

// The suites share this one definition, so a worker builds its tenants once whichever of them it runs.
export const test = base.extend<
  object,
  { authentication: AuthenticationFixture; compositionUrl: string },
  typeof config
>({
  authentication: [
    async ({ compositionUrl }, runTest) => {
      await Effect.runPromise(
        acquireAuthenticationFixture(compositionUrl).pipe(
          Effect.flatMap((fixture) =>
            Effect.tryPromise(async () => {
              await runTest(fixture);
            }),
          ),
          Effect.scoped,
        ),
      );
    },
    { scope: 'worker' },
  ],
  /** Where the composition fixture publishes what the Shell serves. */
  compositionUrl: [
    async ({ services }, runTest) => {
      const [active = ''] = services.composition.urls;
      await runTest(active);
    },
    { scope: 'worker' },
  ],
});
