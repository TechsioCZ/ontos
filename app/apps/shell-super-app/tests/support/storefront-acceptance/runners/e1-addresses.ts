import { Clock, Effect, Exit, Ref } from 'effect';

import { commandScopeOf, productTarget } from '../addresses.ts';
import type { PublishedPage } from '../addresses.ts';
import { atBarrier } from '../concurrency.ts';
import type { StartedDeployment } from '../deployments.ts';
import { readPage } from '../html.ts';
import { headerValue } from '../raw-http.ts';
import type { RawResponse } from '../raw-http.ts';
import { check } from '../scenario.ts';
import type { Artifact, Check } from '../scenario.ts';
import type { AcceptanceRunner, RunContext } from './context.ts';
import { deploymentOfRun } from './e1-deployment.ts';
import { ask, locationIs, show, statusIs } from './observe.ts';
import { publishedPage } from './published.ts';

/*
 * E1-12 and E1-22: what an operator's address changes leave behind, made through the publication command the operator
 * uses. A former address leads to the current one in one hop, an address never leads anywhere else, and two concurrent
 * changes have one result. E1-12 puts the address it moved back where the run published it; E1-22 cannot, so it moves
 * the address of a Product no other row reads.
 */

const MULTI = 'dep-multi';
const PATHS = 'dep-paths';
/** A host no deployment approves: nothing a request says may make it a destination. */
const ELSEWHERE = 'elsewhere.localhost';

type AddressTarget = ReturnType<typeof productTarget>;

interface Move {
  readonly expectedRevision: number;
  readonly from: string;
  readonly key: string;
  readonly to: string;
}

/** The operator's MOVE of an address, in the outcome words the command logs. */
const move = (
  context: RunContext,
  deployment: StartedDeployment,
  page: Pick<PublishedPage, 'host' | 'language'>,
  target: AddressTarget,
  change: Omit<Move, 'from'>,
) =>
  context.operate(deployment.fixture.id, [
    {
      ...commandScopeOf(deployment),
      host: page.host,
      idempotencyKey: change.key,
      journalRevision: change.expectedRevision,
      kind: 'MOVE',
      language: page.language,
      path: change.to,
      target,
    },
  ]);

/** The operator's ASSIGN of an address to a Product that has none. */
const assign = (
  context: RunContext,
  deployment: StartedDeployment,
  page: Pick<PublishedPage, 'host' | 'language'>,
  { key, path }: { readonly key: string; readonly path: string },
) =>
  context.operate(deployment.fixture.id, [
    {
      ...commandScopeOf(deployment),
      host: page.host,
      idempotencyKey: key,
      kind: 'ASSIGN',
      language: page.language,
      path,
      target: productTarget(deployment.client.tenantId, globalThis.crypto.randomUUID()),
    },
  ]);

const outcomeOf = ({ code, output }: { readonly code: number; readonly output: string }) => {
  if (code === 0) {
    return 'applied';
  }
  if (code === 409 && output.includes('storefront_address_conflict')) {
    return 'storefront_address_conflict';
  }
  if (code === 409 && output.includes('action_request_hash_conflict')) {
    return 'action_request_hash_conflict';
  }
  return `exit ${code}: ${output.slice(-200)}`;
};

const outcomeOfExit = (exit: Exit.Exit<{ readonly code: number; readonly output: string }, unknown>) =>
  Exit.match(exit, { onFailure: () => 'the command did not run', onSuccess: outcomeOf });

const locationOf = (response: RawResponse) => headerValue(response, 'location');

/** That `former` leads permanently to `current` in one hop, and `current` itself is a page. */
const oneHop = Effect.fn('E1.oneHop')(function* oneHopOf(
  context: RunContext,
  row: string,
  deployment: StartedDeployment,
  host: string,
  former: readonly string[],
  current: string,
  when: string,
) {
  const artifacts: Artifact[] = [];
  const checks: Check[] = [];
  const served = yield* ask(context, row, deployment, host, { path: current }, `${when}: the current address`);
  artifacts.push(served.artifact);
  checks.push(statusIs(`${when}: ${current}`, 200, served.response));
  // Each former address redirects independently: no page is rendered, so the redirects may overlap.
  const answers = yield* Effect.forEach(
    former,
    (path) => ask(context, row, deployment, host, { path }, `${when}: a former address`),
    { concurrency: 'unbounded', discard: false },
  );
  for (const [index, moved] of answers.entries()) {
    const path = former[index] ?? '';
    artifacts.push(moved.artifact);
    checks.push(
      statusIs(`${when}: ${path}`, 308, moved.response),
      locationIs(`${when}: ${path}`, `https://${host}${current}`, moved.response),
    );
  }
  return { artifacts, checks };
});

