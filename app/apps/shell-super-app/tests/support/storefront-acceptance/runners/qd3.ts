import { Effect } from 'effect';

import { changeLanguage, commandScopeOf, contentTarget, provisionedRevision } from '../addresses.ts';
import { readPage } from '../html.ts';
import { check } from '../scenario.ts';
import type { Artifact, Check } from '../scenario.ts';
import { openConsumer } from './consumer-api.ts';
import type { AcceptanceRunner, RunContext } from './context.ts';

import { ask, locationIs, show, statusIs } from './observe.ts';
import { publishOwnText } from './texts-of-run.ts';

/*
 * QD3: one Storefront with a preferred host per language. An address asked on the other host leads to its own; the
 * Czech preferred host is then changed by the operator, which moves nothing, and a text is moved there, which keeps the
 * address it had reserved and leading to the new one. The change is taken back afterwards.
 */

const ROW = 'QD3';
const MULTI = 'dep-multi';

/** The operator's change of the Czech preferred host, made against the profile version it names. */
const preferHost = Effect.fn('Acceptance.preferHost')(function* preferHost(
  context: RunContext,
  { fromHost, profileVersion, toHost }: { fromHost: string; profileVersion: number; toHost: string },
) {
  const deployment = context.deployments.find(({ fixture }) => fixture.id === MULTI);
  if (deployment === undefined) {
    return yield* Effect.fail(`${MULTI} is not up`);
  }
  if (fromHost === toHost) {
    return yield* Effect.fail('Host did not change');
  }
  yield* changeLanguage(
    context.acceptance,
    deployment,
    provisionedRevision(deployment.fixture) + profileVersion - 1,
    'PREPARE',
    'cs',
    toHost,
  ).pipe(Effect.mapError((f) => f.reason));
  return deployment;
});

const hrefsOf = (html: string) => readPage(html).alternates.map(({ href, hreflang }) => `${hreflang} ${href}`);

const hostMove: AcceptanceRunner = {
  id: ROW,
  run: Effect.fn('QD.QD3')(function* preferredHosts(context) {
    const artifacts: Artifact[] = [];
    const checks: Check[] = [];
    const text = yield* publishOwnText(context, 'qd3-stehovani', 'Text, který se stěhuje na jiný host');
    const { deployment, page } = text;
    const hostOf = (language: string) =>
      deployment.fixture.languages.find((entry) => entry.language === language)?.preferredHost ?? '';
    const [czech, slovak] = [hostOf('cs'), hostOf('sk')];
    const former = `https://${czech}${page.path}`;
    const moved = `https://${slovak}${page.path}`;

    const at = Effect.fnUntraced(function* asked(host: string, path: string, note: string) {
      const { artifact, response } = yield* ask(context, ROW, deployment, host, { path }, note);
      artifacts.push(artifact);
      return response;
    });
    const alternate = yield* at(slovak, page.path, 'the Czech address asked on the Slovak host');
    const home = yield* at(czech, '/cs', 'the Czech homepage and its alternates');
    const homes = hrefsOf(home.body);
    checks.push(
      statusIs('the address on the other host', 308, alternate),
      locationIs('the address on the other host', former, alternate),
      check(
        'the homepage names each language on its own preferred host',
        homes.includes(`cs https://${czech}/cs`) && homes.includes(`sk https://${slovak}/sk`),
        `cs https://${czech}/cs, sk https://${slovak}/sk`,
        show(homes),
      ),
    );

    yield* preferHost(context, { fromHost: czech, profileVersion: 1, toHost: slovak });
    const unmoved = yield* at(czech, page.path, 'the address after the preferred host changed');
    checks.push(statusIs('the address the change did not move', 200, unmoved));
    const move = yield* context.operate(MULTI, [
      {
        ...commandScopeOf(deployment),
        expectedRevision: 1,
        host: slovak,
        idempotencyKey: 'qd3:move',
        kind: 'MOVE',
        language: 'cs',
        path: page.path,
        profileVersion: 2,
        target: contentTarget(deployment.client.tenantId, text.contentId, text.useKey),
      },
    ]);
    checks.push(check('the text moves to the new preferred host', move.code === 0, 'exit 0', move.output.slice(-200)));

    const arrived = yield* at(slovak, page.path, 'the text on the host it moved to');
    const left = yield* at(czech, page.path, 'the address it left, still reserved');
    const { canonical } = readPage(arrived.body);
    checks.push(
      statusIs('the moved text', 200, arrived),
      check('the moved text names its new address as canonical', canonical.join(',') === moved, moved, show(canonical)),
      statusIs('the address it left', 308, left),
      locationIs('the address it left', moved, left),
    );

    const consumer = yield* openConsumer(context, ROW, MULTI);
    const linked = yield* consumer.lookup(
      `/contents/${encodeURIComponent(text.useKey)}`,
      { contentId: text.contentId, contentScope: 'TENANT', language: 'cs' },
      'the link of the moved text',
    );
    const entries = yield* consumer.inventory(slovak);
    artifacts.push(linked.artifact);
    const held = entries.map<string>(({ path }) => path);
    checks.push(
      check('the consumer is given the new address', linked.answer.url === moved, moved, linked.answer.url ?? 'none'),
      check('the inventory of the new host holds the address', held.includes(page.path), page.path, show(held)),
    );

    yield* preferHost(context, { fromHost: slovak, profileVersion: 2, toHost: czech });
    return { artifacts, checks };
  }),
};

export const qd3Runners: readonly AcceptanceRunner[] = [hostMove];
