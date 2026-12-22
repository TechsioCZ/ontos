import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, Fiber, Layer } from 'effect';
import { expect, it } from 'effect-rstest';

import { makeExternalIdentityProviderDeployment } from '../../api/auth/external-identity-provider-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { accessAdminTemplateLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import { makeWorld } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';
import { buildApplication } from '../support/storefront-acceptance/deployments.ts';
import { browserMode, runAcceptance, timePhase } from '../support/storefront-acceptance/run.ts';
import { BROWSER_ROWS } from '../support/storefront-acceptance/withheld.ts';
import { acceptanceWorldOptions, seedAcceptanceWorld } from '../support/storefront-acceptance/world.ts';

/*
 * The composed acceptance run of D25 (#1577, plan e0): the production Shell, the real Storefront API edge, the owners
 * and the reference storefront as its own process per deployment, over one isolated case database. The registry is run
 * end to end: every scenario whose feature and upstream operations exist and that has a runner is observed through
 * recorded exchanges; every other one is reported NOT_RUN or BLOCKED_UPSTREAM with its reason. The report is written
 * to `ONTOS_STOREFRONT_ACCEPTANCE_DIR` (default `.cache/storefront-acceptance` below `app/`).
 *
 * Real: the Shell, the Storefront API edge, the owners' Actions and reads, and the storefront application, built once
 * and served by `modern serve` as one process per deployment. Registry Actions set up the hosts, routes and
 * addresses through the tenant staff credential (`addresses.ts`). Substituted: the
 * owner seeds, listed in `fixtures.ts` `substitutedSeeds` and in every row that rests on them, and the https origins of
 * the approved hosts. A row passes only for what its recorded exchanges show; every other one is NOT_RUN or
 * BLOCKED_UPSTREAM with its reason.
 */

/** The defects the run observes today. A row leaves this list when its defect is fixed, never to make the run green. */
// E1-15 demo trunk only: the Shell refuses to relay a signed-in storefront customer between modules (subject_authentication_unavailable); put back by the repair "D26 trunk repair R" (#1599)
const KNOWN_FAILURES: readonly string[] = ['E1-15'];

/**
 * The rows the composed run proves today; a row that stops passing fails this test. The rows only a browser answers
 * (`BROWSER_ROWS`) are required too when the run has a browser.
 */
const PROVEN = [
  'E1-01',
  'E1-02.bundle',
  'E1-03',
  'E1-03.refusal',
  'E1-03.revoked',
  'E1-04',
  'E1-04.paths',
  'E1-05',
  'E1-07',
  'E1-09',
  'E1-10',
  'E1-10.facts',
  'E1-11',
  'E1-12',
  'E1-12.alias',
  'E1-13.guest',
  'E1-14',
  'E1-16',
  'E1-17',
  'E1-18',
  'E1-19',
  'E1-19.guest',
  'E1-20',
  'E1-21',
  'E1-22',
  'E1-24',
  'E1-25',
  'QD1',
  'QD3',
  'QD4',
  'QD5',
  'H-01',
  'H-02',
  'H-03',
  'H-04',
  'H-05',
];

const composition = {
  makeAuthDatabase,
  makeAuthenticationServiceDouble,
  makeCompositionSnapshot,
  makeExternalIdentityProviderDeployment,
  makeGatewayIssuerLayer,
  makeInstalledModuleCatalogLoader,
  makeShellAuthenticationApiRuntime,
};

const composedRun = withAccessAdminCase((accessCase) =>
  Effect.scoped(
    Effect.gen(function* composedAcceptanceRun() {
      // The production build uses build-only credentials, not the database or any client seeded below.
      const building = yield* Effect.forkScoped(timePhase('build', buildApplication()));
      const world = yield* timePhase('world', makeWorld(accessCase, composition, acceptanceWorldOptions(accessCase)));
      const acceptance = yield* timePhase('seed', seedAcceptanceWorld(accessCase, world));
      const build = yield* timePhase('remaining build wait', Fiber.join(building));
      const { defects, report } = yield* timePhase('acceptance', runAcceptance(acceptance, build));

      expect(defects, JSON.stringify(defects)).toEqual([]);
      const failures = report.rows.filter(({ outcome }) => outcome.status === 'FAIL');
      expect(
        failures.map(({ id }) => id),
        JSON.stringify(failures.map(({ outcome }) => outcome)),
      ).toEqual(KNOWN_FAILURES);
      const browsing = (yield* browserMode) === 'on';
      for (const id of browsing ? [...PROVEN, ...BROWSER_ROWS] : PROVEN) {
        expect(report.rows.find((row) => row.id === id)?.outcome.status, id).toBe('PASS');
      }
      // The Category half of H-01 cannot be observed: no response of the Storefront API carries a Category.
      expect(report.rows.find((row) => row.id === 'H-01.categories')?.outcome.status).toBe('BLOCKED_UPSTREAM');
      for (const row of report.rows) {
        if (row.family !== 'H' && !KNOWN_FAILURES.includes(row.id)) {
          expect(['NOT_RUN', 'BLOCKED_UPSTREAM', 'PASS'], row.id).toContain(row.outcome.status);
        }
      }
    }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
  ),
);

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '1800 seconds' })(
  'the composed D25 acceptance harness',
  (suite) => {
    suite.effect(
      'boots the world with two Tenants and three deployments, runs the registry and writes a report that stands on recorded exchanges',
      () => composedRun,
      1_800_000,
    );
  },
);