const aliases: AcceptanceRunner = {
  id: 'E1-12',
  run: Effect.fn('E1.E1-12')(function* addressHistory(context) {
    const artifacts: Artifact[] = [];
    const checks: Check[] = [];
    const add = (observed: { readonly artifacts: readonly Artifact[]; readonly checks: readonly Check[] }) => {
      artifacts.push(...observed.artifacts);
      checks.push(...observed.checks);
    };
    const paths = yield* deploymentOfRun(context, PATHS);
    const page = publishedPage(context, PATHS, { language: 'en' });
    const [first, second] = page.formerPaths;
    if (first === undefined || second === undefined) {
      return yield* Effect.fail('the run published no address with two former ones');
    }
    add(yield* oneHop(context, 'E1-12', paths, page.host, [first, second], page.path, 'A to B to C'));

    const campaign = '/en/spring';
    const alternative = {
      ...commandScopeOf(paths),
      host: page.host,
      language: page.language,
      path: campaign,
      target: productTarget(paths.client.tenantId, page.productId),
    };
    for (const [kind, status] of [
      ['TEMPORARY', 307],
      ['RESERVED', 404],
    ] as const) {
      const changed = yield* context.operate(PATHS, [{ ...alternative, idempotencyKey: `alternative:${kind}`, kind }]);
      if (changed.code !== 0) {
        return yield* Effect.fail(`Registry rejected ${kind}: ${changed.code}`);
      }
      const { artifact, response } = yield* ask(
        context,
        'E1-12',
        paths,
        page.host,
        { path: campaign },
        `campaign after ${kind}`,
      );
      artifacts.push(artifact);
      const expected = status === 307 ? `https://${page.host}${page.path}` : undefined;
      checks.push(
        statusIs(kind, status, response),
        check(
          `${kind} has the correct Location`,
          locationOf(response) === expected,
          expected ?? 'none',
          locationOf(response) ?? 'none',
        ),
      );
    }
    const stolen = yield* assign(context, paths, page, { key: 'campaign:collision', path: campaign });
    checks.push(
      check(
        'a retired alternative remains reserved',
        outcomeOf(stolen) === 'storefront_address_conflict',
        'storefront_address_conflict',
        outcomeOf(stolen),
      ),
    );

    // Nothing a request states chooses the destination of a redirect.
    const spoofed = [
      [
        'spoofed forwarding headers',
        { headers: { forwarded: `host=${ELSEWHERE}`, 'x-forwarded-host': ELSEWHERE }, path: first },
      ],
      ['a destination in the query', { path: `${first}?next=https://${ELSEWHERE}/&url=//${ELSEWHERE}` }],
      ['a protocol-relative path', { path: `//${ELSEWHERE}${first}` }],
    ] as const;
    const spoofedAnswers = yield* Effect.forEach(
      spoofed,
      ([label, request]) => ask(context, 'E1-12', paths, page.host, request, `redirect with ${label}`),
      { concurrency: 'unbounded', discard: false },
    );
    for (const [index, { artifact, response }] of spoofedAnswers.entries()) {
      const label = spoofed[index]?.[0] ?? '';
      artifacts.push(artifact);
      const location = locationOf(response);
      checks.push(
        check(
          `${label} opens no redirect`,
          location === undefined || location.startsWith(`https://${page.host}/`),
          `no Location, or one on ${page.host}`,
          location ?? `${response.status} without a Location`,
        ),
      );
    }

    // Each language has its own host: a path asked on the other one leads to its own, or names nothing.
    const multi = yield* deploymentOfRun(context, MULTI);
    const czech = publishedPage(context, MULTI, { language: 'cs' });
    const slovak = publishedPage(context, MULTI, { language: 'sk' });
    const crossedPairs = [
      [czech, slovak],
      [slovak, czech],
    ] as const;
    const crossedAnswers = yield* Effect.forEach(
      crossedPairs,
      ([own, other]) =>
        ask(
          context,
          'E1-12',
          multi,
          other.host,
          { path: own.path },
          'the address of one language on the host of the other',
        ),
      { concurrency: 2, discard: false },
    );
    for (const [index, crossed] of crossedAnswers.entries()) {
      const [own, other] = crossedPairs[index] ?? crossedPairs[0];
      artifacts.push(crossed.artifact);
      const location = locationOf(crossed.response);
      checks.push(
        check(
          `${own.path} on ${other.host} leads to its own host in one hop or names nothing`,
          location === undefined
            ? crossed.response.status === 404
            : location === `https://${own.host}${own.path}` && crossed.response.status === 308,
          `404, or 308 to https://${own.host}${own.path}`,
          `${crossed.response.status} ${location ?? ''}`.trim(),
        ),
      );
    }

    // A collision: neither the current address nor a former one can be given to another Product.
    for (const [label, path] of [
      ['the current address', page.path],
      ['a former address', first],
    ] as const) {
      const taken = yield* assign(context, paths, page, { key: `collision:${label}`, path });
      checks.push(
        check(
          `another Product cannot take ${label}`,
          outcomeOf(taken) === 'storefront_address_conflict',
          'storefront_address_conflict',
          outcomeOf(taken),
        ),
      );
    }
    add(yield* oneHop(context, 'E1-12', paths, page.host, [first, second], page.path, 'after the refused claims'));

    // A cycle: back to the first address. Existing aliases must remain reserved.
    const own = productTarget(paths.client.tenantId, page.productId);
    const back = yield* move(context, paths, page, own, {
      expectedRevision: context.addressRevision(PATHS),
      key: 'cycle:back',
      to: first,
    });
    checks.push(
      check(
        'a move back onto a confirmed alias is refused',
        outcomeOf(back) === 'storefront_address_conflict',
        'storefront_address_conflict',
        outcomeOf(back),
      ),
    );
    add(yield* oneHop(context, 'E1-12', paths, page.host, [first, second], page.path, 'at the end'));
    return { artifacts, checks };
  }),
};

