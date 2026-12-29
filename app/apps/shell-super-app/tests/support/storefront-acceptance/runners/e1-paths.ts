import { Effect, Option, Schema } from 'effect';

import { during } from '../../commerce-storefront-world.ts';
import type { ShellInterceptor } from '../../commerce-storefront-world.ts';
import type { PublishedPage } from '../addresses.ts';
import type { StartedDeployment } from '../deployments.ts';
import { answeringOwner } from '../faults.ts';
import { readPage } from '../html.ts';
import { headerValue, headerValues } from '../raw-http.ts';
import type { RawRequest, RawResponse } from '../raw-http.ts';
import type { ExchangeMeta } from '../recorder.ts';
import { check } from '../scenario.ts';
import type { Artifact, Check } from '../scenario.ts';
import type { AcceptanceRunner, RunContext } from './context.ts';
import { deploymentOfRun, exchange } from './e1-deployment.ts';
import { ownerName, productsOf, visit, visitWithOwnerName } from './e1-pages.ts';
import { pageAnswer } from './page-answer.ts';
import { publishedPage } from './published.ts';

/*
 * The parts of E1 rows that the published addresses alone decide: which form of a path answers in which language, where
 * a former address leads, and that HEAD and a conditional GET are answered as GET is. Each is a sub-row: the rest of
 * its row needs what the composed world does not produce.
 */

const MULTI = 'dep-multi';
const PATHS = 'dep-paths';
const SINGLE = 'dep-single';
const LANGUAGE_PATHS = 'E1-04.paths';
const FORMER_ADDRESS = 'E1-12.alias';
const SAME_GATE = 'E1-19.guest';
const GUEST_STATUSES = 'E1-13.guest';
/** A request that would be answered 304 by a server that compared validators: any entity tag, and a date ahead. */
const CONDITIONAL = { 'if-modified-since': 'Fri, 01 Jan 2100 00:00:00 GMT', 'if-none-match': '*' } as const;

/** The fault the owner outage cases inject, and where: what each exchange made under it records. */
const CATALOG_OUTAGE = {
  fault: 'the Catalog owner answers 503',
  point: "the Shell interceptor on the Storefront API's relay to the Catalog owner",
} as const;

const statusIs = (label: string, expected: number, { status }: RawResponse) =>
  check(`${label} answers ${expected}`, status === expected, String(expected), String(status));

/** Asks a deployment for a path of one of its hosts, as a first Guest. */
const ask = (
  context: RunContext,
  row: string,
  deployment: StartedDeployment,
  host: string,
  request: Pick<RawRequest, 'headers' | 'method' | 'path'>,
  note: string,
  injection?: ExchangeMeta['injection'],
) => exchange(context, row, deployment, { ...request, host: deployment.hostHeader(host) }, note, { injection });

/** The other spellings of an address that name no page: another language, no language, a language nobody speaks here. */
const otherFormsOf = (
  { language, path }: PublishedPage,
  spoken: StartedDeployment['fixture']['languages'],
): readonly string[] => {
  const unprefixed = path.slice(`/${language}`.length);
  const namespace = `/${language}-product`;
  return [
    ...spoken.filter((entry) => entry.language !== language).map((entry) => `/${entry.language}${unprefixed}`),
    unprefixed,
    `/sk/sk-product${unprefixed.slice(namespace.length)}`,
  ];
};

