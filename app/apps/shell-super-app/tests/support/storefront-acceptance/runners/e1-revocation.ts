import { Effect } from 'effect';

import { sharedAdmissionEnds } from '../../commerce-storefront-world.ts';
import type { StartedDeployment } from '../deployments.ts';
import { check } from '../scenario.ts';
import type { Artifact, Check } from '../scenario.ts';
import type { AcceptanceRunner, RunContext } from './context.ts';
import { deploymentOfRun } from './e1-deployment.ts';
import { ownerName } from './e1-pages.ts';
import { ask, holdsNone, neverStored, show, statusIs, threeWays } from './observe.ts';
import { publishedPage } from './published.ts';

/*
 * E1-03.revoked: a deployment whose Permission or client is taken away serves nothing it served a moment before, and
 * the other deployments go on. No signal reaches the deployment: each revocation is written by SQL, as the Action that
 * makes it would leave the rows, and put back afterwards.
 */

const ROW = 'E1-03.revoked';
const REVOKED_DEPLOYMENT = 'dep-paths';
const UNTOUCHED_DEPLOYMENT = 'dep-multi';
const RELAY = "the deployment's own Storefront Client at the Shell and the Storefront Registry";

interface Revocation {
  readonly fault: string;
  readonly restore: readonly string[];
  readonly revoke: readonly string[];
}

/** The Permission the Shell checks on every exchange of the client's token. */
const permissionOf = ({ principalId }: StartedDeployment['client']): Revocation => {
  const workload = `where principal_id = '${principalId}' and workload_key = 'commerce.storefront-client'`;
  return {
    fault: 'the Storefront Client workload Permission of the deployment is revoked',
    restore: [`update core.access_workload_bindings set status = 'active', revoked_at = null ${workload}`],
    revoke: [`update core.access_workload_bindings set status = 'revoked', revoked_at = now() ${workload}`],
  };
};

/** The binding of the client to its Storefront application, as a revision the Registry's Action would write. */
const clientBindingOf = ({ principalId, tenantId }: StartedDeployment['client']): Revocation => {
  const binding = `where tenant_id = '${tenantId}' and principal_id = '${principalId}'`;
  const revision = (lifecycle: 'ACTIVE' | 'REVOKED') => [
    `insert into storefront_registry.storefront_client_binding_revisions
       (tenant_id, storefront_client_binding_id, revision_number, lifecycle, selling_legal_entity_ids, reason,
        action_invocation_id, acting_principal_id)
     select tenant_id, storefront_client_binding_id, revision_number + 1, '${lifecycle}', selling_legal_entity_ids,
            'D25 acceptance ${lifecycle}', '${globalThis.crypto.randomUUID()}', '${globalThis.crypto.randomUUID()}'
       from storefront_registry.storefront_client_binding_revisions
      where tenant_id = '${tenantId}' and storefront_client_binding_id in (
              select storefront_client_binding_id from storefront_registry.storefront_client_bindings ${binding})
      order by revision_number desc limit 1`,
    `update storefront_registry.storefront_client_bindings
        set lifecycle = '${lifecycle}', current_revision = current_revision + 1 ${binding}`,
    `update storefront_registry.storefront_registry_generations set generation = generation + 1
      where tenant_id = '${tenantId}'`,
  ];
  return {
    fault: 'the Storefront Client binding of the deployment is revoked in the Registry',
    restore: revision('ACTIVE'),
    revoke: revision('REVOKED'),
  };
};

/** Runs `inside` while the revocation stands. */
const whileRevoked = <Value, Failure, Requirements>(
  context: RunContext,
  { restore, revoke }: Revocation,
  inside: Effect.Effect<Value, Failure, Requirements>,
) => {
  const run = (statements: readonly string[]) =>
    Effect.forEach(statements, (statement) => context.acceptance.world.sql(statement), {
      concurrency: 1,
      discard: true,
    });
  return Effect.acquireUseRelease(
    run(revoke),
    // A read may still be admitted on the five seconds before the revocation.
    () => sharedAdmissionEnds.pipe(Effect.andThen(inside)),
    () => run(restore),
  );
};

const revoked: AcceptanceRunner = {
  id: ROW,
  run: Effect.fn('E1.E1-03.revoked')(function* revokedClient(context) {
    const artifacts: Artifact[] = [];
    const checks: Check[] = [];
    const deployment = yield* deploymentOfRun(context, REVOKED_DEPLOYMENT);
    const untouched = yield* deploymentOfRun(context, UNTOUCHED_DEPLOYMENT);
    const page = publishedPage(context, REVOKED_DEPLOYMENT, { language: 'cs' });
    const other = publishedPage(context, UNTOUCHED_DEPLOYMENT, { language: 'cs' });
    const name = yield* ownerName(context, deployment, page);
    const words = [name, page.productId, deployment.client.tenantId];
    const served = Effect.fn('E1.servedBy')(function* servedBy(
      from: StartedDeployment,
      at: { readonly host: string; readonly path: string },
      when: string,
      withHead: boolean,
    ) {
      const got = yield* ask(context, ROW, from, at.host, { path: at.path }, `GET: ${when}`);
      artifacts.push(got.artifact);
      checks.push(statusIs(`GET ${from.fixture.id}: ${when}`, 200, got.response));
      if (withHead) {
        const head = yield* ask(context, ROW, from, at.host, { method: 'HEAD', path: at.path }, `HEAD: ${when}`);
        artifacts.push(head.artifact);
        checks.push(statusIs(`HEAD ${from.fixture.id}: ${when}`, 200, head.response));
      }
      return got;
    });

    const before = yield* served(deployment, page, 'before any revocation', true);
    checks.push(check('the page holds the name it must lose', before.response.body.includes(name), name, name));
    for (const revocation of [permissionOf(deployment.client), clientBindingOf(deployment.client)]) {
      const { fault } = revocation;
      yield* whileRevoked(
        context,
        revocation,
        Effect.gen(function* whileItStands() {
          const answers = yield* threeWays(
            context,
            ROW,
            deployment,
            page,
            fault,
            { injection: { fault, point: RELAY } },
            true,
          );
          artifacts.push(...answers.artifacts);
          for (const [kind, response] of [
            ['GET', answers.get],
            ['HEAD', answers.head],
            ['conditional GET', answers.conditional],
          ] as const) {
            checks.push(
              check(
                `${kind} serves no page while ${fault}`,
                response.status === 404 || response.status === 503,
                '404 or 503',
                show([String(response.status)]),
              ),
              neverStored(`${kind} while ${fault}`, response),
              holdsNone(`${kind} while ${fault}`, response, words),
            );
          }
          yield* served(untouched, other, `the other deployment while ${fault}`, false);
        }),
      );
      yield* served(deployment, page, `after it is put back: ${fault}`, false);
    }
    return { artifacts, checks };
  }),
};

export const e1RevocationRunners: readonly AcceptanceRunner[] = [revoked];