const concurrentChanges: AcceptanceRunner = {
  id: 'E1-22',
  run: Effect.fn('E1.E1-22')(function* racingChanges(context) {
    const artifacts: Artifact[] = [];
    const checks: Check[] = [];
    const paths = yield* deploymentOfRun(context, PATHS);
    // A Product of this row's own: the store never moves an address back, so no other row may read this one.
    const page = publishedPage(context, PATHS, { language: 'cs', state: 'RACED' });
    const target = productTarget(paths.client.tenantId, page.productId);
    const first = yield* ask(context, 'E1-22', paths, page.host, { path: page.path }, 'the address before the race');
    artifacts.push(first.artifact);
    checks.push(statusIs(page.path, 200, first.response));
    const heading = readPage(first.response.body).h1.join(' ');
    const destinations = [`${page.path}-prvni`, `${page.path}-druhy`];
    const written = yield* Ref.make(false);
    const answers: RawResponse[] = [];
    const readTimes: { readonly ended: number; readonly started: number }[] = [];
    const reader = Effect.gen(function* readWhileWriting() {
      // A publication takes seconds, and so can a read that waits for it. Each reader reads once more after the changes,
      // so it also sees what they came to.
      let afterwards = false;
      while (!afterwards && answers.length < 60) {
        afterwards = yield* Ref.get(written);
        const started = yield* Clock.currentTimeMillis;
        const read = yield* ask(context, 'E1-22', paths, page.host, { path: page.path }, 'a read during the changes');
        readTimes.push({ ended: yield* Clock.currentTimeMillis, started });
        artifacts.push(read.artifact);
        answers.push(read.response);
        yield* Effect.sleep(250);
      }
    });
    const expectedRevision = context.addressRevision(PATHS);
    const writers = atBarrier(2, (index) =>
      move(context, paths, page, target, {
        expectedRevision,
        key: `race:move:${index}`,
        to: destinations[index] ?? '',
      }),
    ).pipe(Effect.ensuring(Ref.set(written, true)));
    const timedWriters = Effect.gen(function* timed() {
      const started = yield* Clock.currentTimeMillis;
      const released = yield* writers;
      return { ended: yield* Clock.currentTimeMillis, released, started };
    });
    // Three readers side by side, so that several reads overlap the writes even when each one waits.
    const [writing] = yield* Effect.all([timedWriters, reader, reader, reader], { concurrency: 'unbounded' });
    const { released } = writing;
    const overlapping = readTimes.filter(({ ended, started }) => started < writing.ended && ended > writing.started);
    const outcomes = released.exits.map(outcomeOfExit);
    const winner = destinations[outcomes.indexOf('applied')] ?? page.path;
    checks.push(
      check(
        'of two concurrent moves of one address exactly one is applied, the other is a revision conflict',
        outcomes.toSorted().join(', ') === 'applied, storefront_address_conflict',
        'applied and storefront_address_conflict',
        show(outcomes),
      ),
      check(
        'a read was under way while the changes ran',
        overlapping.length > 0,
        'at least 1 overlapping read',
        `${overlapping.length} of ${readTimes.length}`,
      ),
      check(
        'a reader was answered with the page or with the redirect, not only with unavailability',
        answers.some(({ status }) => status === 200 || status === 308),
        'a 200 or a 308',
        show(answers.map(({ status }) => String(status))),
      ),
    );
    const wrong = answers.filter((response) => {
      if (response.status === 200) {
        return readPage(response.body).h1.join(' ') !== heading;
      }
      if (response.status === 308) {
        return locationOf(response) !== `https://${page.host}${winner}`;
      }
      return response.status !== 503;
    });
    checks.push(
      check(
        'every read was the page, a permanent redirect to the winner, or a retryable unavailability',
        wrong.length === 0,
        'none other',
        show(wrong.map((response) => `${response.status} ${locationOf(response) ?? ''}`.trim())),
      ),
    );
    const moved = yield* ask(context, 'E1-22', paths, page.host, { path: winner }, 'the address that won');
    const loser = destinations.find((path) => path !== winner) ?? '';
    const lost = yield* ask(context, 'E1-22', paths, page.host, { path: loser }, 'the address that lost');
    artifacts.push(moved.artifact, lost.artifact);
    checks.push(statusIs(winner, 200, moved.response), statusIs(loser, 404, lost.response));

    // The request that won, sent again as it was: it is answered as done already and changes nothing.
    const won = destinations.indexOf(winner);
    const change = { expectedRevision, key: `race:move:${won}`, to: winner };
    const again = yield* move(context, paths, page, target, change);
    const original = released.exits[won];
    const replayed =
      original !== undefined && Exit.isSuccess(original) && again.code === 0 && again.output === original.value.output;
    checks.push(
      check(
        'the applied move sent again is answered as already made',
        replayed,
        'REPLAYED',
        replayed ? 'REPLAYED' : outcomeOf(again),
      ),
    );
    // Its key, reused to ask for another destination, is refused; so is a new key that states the revision it replaced.
    const reused = yield* move(context, paths, page, target, { ...change, to: loser });
    const stale = yield* move(context, paths, page, target, {
      expectedRevision,
      key: 'race:move:late',
      to: loser,
    });
    checks.push(
      check(
        'the same key with another destination is refused',
        outcomeOf(reused) === 'action_request_hash_conflict',
        'action_request_hash_conflict',
        outcomeOf(reused),
      ),
      check(
        'a late change at the replaced revision is refused',
        outcomeOf(stale) === 'storefront_address_conflict',
        'storefront_address_conflict',
        outcomeOf(stale),
      ),
    );
    const kept = yield* ask(context, 'E1-22', paths, page.host, { path: winner }, 'the winner after the repeats');
    const unmade = yield* ask(context, 'E1-22', paths, page.host, { path: loser }, 'the loser after the repeats');
    artifacts.push(kept.artifact, unmade.artifact);
    checks.push(
      statusIs(`${winner} after the repeats`, 200, kept.response),
      statusIs(`${loser} after the repeats`, 404, unmade.response),
    );

    // A Product is published under the Product namespace only.
    const contested = '/cs/cs-product/sporny-produkt';
    const claims = yield* atBarrier(2, (index) =>
      assign(context, paths, page, { key: `race:assign:${index}`, path: contested }),
    );
    const claimed = claims.exits.map(outcomeOfExit);
    checks.push(
      check(
        'of two concurrent claims of one path by two Products exactly one is applied',
        claimed.toSorted().join(', ') === 'applied, storefront_address_conflict',
        'applied and storefront_address_conflict',
        show(claimed),
      ),
    );

    const former = yield* ask(context, 'E1-22', paths, page.host, { path: page.path }, 'the address it moved from');
    artifacts.push(former.artifact);
    checks.push(
      statusIs(page.path, 308, former.response),
      locationIs(page.path, `https://${page.host}${winner}`, former.response),
    );
    return { artifacts, checks };
  }),
};

export const e1AddressRunners: readonly AcceptanceRunner[] = [aliases, concurrentChanges];
