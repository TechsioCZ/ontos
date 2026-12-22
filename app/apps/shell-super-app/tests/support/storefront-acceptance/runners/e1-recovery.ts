import { Effect } from 'effect';

import type { StartedDeployment } from '../deployments.ts';
import { headerValue } from '../raw-http.ts';
import { check } from '../scenario.ts';
import type { Artifact, Check } from '../scenario.ts';
import type { AcceptanceRunner, RunContext } from './context.ts';
import { ownerName } from './e1-pages.ts';
import { holdsNone, locationIs, neverStored, statusIs, threeWays } from './observe.ts';
import { publishedPage } from './published.ts';
import { publishOwnText } from './texts-of-run.ts';

/*
 * E1-17 and E1-21: what a page answers after its text was withdrawn or revised, its Product's VISIBILITY revoked or its
 * address moved. No change signal reaches a deployment in this world, so every one is a lost signal: a page is right
 * only if the deployment asked the owners again, which the recording pass-through shows.
 */

const MULTI = 'dep-multi';
const WITHDRAWN_TITLE = 'Text ke stažení';
const MOVED_TITLE = 'Text ke stěhování';
const FIRST = 'První vydání textu';
const SECOND = 'Druhé vydání textu';
const THIRD = 'Třetí vydání textu';
const FORMER_ADDRESS = 'the former address';

/** What one row observes: each address three ways, the status of each and the words it must and must not show. */
const observer = (context: RunContext, row: string, deployment: StartedDeployment) => {
  const artifacts: Artifact[] = [];
  const checks: Check[] = [];
  const observe = Effect.fn('E1.observeRecovery')(function* observe(
    page: { readonly host: string; readonly path: string },
    label: string,
    expected: number,
    { absent = [], present }: { readonly absent?: readonly string[]; readonly present?: string | undefined },
  ) {
    const mark = context.ownerCalls().length;
    const answers = yield* threeWays(context, row, deployment, page, label, {}, expected !== 200);
    artifacts.push(...answers.artifacts);
    for (const [kind, response] of [
      ['GET', answers.get],
      ['HEAD', answers.head],
      ['conditional GET', answers.conditional],
    ] as const) {
      checks.push(statusIs(`${kind}: ${label}`, expected, response), neverStored(`${kind}: ${label}`, response));
    }
    const read = context.ownerCalls().length - mark;
    checks.push(
      check(`the deployment asked the owners again: ${label}`, read > 0, 'at least one call', `${read} calls`),
      holdsNone(`GET: ${label}`, answers.get, absent),
      holdsNone(`conditional GET: ${label}`, answers.conditional, absent),
    );
    if (present !== undefined) {
      const shown = answers.get.body.includes(present) && answers.conditional.body.includes(present);
      checks.push(check(`GET shows ${present}: ${label}`, shown, present, shown ? present : 'not shown'));
    }
    return answers;
  });
  return { artifacts, checks, observe };
};

const nothingRestored: AcceptanceRunner = {
  id: 'E1-17',
  run: Effect.fn('E1.E1-17')(function* withdrawRevokeMove(context) {
    const withdrawn = yield* publishOwnText(context, 'stahovany', WITHDRAWN_TITLE);
    const { artifacts, checks, observe } = observer(context, 'E1-17', withdrawn.deployment);

    yield* observe(withdrawn.page, 'a published text', 200, { present: WITHDRAWN_TITLE });
    yield* withdrawn.withdraw;
    yield* observe(withdrawn.page, 'the text after its withdrawal', 404, { absent: [WITHDRAWN_TITLE] });

    const moving = yield* publishOwnText(context, 'stehovany', MOVED_TITLE);
    const former = moving.page;
    const current = { host: former.host, path: `${former.path}-jinde` };
    yield* observe(former, 'a text before its address changes', 200, { present: MOVED_TITLE });
    yield* moving.moveTo(current.path);
    const redirected = yield* observe(former, FORMER_ADDRESS, 308, { absent: [MOVED_TITLE] });
    checks.push(locationIs(FORMER_ADDRESS, `https://${current.host}${current.path}`, redirected.get));
    yield* observe(current, 'the current address', 200, { present: MOVED_TITLE });
    yield* moving.withdraw;
    yield* observe(current, 'the current address after the withdrawal', 404, { absent: [MOVED_TITLE] });
    const gone = yield* observe(former, 'the former address after the withdrawal', 404, {
      absent: [MOVED_TITLE],
    });
    checks.push(
      check(
        'the former address of a withdrawn text leads nowhere',
        gone.all.every(({ response }) => headerValue(response, 'location') === undefined),
        'no Location',
        gone.all.map(({ response }) => headerValue(response, 'location') ?? 'none').join(', '),
      ),
    );

    const page = publishedPage(context, MULTI, { language: 'cs', state: 'RECALLABLE' });
    const name = yield* ownerName(context, withdrawn.deployment, page);
    yield* observe(page, 'a visible Product', 200, { present: name });
    yield* context.acceptance.recallable.revoke;
    yield* observe(page, 'the Product after its VISIBILITY was revoked', 404, { absent: [name] });
    return { artifacts, checks };
  }),
};

const lostSignal: AcceptanceRunner = {
  id: 'E1-21',
  run: Effect.fn('E1.E1-21')(function* readAgain(context) {
    const text = yield* publishOwnText(context, 'obnovovany', FIRST);
    const { artifacts, checks, observe } = observer(context, 'E1-21', text.deployment);

    yield* observe(text.page, 'the first publication', 200, { present: FIRST });
    yield* text.publish(SECOND);
    yield* observe(text.page, 'a revision whose signal is lost', 200, {
      absent: [FIRST],
      present: SECOND,
    });
    yield* text.withdraw;
    // Absent for now, never gone for good: nothing attested a retirement.
    yield* observe(text.page, 'a withdrawal whose signal is lost', 404, { absent: [SECOND] });
    yield* text.publish(THIRD);
    yield* observe(text.page, 'the text published again', 200, {
      absent: [SECOND],
      present: THIRD,
    });
    return { artifacts, checks };
  }),
};

export const e1RecoveryRunners: readonly AcceptanceRunner[] = [nothingRestored, lostSignal];
