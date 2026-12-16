import { Effect } from 'effect';

import { registry } from '../../commerce-storefront-world.ts';
import { check } from '../scenario.ts';
import type { Artifact, Check } from '../scenario.ts';
import { staffRequest } from '../world.ts';
import type { WorldClient } from '../world.ts';
import { openConsumer } from './consumer-api.ts';
import type { Consumer } from './consumer-api.ts';
import type { AcceptanceRunner, RunContext } from './context.ts';
import { commandScopeOf } from '../addresses.ts';
import { ask, show, statusIs } from './observe.ts';
import { publishedPage } from './published.ts';
import { publishOwnText } from './texts-of-run.ts';

/*
 * QD1: two Storefront owners, with separate Registry inventories. Each consumer reads its own inventory and
 * lookups; what one of them publishes is nowhere in the other's; and a host both claim at once is bound to one of them.
 */

const ROW = 'QD1';
const MULTI = 'dep-multi';
const PATHS = 'dep-paths';
const CONTESTED_HOST = 'qd1-contested.example.test';

/** The claim of a host for one application, by the Tenant's staff member through the Registry's own Action. */
const claimFor = (context: RunContext, { appId, applicationUuid, urlManager }: WorldClient, host: string) =>
  staffRequest(
    { secret: urlManager.secret, world: context.acceptance.world },
    {
      action: 'claim-storefront-host',
      body: { host, reason: 'composed acceptance', storefrontAppId: appId, storefrontApplicationId: applicationUuid },
      module: registry,
    },
  ).pipe(Effect.mapError(({ reason }) => reason));

/** What one owner's consumer reads of the Czech scope of its own host. */
const ownState = Effect.fn('Acceptance.ownState')(function* ownState(context: RunContext, consumer: Consumer) {
  const deployment = consumer.deployment.fixture.id;
  const shown = publishedPage(context, deployment, { language: 'cs' });
  const entries = yield* consumer.inventory(shown.host);
  const product = yield* consumer.lookup(
    `/products/${shown.productId}`,
    { language: 'cs' },
    `the shared Product as ${deployment} links it`,
  );
  return {
    artifacts: [product.artifact],
    held: entries.map<string>(({ path }) => path),
    link: product.answer.url ?? product.answer.outcome,
    named: JSON.stringify(entries),
    own: `https://${shown.host}${shown.path}`,
    published: [...context.pages, ...context.textPages]
      .filter((page) => page.deployment === deployment && page.host === shown.host && page.language === 'cs')
      .map(({ path }) => path),
  };
});

const ownerChecks = (label: string, state: Effect.Success<ReturnType<typeof ownState>>): readonly Check[] => {
  const missing = state.published.filter((path) => !state.held.includes(path));
  return [
    check(
      `${label} holds every address it was published in the scope, and states the pass complete`,
      state.published.length > 0 && missing.length === 0,
      `${state.published.length} addresses, COMPLETE`,
      `missing ${show(missing)}`,
    ),
    check(`${label} links the shared Product on its own host`, state.link === state.own, state.own, state.link),
  ];
};

const twoOwners: AcceptanceRunner = {
  id: ROW,
  run: Effect.fn('QD.QD1')(function* ownDurableState(context) {
    const artifacts: Artifact[] = [];
    const checks: Check[] = [];
    // Published by the one owner alone, so the other's inventory have nothing to say of it.
    const text = yield* publishOwnText(context, 'qd1-vlastni', 'Text jen této vitríny');
    const multi = yield* openConsumer(context, ROW, MULTI);
    const paths = yield* openConsumer(context, ROW, PATHS);
    const ofMulti = yield* ownState(context, multi);
    const ofPaths = yield* ownState(context, paths);
    artifacts.push(...ofMulti.artifacts, ...ofPaths.artifacts);
    checks.push(
      ...ownerChecks(MULTI, ofMulti),
      ...ownerChecks(PATHS, ofPaths),
      check(
        'what one owner publishes is in its inventory and in nothing of the other',
        ofMulti.held.includes(text.page.path) &&
          ofMulti.named.includes(text.contentId) &&
          !ofPaths.held.includes(text.page.path) &&
          !ofPaths.named.includes(text.contentId),
        `${text.page.path} held and named by ${MULTI} alone`,
        `${MULTI}: ${String(ofMulti.held.includes(text.page.path))}, ${PATHS}: ${String(ofPaths.held.includes(text.page.path))}`,
      ),
    );
    const { client, fixture } = paths.deployment;
    const [otherHost = ''] = fixture.hosts;
    const crossed = yield* multi.read(otherHost, commandScopeOf(paths.deployment).application);
    checks.push(check('cross-application inventory is denied', crossed.status === 403, '403', String(crossed.status)));

    const foreign = context.acceptance.clients.find((candidate) => candidate.tenantId !== client.tenantId);
    if (foreign === undefined) {
      return {
        artifacts,
        checks: [...checks, check('a second Tenant participates', false, 'two Tenants', 'one Tenant')],
      };
    }
    for (const [label, challenger, contested] of [
      ['Same Tenant', client, CONTESTED_HOST],
      ['Cross-Tenant', foreign, 'qd1-foreign-contested.example.test'],
    ] as const) {
      const claimants = [multi.deployment.client, challenger];
      const [first, second] = yield* Effect.forEach(claimants, (claimant) => claimFor(context, claimant, contested), {
        concurrency: 2,
      });
      const statuses = [first?.status ?? 0, second?.status ?? 0];
      const winner = claimants[statuses.indexOf(200)];
      const loser = claimants[statuses.findIndex((status) => status !== 200)];
      checks.push(
        check(
          `${label} simultaneous claims have one winner and one conflict`,
          statuses.toSorted((left, right) => left - right).join(',') === '200,409',
          '200 and 409',
          statuses.join(' and '),
        ),
      );
      if (winner !== undefined && loser !== undefined) {
        const kept = yield* claimFor(context, winner, contested);
        const refusedAgain = yield* claimFor(context, loser, contested);
        checks.push(
          check(
            `${label} binding remains exclusive and the refusal conceals the holder`,
            kept.status === 200 &&
              kept.text.includes('"changed":false') &&
              refusedAgain.status === 409 &&
              ![winner.applicationUuid, winner.tenantId, winner.appId].some((value) =>
                refusedAgain.text.includes(value),
              ),
            '200 unchanged, then 409',
            `${kept.status}, then ${refusedAgain.status}`,
          ),
        );
      }
    }
    const page = publishedPage(context, PATHS, { language: 'cs' });
    const served = yield* ask(context, ROW, paths.deployment, page.host, { path: page.path }, 'a page of this owner');
    const own = yield* ask(
      context,
      ROW,
      multi.deployment,
      text.page.host,
      { path: text.page.path },
      'a page of that one',
    );
    artifacts.push(served.artifact, own.artifact);
    checks.push(statusIs(page.path, 200, served.response), statusIs(text.page.path, 200, own.response));
    return { artifacts, checks };
  }),
};

export const qd1Runners: readonly AcceptanceRunner[] = [twoOwners];