const languagePaths: AcceptanceRunner = {
  id: LANGUAGE_PATHS,
  run: Effect.fn(`E1.${LANGUAGE_PATHS}`)(function* exactLanguage(context) {
    const localized = Effect.gen(function* localized() {
      const artifacts: Artifact[] = [];
      const checks: Check[] = [];
      const paths = yield* deploymentOfRun(context, PATHS);
      const probed = new Set<string>();
      for (const { language } of paths.fixture.languages) {
        const published = publishedPage(context, PATHS, { language });
        const [served, name] = yield* visitWithOwnerName(
          context,
          LANGUAGE_PATHS,
          paths,
          published,
          `the address of the language ${language}`,
        );
        artifacts.push(served.artifact);
        const facts = readPage(served.response.body);
        const [product] = productsOf(facts);
        checks.push(
          statusIs(published.path, 200, served.response),
          check(`${published.path} states its language`, facts.language === language, language, facts.language),
          check(
            `${published.path} shows the Product in that language`,
            product?.name === name,
            name,
            product?.name ?? 'no Product',
          ),
        );
        // The unprefixed and foreign-language forms are the same address for every language of the Storefront.
        const forms = otherFormsOf(published, paths.fixture.languages).filter((path) => !probed.has(path));
        for (const path of forms) {
          probed.add(path);
        }
        const others = yield* Effect.forEach(
          forms,
          (path) => ask(context, LANGUAGE_PATHS, paths, published.host, { path }, 'another form of the path'),
          { concurrency: 'unbounded', discard: false },
        );
        for (const [index, other] of others.entries()) {
          artifacts.push(other.artifact);
          checks.push(statusIs(forms[index] ?? '', 404, other.response));
        }
      }
      return { artifacts, checks };
    });
    const singleLanguage = Effect.gen(function* singleLanguage() {
      const artifacts: Artifact[] = [];
      const checks: Check[] = [];
      const single = yield* deploymentOfRun(context, SINGLE);
      const only = publishedPage(context, SINGLE);
      const unprefixed = yield* visit(context, LANGUAGE_PATHS, single, only, 'the single language, without a prefix');
      artifacts.push(unprefixed.artifact);
      const { language } = readPage(unprefixed.response.body);
      checks.push(
        statusIs(only.path, 200, unprefixed.response),
        check('the single language states itself', language === only.language, only.language, language),
      );
      const prefixed = `/${only.language}${only.path}`;
      // A redundant prefix of the single language is a spelling of the address, so it is moved to it, not answered.
      const redundant = yield* ask(
        context,
        LANGUAGE_PATHS,
        single,
        only.host,
        { path: prefixed },
        'a redundant prefix',
      );
      artifacts.push(redundant.artifact);
      const location = headerValue(redundant.response, 'location') ?? 'none';
      const destination = `https://${only.host}${only.path}`;
      checks.push(
        statusIs(prefixed, 308, redundant.response),
        check(`${prefixed} leads to the unprefixed address`, location === destination, destination, location),
      );
      return { artifacts, checks };
    });
    const [paths, single] = yield* Effect.all([localized, singleLanguage], { concurrency: 2 });
    return { artifacts: [...paths.artifacts, ...single.artifacts], checks: [...paths.checks, ...single.checks] };
  }),
};

const formerAddress: AcceptanceRunner = {
  id: FORMER_ADDRESS,
  run: Effect.fn(`E1.${FORMER_ADDRESS}`)(function* oneHop(context) {
    const artifacts: Artifact[] = [];
    const checks: Check[] = [];
    const paths = yield* deploymentOfRun(context, PATHS);
    const current = publishedPage(context, PATHS, { language: 'en' });
    const destination = `https://${current.host}${current.path}`;
    checks.push(
      check(
        'the address was moved twice',
        current.formerPaths.length === 2,
        '2 former',
        String(current.formerPaths.length),
      ),
    );
    const redirects = current.formerPaths.flatMap((path) =>
      (['GET', 'HEAD'] as const).map((method) => ({ method, path })),
    );
    const answers = yield* Effect.forEach(
      redirects,
      ({ method, path }) =>
        ask(context, FORMER_ADDRESS, paths, current.host, { method, path }, `${method} of a former address`),
      { concurrency: 'unbounded', discard: false },
    );
    for (const [index, { artifact, response }] of answers.entries()) {
      const { method, path } = redirects[index] ?? { method: 'GET', path: '' };
      artifacts.push(artifact);
      const location = headerValue(response, 'location') ?? 'none';
      checks.push(
        check(
          `${method} ${path} redirects permanently`,
          response.status === 301 || response.status === 308,
          '301 or 308',
          String(response.status),
        ),
        check(
          `${method} ${path} leads to the current address in one hop`,
          location === destination,
          destination,
          location,
        ),
      );
    }
    const served = yield* visit(context, FORMER_ADDRESS, paths, current, 'the current address');
    artifacts.push(served.artifact);
    checks.push(
      statusIs(current.path, 200, served.response),
      check(
        'the current address redirects nowhere',
        headerValues(served.response, 'location').length === 0,
        'no Location',
        headerValue(served.response, 'location') ?? 'no Location',
      ),
    );
    return { artifacts, checks };
  }),
};

