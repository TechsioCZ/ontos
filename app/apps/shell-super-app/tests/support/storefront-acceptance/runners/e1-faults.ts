import { Clock, Effect } from 'effect';

import { during } from '../../commerce-storefront-world.ts';
import type { ShellInterceptor } from '../../commerce-storefront-world.ts';
import type { StartedDeployment } from '../deployments.ts';
import { articleTexts } from '../content-documents.ts';
import { answeringOwner, delayedOwner, slowedOwner } from '../faults.ts';
import { headerValue } from '../raw-http.ts';
import type { RawResponse } from '../raw-http.ts';
import { check } from '../scenario.ts';
import type { Artifact, Check } from '../scenario.ts';
import type { AcceptanceRunner, RunContext } from './context.ts';
import { textPageOf } from './e1-content.ts';
import { deploymentOfRun } from './e1-deployment.ts';
import { ownerName } from './e1-pages.ts';
import { ask, holdsNone, recordOwnerCall, show, statusIs } from './observe.ts';
import { publishedPage } from './published.ts';

/*
 * E1-14, E1-18 and E1-20: what a page answers while an owner answers badly, late or not at all. The fault is injected at
 * the Shell's relay to the Catalog owner, so the Storefront API and the deployment meet it as they would in service.
 */

const MULTI = 'dep-multi';
const PATHS = 'dep-paths';
const AFTER_FAULTS = 'after the faults';
const SLOW_FAILURE = 'a slow failure';
const RELAY = 'the Shell interceptor on the relay to the owner the fault names';
/** Added to every Catalog call: a page makes many in turn (18 for a Product) and gives its mandatory reads 8 s. */
const DELAY_MILLIS = 100;
/** Longer than the 8 s a page gives its mandatory reads. */
const PAST_DEADLINE_MILLIS = 15_000;
const CALL_TIMEOUT_MILLIS = 90_000;
/** A log line is written just after the answer it is about. */
const LOG_SETTLE_MILLIS = 750;

const shownPage = (context: RunContext) => publishedPage(context, MULTI, { language: 'cs' });

/** What a page under a fault must never carry: the Product's name, its ids or the Tenant's. */
const protectedWords = (context: RunContext, deployment: StartedDeployment, name: string): readonly string[] => {
  const [shown] = context.acceptance.shown;
  return [name, shown.productId, ...shown.variantIds, deployment.client.tenantId];
};

/** One request of the shown Product while a fault is installed, with what the deployment logged meanwhile. */
const underFault = Effect.fn('E1.underFault')(function* faulted(
  context: RunContext,
  row: string,
  deployment: StartedDeployment,
  interceptor: ShellInterceptor,
  fault: string,
  { host, path }: { readonly host: string; readonly path: string },
  /** Rows that read the deployment log wait only until the line they judge has arrived. */
  until?: (logged: string) => boolean,
) {
  const mark = deployment.output.all().length;
  const answered = yield* during(
    context.acceptance.world,
    interceptor,
    ask(context, row, deployment, host, { path, timeoutMillis: CALL_TIMEOUT_MILLIS }, fault, {
      injection: { fault, point: RELAY },
    }),
  );
  if (until !== undefined) {
    const deadline = (yield* Clock.currentTimeMillis) + LOG_SETTLE_MILLIS;
    while (!until(deployment.output.all().slice(mark)) && (yield* Clock.currentTimeMillis) < deadline) {
      yield* Effect.sleep(10);
    }
  }
  return { ...answered, logged: deployment.output.all().slice(mark) };
});

/** The failure classes and owner codes a stretch of a deployment's log names. */
const reasonsOf = (logged: string) => [
  ...new Set(
    [...logged.matchAll(/\b(?:failure|ownerCode|reason)["']?\s*[:=]\s*["']?(?<reason>[A-Za-z_][\w.]*)/gu)].map(
      (found) => found.groups?.['reason'] ?? '',
    ),
  ),
];

const typedFailures: AcceptanceRunner = {
  id: 'E1-14',
  run: Effect.fn('E1.E1-14')(function* ownerFailures(context) {
    const artifacts: Artifact[] = [];
    const checks: Check[] = [];
    const deployment = yield* deploymentOfRun(context, MULTI);
    const page = shownPage(context);
    const words = protectedWords(context, deployment, yield* ownerName(context, deployment, page));
    const text = yield* textPageOf(context, 'article', 'cs');
    /*
     * What the deployment must be told and must log for each fault. The Storefront API verifies a Product through the
     * Assortment owner, which reads Catalog and answers one code for every failure of that read, unverified: the
     * application cannot tell a conflict of Catalog from an outage of it, and logs it as INDETERMINATE, never as
     * unavailable. Its visibility contract declares no rate limit, so no other refusal of it is asked for here.
     */
    const unverified = ['ASSORTMENT_VERIFICATION_UNAVAILABLE', 'OWNER_INDETERMINATE'] as const;
    const faults = [
      {
        fault: 'the Catalog owner answers 503 (unavailable)',
        interceptor: answeringOwner('catalog', 503),
        reasons: unverified,
        status: 503,
      },
      {
        fault: 'the Catalog owner answers 409 (conflict)',
        interceptor: answeringOwner('catalog', 409, '{"code":"REVISION_CONFLICT"}'),
        reasons: unverified,
        status: 503,
      },
      {
        fault: 'the Catalog owner answers 200 with no readable body (indeterminate)',
        interceptor: answeringOwner('catalog', 200, '{'),
        reasons: unverified,
        status: 503,
      },
      {
        fault: 'the Catalog owner answers 429 (rate limited)',
        interceptor: answeringOwner('catalog', 429),
        reasons: unverified,
        status: 503,
      },
      {
        asked: text,
        fault: 'the Content owner answers 503 (unavailable)',
        interceptor: answeringOwner('content', 503),
        reasons: ['CONTENT_UNAVAILABLE', 'OWNER_UNAVAILABLE'],
        status: 503,
      },
    ] as const;
    const statuses: number[] = [];
    const reasons: string[] = [];
    for (const faulted of faults) {
      const { fault, interceptor, reasons: expected, status } = faulted;
      const asked = 'asked' in faulted ? faulted.asked : page;
      const { artifact, logged, response } = yield* underFault(
        context,
        'E1-14',
        deployment,
        interceptor,
        fault,
        asked,
        (settled) =>
          reasonsOf(settled)
            .toSorted((left, right) => left.localeCompare(right))
            .join(', ') === expected.join(', '),
      );
      artifacts.push(artifact);
      statuses.push(response.status);
      const named = reasonsOf(logged).toSorted((left, right) => left.localeCompare(right));
      reasons.push(named.join('+'));
      checks.push(
        statusIs(`${fault}: a public-safe failure`, status, response),
        holdsNone(`${fault}: the answer`, response, [...words, articleTexts.title]),
        check(
          `${fault}: the deployment logs that typed reason`,
          named.join(', ') === expected.join(', '),
          expected.join(', '),
          show(named),
        ),
      );
    }
    // An absence an owner decided is answered as one, not as an outage.
    const unknown = yield* ask(
      context,
      'E1-14',
      deployment,
      page.host,
      { path: `${page.path}-neexistuje` },
      'an address no owner published',
    );
    artifacts.push(unknown.artifact);
    checks.push(
      statusIs('an address no owner published', 404, unknown.response),
      check(
        'a failed owner is not told as an absent address, and different owners keep different reasons',
        !statuses.includes(unknown.response.status) && new Set(reasons).size > 1,
        'no fault answered as the absent address; different reasons',
        `${show(statuses.map(String))} against ${unknown.response.status}; ${show(reasons)}`,
      ),
    );
    const after = yield* ask(context, 'E1-14', deployment, page.host, { path: page.path }, AFTER_FAULTS);
    artifacts.push(after.artifact);
    checks.push(statusIs(`the page ${AFTER_FAULTS}`, 200, after.response));
    return { artifacts, checks };
  }),
};

const repeatable: AcceptanceRunner = {
  id: 'E1-18',
  run: Effect.fn('E1.E1-18')(function* sameResultTwice(context) {
    const artifacts: Artifact[] = [];
    const checks: Check[] = [];
    const deployment = yield* deploymentOfRun(context, MULTI);
    const page = shownPage(context);
    const fault = 'the Catalog owner answers 503';
    const answers: RawResponse[] = [];
    for (const run of ['first', 'second']) {
      const mark = context.ownerCalls().length;
      const { artifact, response } = yield* underFault(
        context,
        'E1-18',
        deployment,
        answeringOwner('catalog', 503),
        fault,
        page,
      );
      artifacts.push(artifact);
      answers.push(response);
      const failed = context
        .ownerCalls()
        .slice(mark)
        .find(({ response: answered }) => answered.status >= 500);
      if (failed !== undefined) {
        artifacts.push(
          yield* recordOwnerCall(context, 'E1-18', failed, `${run} run: what the Storefront API answered`),
        );
      }
      checks.push(
        statusIs(`${run} run`, 503, response),
        check(
          `${run} run: the Storefront API itself answered the deployment with a failure`,
          failed !== undefined,
          'a 5xx answer',
          failed === undefined ? 'none' : String(failed.response.status),
        ),
      );
    }
    const [first, second] = answers;
    checks.push(
      check(
        'the two runs answer the same',
        first?.status === second?.status && first?.body === second?.body,
        'the same status and bytes',
        `${first?.status} (${first?.bytes.length} bytes) and ${second?.status} (${second?.bytes.length} bytes)`,
      ),
    );
    const after = yield* ask(context, 'E1-18', deployment, page.host, { path: page.path }, 'without the fault');
    artifacts.push(after.artifact);
    checks.push(statusIs('the same path without the fault', 200, after.response));
    return { artifacts, checks };
  }),
};

/** One request while every call of the Catalog owner is slow, and when each of those calls was answered. */
const whileSlow = Effect.fn('E1.whileSlow')(function* slowed<Value, Failure, Requirements>(
  answer: (interceptor: ShellInterceptor) => Effect.Effect<Value, Failure, Requirements>,
  failing?: ShellInterceptor,
) {
  const answeredAt: number[] = [];
  const slow = slowedOwner('catalog', DELAY_MILLIS, (at) => {
    answeredAt.push(at);
  });
  const askedAt = yield* Clock.currentTimeMillis;
  const value = yield* answer(failing === undefined ? slow : (call, forward) => slow(call, failing(call, forward)));
  return { answeredAt, askedAt, value };
});

/** Whether the first status and byte of an answer came only after the last owner call it waited for. */
const notBefore = (
  label: string,
  { answeredAt, askedAt }: { readonly answeredAt: readonly number[]; readonly askedAt: number },
  { firstByteAtMs, headersAtMs }: RawResponse,
): Check => {
  const lastOwner = answeredAt.length === 0 ? Number.POSITIVE_INFINITY : Math.max(...answeredAt) - askedAt;
  const headersAt = headersAtMs ?? 0;
  return check(
    `${label}: no status, header or byte before the owner answered`,
    answeredAt.length > 0 && headersAt >= lastOwner && firstByteAtMs >= lastOwner,
    'headers and body after the last owner answer',
    `${answeredAt.length} owner calls, the last answered after ${Math.round(lastOwner)} ms; headers after ${Math.round(headersAt)} ms, body after ${Math.round(firstByteAtMs)} ms`,
  );
};

const checksFirst: AcceptanceRunner = {
  id: 'E1-20',
  run: Effect.fn('E1.E1-20')(function* slowOwner(context) {
    const artifacts: Artifact[] = [];
    const checks: Check[] = [];
    const deployment = yield* deploymentOfRun(context, MULTI);
    const page = shownPage(context);
    const name = yield* ownerName(context, deployment, page);
    const words = protectedWords(context, deployment, name);

    const slow = yield* whileSlow((interceptor) =>
      underFault(
        context,
        'E1-20',
        deployment,
        interceptor,
        `every Catalog owner call takes ${DELAY_MILLIS} ms longer`,
        page,
      ),
    );
    artifacts.push(slow.value.artifact);
    checks.push(
      statusIs('a slow owner', 200, slow.value.response),
      notBefore('a slow owner', slow, slow.value.response),
    );

    const slowFailure = yield* whileSlow(
      (interceptor) =>
        underFault(
          context,
          'E1-20',
          deployment,
          interceptor,
          `the Catalog owner answers 503 after ${DELAY_MILLIS} ms`,
          page,
        ),
      answeringOwner('catalog', 503),
    );
    artifacts.push(slowFailure.value.artifact);
    checks.push(
      statusIs(SLOW_FAILURE, 503, slowFailure.value.response),
      notBefore(SLOW_FAILURE, slowFailure, slowFailure.value.response),
      holdsNone(SLOW_FAILURE, slowFailure.value.response, words),
    );

    const beyond = yield* underFault(
      context,
      'E1-20',
      deployment,
      delayedOwner('catalog', PAST_DEADLINE_MILLIS),
      `the Catalog owner answers after ${PAST_DEADLINE_MILLIS} ms, past the page's deadline`,
      page,
    );
    artifacts.push(beyond.artifact);
    checks.push(
      statusIs('an owner past the deadline', 503, beyond.response),
      holdsNone('an owner past the deadline', beyond.response, words),
    );

    // A Location is a disclosure too: a former address does not redirect before the owner answered.
    const paths = yield* deploymentOfRun(context, PATHS);
    const moved = publishedPage(context, PATHS, { language: 'en' });
    const [former] = moved.formerPaths;
    const redirect = yield* whileSlow((interceptor) =>
      during(
        context.acceptance.world,
        interceptor,
        ask(
          context,
          'E1-20',
          paths,
          moved.host,
          { path: former ?? '', timeoutMillis: CALL_TIMEOUT_MILLIS },
          'a former address while the Catalog owner is slow',
          { injection: { fault: `every Catalog owner call takes ${DELAY_MILLIS} ms longer`, point: RELAY } },
        ),
      ),
    );
    artifacts.push(redirect.value.artifact);
    checks.push(
      statusIs('a former address of a slow owner', 308, redirect.value.response),
      check(
        'the former address names where it leads',
        headerValue(redirect.value.response, 'location') !== undefined,
        'a Location',
        headerValue(redirect.value.response, 'location') ?? 'none',
      ),
      notBefore('a former address of a slow owner', redirect, redirect.value.response),
    );
    return { artifacts, checks };
  }),
};

export const e1FaultRunners: readonly AcceptanceRunner[] = [typedFailures, repeatable, checksFirst];