/** GET, HEAD and a conditional GET of one address, each checked against the one status the address has. */
const threeWays = Effect.fn('E1.threeWays')(function* threeWays(
  context: RunContext,
  deployment: StartedDeployment,
  { host, path }: Pick<PublishedPage, 'host' | 'path'>,
  expected: number,
  label: string,
  injection?: ExchangeMeta['injection'],
) {
  const requests = [
    ['GET', { path }],
    ['HEAD', { method: 'HEAD', path }],
    ['conditional GET', { headers: CONDITIONAL, path }],
  ] as const;
  // A 200 page is attributed to the one owner call of its render; non-200 answers carry no such claim and may overlap.
  const observed = yield* Effect.forEach(
    requests,
    ([kind, request]) =>
      Effect.gen(function* askOne() {
        const note = `${kind}: ${label}`;
        const { artifact, response } = yield* ask(context, SAME_GATE, deployment, host, request, note, injection);
        const validators = [...headerValues(response, 'etag'), ...headerValues(response, 'last-modified')];
        const found: Check[] = [
          statusIs(`${kind} of ${label}`, expected, response),
          check(
            `${kind} of ${label} is never stored and states no validator`,
            (headerValue(response, 'cache-control') ?? '').includes('no-store') && validators.length === 0,
            'no-store, no validator',
            `${headerValue(response, 'cache-control') ?? 'no cache-control'}, ${validators.length} validators`,
          ),
        ];
        if (kind === 'HEAD') {
          found.push(
            check(`HEAD of ${label} carries no body`, response.body === '', 'empty', `${response.body.length}`),
          );
        }
        return { artifact, checks: found };
      }),
    { concurrency: expected === 200 ? 1 : 'unbounded', discard: false },
  );
  const artifacts = observed.map(({ artifact }) => artifact);
  const checks = observed.flatMap(({ checks: found }) => found);
  return { artifacts, checks };
});

const sameGate: AcceptanceRunner = {
  id: SAME_GATE,
  run: Effect.fn(`E1.${SAME_GATE}`)(function* headAndConditional(context) {
    const deployment = yield* deploymentOfRun(context, MULTI);
    const [first] = deployment.fixture.languages;
    const language = first?.language ?? 'cs';
    const shown = publishedPage(context, MULTI, { language });
    const unknown = { host: shown.host, path: `${shown.path}-neznamy` };
    const cases = [
      ['the published Product', shown, 200],
      ['an address nobody published', unknown, 404],
      ['a hidden Product', publishedPage(context, MULTI, { language, state: 'HIDDEN' }), 404],
      ['a retired address', publishedPage(context, MULTI, { language, state: 'RETIRED' }), 410],
    ] as const;
    const [shownCase, ...otherCases] = cases;
    const shownResult = yield* threeWays(context, deployment, shownCase[1], shownCase[2], shownCase[0]);
    const rest = yield* Effect.forEach(
      otherCases,
      ([label, page, expected]) => threeWays(context, deployment, page, expected, label),
      { concurrency: 'unbounded', discard: false },
    );
    const observed = [shownResult, ...rest];
    const failing = yield* during(
      context.acceptance.world,
      answeringOwner('catalog', 503),
      threeWays(context, deployment, shown, 503, 'the published Product while Catalog answers 503', CATALOG_OUTAGE),
    );
    return {
      artifacts: [...observed, failing].flatMap(({ artifacts }) => artifacts),
      checks: [...observed, failing].flatMap(({ checks }) => checks),
    };
  }),
};

const homepageAnswer = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      address: Schema.Struct({ target: Schema.Struct({ kind: Schema.Literal('HOMEPAGE') }) }),
    }),
  ),
);

const stalledHomepage = Effect.fn('E1.stalledHomepage')(function* stalledHomepage(
  context: RunContext,
  deployment: StartedDeployment,
  shown: PublishedPage,
  query: '' | '?variant=',
) {
  let delayed = false;
  const stall: ShellInterceptor = ({ pathname }, forward) =>
    pathname.endsWith('/reads/storefront-application-hosts')
      ? forward.pipe(
          Effect.tap(
            Effect.fnUntraced(function* delayHome(response) {
              const text = yield* Effect.promise(async () => await response.clone().text());
              if (Option.isSome(homepageAnswer(text))) {
                delayed = true;
                yield* Effect.sleep('12 seconds');
              }
            }),
          ),
        )
      : forward;
  const mark = context.ownerCalls().length;
  const label = `Product ${query || 'without selection'} while the homepage lookup stalls`;
  const { artifact, response } = yield* during(
    context.acceptance.world,
    stall,
    visit(context, GUEST_STATUSES, deployment, { ...shown, path: shown.path + query }, label, {
      fault: 'hold the homepage address past the Product deadline',
      point: 'the Registry response to the optional homepage lookup',
    }),
  );
  const calls = context.ownerCalls().slice(mark);
  const answer = pageAnswer(calls[0]);
  return {
    artifact,
    checks: [
      statusIs(label, query === '' ? 200 : 404, response),
      check(
        `${label} gets one verified Product without a homepage link or redirect`,
        delayed &&
          calls.length === 1 &&
          answer?.page.product?.productId === shown.productId &&
          answer.page.homepage === undefined &&
          headerValues(response, 'location').length === 0,
        'homepage delayed, one product, no link or redirect',
        `delayed ${delayed}, ${calls.length} calls, HTTP ${response.status}`,
      ),
    ],
  };
});

const guestStatuses: AcceptanceRunner = {
  id: GUEST_STATUSES,
  run: Effect.fn(`E1.${GUEST_STATUSES}`)(function* truthfulStatus(context) {
    const artifacts: Artifact[] = [];
    const checks: Check[] = [];
    const deployment = yield* deploymentOfRun(context, MULTI);
    const [first] = deployment.fixture.languages;
    const language = first?.language ?? 'cs';
    const shown = publishedPage(context, MULTI, { language });
    const name = yield* ownerName(context, deployment, shown);
    const unknown = { ...shown, path: `${shown.path}-neznamy` };
    const cases = [
      ['the published Product', shown, 200],
      ['an address nobody published', unknown, 404],
      [
        'the published address of a Product an owner hides',
        publishedPage(context, MULTI, { language, state: 'HIDDEN' }),
        404,
      ],
      ['a retired address', publishedPage(context, MULTI, { language, state: 'RETIRED' }), 410],
    ] as const;
    const [shownCase, ...otherCases] = cases;
    const shownAnswer = yield* visit(context, GUEST_STATUSES, deployment, shownCase[1], shownCase[0]);
    const rest = yield* Effect.forEach(
      otherCases,
      ([label, page]) => visit(context, GUEST_STATUSES, deployment, page, label),
      { concurrency: 'unbounded', discard: false },
    );
    for (const [index, { artifact, response }] of [shownAnswer, ...rest].entries()) {
      const [label, , expected] = cases[index] ?? ['', shown, 0];
      artifacts.push(artifact);
      checks.push(
        check(`${label} answers ${expected}`, response.status === expected, String(expected), String(response.status)),
      );
    }
    for (const query of ['', '?variant='] as const) {
      const stalled = yield* stalledHomepage(context, deployment, shown, query);
      artifacts.push(stalled.artifact);
      checks.push(...stalled.checks);
    }
    const failing = yield* during(
      context.acceptance.world,
      answeringOwner('catalog', 503),
      visit(
        context,
        GUEST_STATUSES,
        deployment,
        shown,
        'the published Product while Catalog answers 503',
        CATALOG_OUTAGE,
      ),
    );
    artifacts.push(failing.artifact);
    const after = yield* visit(
      context,
      GUEST_STATUSES,
      deployment,
      shown,
      'the same address when Catalog answers again',
    );
    artifacts.push(after.artifact);
    checks.push(
      check(
        'an owner failure is 503, never an absence',
        failing.response.status === 503,
        '503',
        String(failing.response.status),
      ),
      check(
        'the unavailability shows nothing of the Product',
        !failing.response.body.includes(name),
        'absent',
        failing.response.body.includes(name) ? 'the name' : 'absent',
      ),
      check(
        'the address answers again after the failure',
        after.response.status === 200,
        '200',
        String(after.response.status),
      ),
    );
    return { artifacts, checks };
  }),
};

export const e1PathRunners: readonly AcceptanceRunner[] = [languagePaths, formerAddress, sameGate, guestStatuses];
