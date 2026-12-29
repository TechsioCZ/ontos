import { declaredContentIds, relayedContentIds } from './page-answer.ts';
import { Effect, Exit, Option, Schema } from 'effect';

import {
  StorefrontProductsDetailResponseSchema,
  StorefrontProductsListResponseSchema,
} from '../../../../../../packages/commerce-storefront-api-contracts/src/products.ts';
import { during, productRequests } from '../../commerce-storefront-world.ts';
import { atBarrier } from '../concurrency.ts';
import type { StartedDeployment } from '../deployments.ts';
import { answeringOwner, delayedOwner } from '../faults.ts';
import { rawRequest } from '../raw-http.ts';
import { timed } from '../recorder.ts';
import type { Answer } from '../recorder.ts';
import { scanForLeaks } from '../scanners.ts';
import { check } from '../scenario.ts';
import type { Artifact, Check } from '../scenario.ts';
import { named, runCanaries } from './canaries.ts';
import { publishedPage } from './published.ts';
import type { AcceptanceRunner, RunContext } from './context.ts';

/*
 * The harness's own proofs (H-01..H-05): what the composed world can do today, on the apps and owners that exist. They
 * are scenarios like the others, with the same rule: a result stands on the exchanges recorded here, and on checks that
 * state what was expected and what was seen. What a proof does not show is said in its row, not implied by its name.
 */

const MULTI = 'dep-multi';
const SINGLE = 'dep-single';
const LIST_QUERY = 'locale=en&limit=50';
const PRODUCT_LIST = `products?${LIST_QUERY}`;
const CATALOG_SHELL_POINT = 'Shell interceptor, relayed call to catalog';
const CATALOG_OWNER = 'catalog';
const edgeHost = (context: RunContext) => new URL(context.acceptance.world.edgeOrigin).host;

const decodeList = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontProductsListResponseSchema));
const decodeDetail = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontProductsDetailResponseSchema));
const decodeProblem = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ code: Schema.String })));

/** The client of a deployment fixture, as the world seeded it. */
const clientOf = (context: RunContext, deployment: string) =>
  context.acceptance.clients.find((client) => client.deployment === deployment);

const callerOf = (context: RunContext, deployment: string) => {
  const tenant = clientOf(context, deployment)?.tenantId === context.acceptance.otherTenant.tenantId ? 'B' : 'A';
  return `the storefront client of ${deployment} (Tenant ${tenant})`;
};

/** An access token the run obtained: no recorded file or scanned surface may hold it, and the leak scan looks for it. */
export const tokenOf = Effect.fn('Harness.tokenOf')(function* tokenOf(context: RunContext, deployment: string) {
  const client = clientOf(context, deployment);
  if (client === undefined) {
    return yield* Effect.fail(`The world seeded no client for ${deployment}`);
  }
  const token = yield* context.acceptance.world.accessToken(client);
  context.recorder.addSecret(token);
  return token;
});

/** Records one answer of the Storefront API edge, with the time the call took. */
export const recordEdge = Effect.fn('Harness.recordEdge')(function* recordEdge(
  context: RunContext,
  id: string,
  deployment: string,
  path: string,
  note: string,
  answer: Answer,
  injection?: { readonly fault: string; readonly point: string },
) {
  return yield* context.recorder.recordAnswer(
    id,
    {
      host: edgeHost(context),
      method: 'GET',
      path: `/storefront/v1/${path}`,
      port: Number(new URL(context.acceptance.world.edgeOrigin).port),
    },
    answer,
    {
      caller: callerOf(context, deployment),
      declaredBodyIds: declaredContentIds(clientOf(context, deployment)?.tenantId, path, answer.text),
      injection,
      note,
    },
  );
});

/** The Product ids a list answer shows, sorted; none when the body is not a list answer. */
const listedIds = (text: string): readonly string[] =>
  Option.match(decodeList(text), {
    onNone: (): readonly string[] => [],
    onSome: ({ items }) => items.map(({ productId }) => productId).toSorted(),
  });
const show = (values: readonly string[]) => (values.length === 0 ? 'none' : values.join(', '));

const h01: AcceptanceRunner = {
  id: 'H-01',
  run: Effect.fn('Harness.H-01')(function* h01(context) {
    const { acceptance } = context;
    const { hidden, otherTenant, shown, world } = acceptance;
    const artifacts: Artifact[] = [];
    const checks: Check[] = [];
    const own = shown.map(({ productId }) => productId).toSorted();
    const foreignId = otherTenant.product.productId;

    const tenantA = productRequests(world, yield* tokenOf(context, MULTI));
    const listA = yield* timed(tenantA.list(LIST_QUERY));
    artifacts.push(yield* recordEdge(context, 'H-01', MULTI, PRODUCT_LIST, 'Tenant A lists its Products', listA));
    const itemsA = listedIds(listA.text);
    checks.push(
      check('Tenant A list answers', listA.status === 200, '200', String(listA.status)),
      check(
        'Tenant A lists exactly its two allowed Products',
        itemsA.join(',') === own.join(','),
        show(own),
        show(itemsA),
      ),
      check(
        'the DENY Product is not listed to Tenant A',
        !itemsA.includes(hidden.productId),
        'absent',
        show(itemsA.filter((id) => id === hidden.productId)),
      ),
      check(
        'Tenant A does not see the Product of Tenant B',
        !itemsA.includes(foreignId),
        'absent',
        show(itemsA.filter((id) => id === foreignId)),
      ),
    );

    const [first] = shown;
    const detail = yield* timed(tenantA.detail(first.productId));
    artifacts.push(
      yield* recordEdge(
        context,
        'H-01',
        MULTI,
        `products/${first.productId}?locale=en`,
        'Tenant A reads a Product detail',
        detail,
      ),
    );
    const variants = Option.match(decodeDetail(detail.text), {
      onNone: () => 0,
      onSome: ({ variants: found }) => found.length,
    });
    checks.push(
      check('Tenant A detail answers', detail.status === 200, '200', String(detail.status)),
      check('the detail shows the Variants V1 and V2', variants >= 2, 'at least 2 Variants', `${variants} Variant(s)`),
    );

    const tenantB = productRequests(world, yield* tokenOf(context, SINGLE));
    const listB = yield* timed(tenantB.list(LIST_QUERY));
    artifacts.push(yield* recordEdge(context, 'H-01', SINGLE, PRODUCT_LIST, 'Tenant B lists its Products', listB));
    const itemsB = listedIds(listB.text);
    checks.push(
      check(
        'Tenant B list answers',
        listB.status === 200,
        '200',
        `${listB.status} ${listB.status === 200 ? '' : listB.text.slice(0, 120)}`.trim(),
      ),
      check('Tenant B lists exactly its own Product', itemsB.join(',') === foreignId, foreignId, show(itemsB)),
      check(
        'Tenant B sees none of the Products of Tenant A',
        ![...own, hidden.productId].some((id) => itemsB.includes(id)),
        'absent',
        show(itemsB.filter((id) => [...own, hidden.productId].includes(id))),
      ),
    );

    const crossB = yield* timed(tenantB.detail(first.productId));
    artifacts.push(
      yield* recordEdge(
        context,
        'H-01',
        SINGLE,
        `products/${first.productId}?locale=en`,
        'Tenant B asks for a Product of Tenant A by id',
        crossB,
      ),
    );
    const crossA = yield* timed(tenantA.detail(foreignId));
    artifacts.push(
      yield* recordEdge(
        context,
        'H-01',
        MULTI,
        `products/${foreignId}?locale=en`,
        'Tenant A asks for a Product of Tenant B by id',
        crossA,
      ),
    );
    checks.push(
      check('Tenant B is refused a Product of Tenant A by id', crossB.status === 404, '404', String(crossB.status)),
      check('Tenant A is refused a Product of Tenant B by id', crossA.status === 404, '404', String(crossA.status)),
    );
    return { artifacts, checks };
  }),
};

/** The two Categories the world seeded cannot be read back: the Storefront API publishes no Category and no Product carries one. */
const h02: AcceptanceRunner = {
  id: 'H-02',
  run: Effect.fn('Harness.H-02')(function* h02(context) {
    // Different deployments have different owner Principals; requests on the same port stay sequential.
    const observations = yield* Effect.forEach(
      context.deployments,
      Effect.fnUntraced(function* probe(deployment: StartedDeployment) {
        const artifacts: Artifact[] = [];
        const checks: Check[] = [];
        const foreign = context.deployments.find(({ fixture }) => fixture.id !== deployment.fixture.id)?.fixture
          .hosts[0];
        for (const host of deployment.fixture.hosts) {
          const { path } = publishedPage(context, deployment.fixture.id, { host });
          const request = { host: deployment.hostHeader(host), path, port: deployment.port };
          const response = yield* rawRequest(request).pipe(Effect.mapError((error) => error.reason));
          artifacts.push(
            yield* context.recorder.recordRaw('H-02', request, response, {
              caller: 'the harness, with no credential',
              note: `${deployment.fixture.id} answers under its own host ${host}`,
            }),
          );
          checks.push(
            check(
              `${deployment.fixture.id} serves its own host ${host}`,
              response.status === 200,
              '200',
              String(response.status),
            ),
          );
        }
        if (foreign !== undefined) {
          const request = { host: deployment.hostHeader(foreign), path: '/', port: deployment.port };
          const response = yield* rawRequest(request).pipe(Effect.mapError((error) => error.reason));
          artifacts.push(
            yield* context.recorder.recordRaw('H-02', request, response, {
              caller: 'the harness, with no credential',
              note: `${deployment.fixture.id} is asked for ${foreign}, a host of another deployment`,
            }),
          );
          checks.push(
            check(
              `${deployment.fixture.id} refuses ${foreign}, a host its own profile does not approve`,
              response.status === 404,
              '404',
              String(response.status),
            ),
          );
        }
        return { artifacts, checks };
      }),
      { concurrency: 3 },
    );
    const artifacts = observations.flatMap((observed) => observed.artifacts);
    const checks = observations.flatMap((observed) => observed.checks);
    const ports = new Set(context.deployments.map(({ port }) => port));
    checks.push(
      check(
        'every deployment is its own process on its own port',
        ports.size === context.deployments.length,
        `${context.deployments.length} ports`,
        `${ports.size} ports`,
      ),
      check('three deployments are up', context.deployments.length === 3, '3', String(context.deployments.length)),
    );
    return { artifacts, checks };
  }),
};

const FAULT_DELAY_MILLIS = 600;
const OUTAGE_CODE = 'PRODUCT_DATA_UNAVAILABLE';

const h03: AcceptanceRunner = {
  id: 'H-03',
  run: Effect.fn('Harness.H-03')(function* h03(context) {
    const { world } = context.acceptance;
    const artifacts: Artifact[] = [];
    const checks: Check[] = [];
    const requests = productRequests(world, yield* tokenOf(context, MULTI));

    const slow = yield* timed(
      during(world, delayedOwner(CATALOG_OWNER, FAULT_DELAY_MILLIS), requests.list(LIST_QUERY)),
    );
    // The artifact states the time the call took: a reader sees the delay in the record, not in the runner's clock.
    artifacts.push(
      yield* recordEdge(context, 'H-03', MULTI, PRODUCT_LIST, `Catalog answers ${FAULT_DELAY_MILLIS} ms late`, slow, {
        fault: `delay of ${FAULT_DELAY_MILLIS} ms`,
        point: CATALOG_SHELL_POINT,
      }),
    );
    checks.push(
      check('the delayed read still answers', slow.status === 200, '200', String(slow.status)),
      check(
        `the injected delay of ${FAULT_DELAY_MILLIS} ms is in the record`,
        slow.elapsedMillis >= FAULT_DELAY_MILLIS,
        `at least ${FAULT_DELAY_MILLIS} ms`,
        `${slow.elapsedMillis} ms`,
      ),
    );

    const failing = yield* timed(during(world, answeringOwner(CATALOG_OWNER, 503), requests.list(LIST_QUERY)));
    artifacts.push(
      yield* recordEdge(context, 'H-03', MULTI, PRODUCT_LIST, 'Catalog answers 503', failing, {
        fault: 'answer 503',
        point: CATALOG_SHELL_POINT,
      }),
    );
    const code = Option.match(decodeProblem(failing.text), {
      onNone: () => 'no problem body',
      onSome: (problem) => problem.code,
    });
    checks.push(
      check('an owner 503 is a 503 of the edge', failing.status === 503, '503', String(failing.status)),
      check('an owner 503 is the typed outcome', code === OUTAGE_CODE, OUTAGE_CODE, code),
    );

    const after = yield* timed(requests.list(LIST_QUERY));
    artifacts.push(
      yield* recordEdge(context, 'H-03', MULTI, PRODUCT_LIST, 'The same read after the fault is removed', after),
    );
    checks.push(
      check('the read recovers when the fault is removed', after.status === 200, '200', String(after.status)),
    );
    return { artifacts, checks };
  }),
};

const FIRST_VISITS = 8;
const MAX_RELEASE_SPREAD_MILLIS = 500;

const h05: AcceptanceRunner = {
  id: 'H-05',
  run: Effect.fn('Harness.H-05')(function* h05(context) {
    const { world } = context.acceptance;
    const artifacts: Artifact[] = [];
    const checks: Check[] = [];
    const bearer = yield* tokenOf(context, MULTI);
    const released = yield* atBarrier(FIRST_VISITS, () => timed(world.context(bearer)));
    const answers = released.exits.flatMap((exit) => (Exit.isSuccess(exit) ? [exit.value] : []));
    const [first] = answers;
    if (first !== undefined) {
      artifacts.push(
        yield* recordEdge(context, 'H-05', MULTI, 'context', 'One of the barrier-released first visits', first),
      );
    }
    checks.push(
      check(
        'every first visit is answered',
        answers.length === FIRST_VISITS,
        String(FIRST_VISITS),
        String(answers.length),
      ),
      check(
        'the first visits left the barrier together',
        released.spreadMillis <= MAX_RELEASE_SPREAD_MILLIS,
        `within ${MAX_RELEASE_SPREAD_MILLIS} ms`,
        `${released.spreadMillis} ms`,
      ),
      check(
        'every first visit got the same 200 answer',
        answers.every((answer) => answer.status === 200 && answer.text === first?.text),
        'one answer',
        `${new Set(answers.map(({ text }) => text)).size} distinct answer(s)`,
      ),
    );
    return { artifacts, checks };
  }),
};

const h04: AcceptanceRunner = {
  id: 'H-04',
  run: Effect.fn('Harness.H-04')(function* h04(context) {
    const { acceptance, deployments, recorder } = context;
    const checks: Check[] = [];
    const probe = `canary-${globalThis.crypto.randomUUID()}`;

    const canaries = runCanaries(context);
    const probeCanary = named('the canary planted in a request', probe);

    // A canary in a request to a deployment: it must come back in no response, header or line of the deployment's log.
    const artifacts = yield* Effect.forEach(
      deployments,
      Effect.fnUntraced(function* sendProbe(deployment: StartedDeployment) {
        const [host] = deployment.fixture.hosts;
        const request = {
          headers: { cookie: `probe=${probe}`, 'x-probe': probe },
          host: deployment.hostHeader(host ?? 'localhost'),
          path: `/?probe=${probe}`,
          port: deployment.port,
        };
        const response = yield* rawRequest(request).pipe(Effect.mapError((error) => error.reason));
        return yield* recorder.recordRaw('H-04', request, response, {
          caller: 'the harness, with a canary in the URL, a header and a cookie',
          note: `${deployment.fixture.id} receives a canary it must not echo`,
        });
      }),
      { concurrency: 3 },
    );
    const edge = productRequests(acceptance.world, yield* tokenOf(context, MULTI));
    artifacts.push(
      yield* recordEdge(
        context,
        'H-04',
        MULTI,
        PRODUCT_LIST,
        'An edge answer that is scanned for secrets',
        yield* timed(edge.list(LIST_QUERY)),
      ),
    );

    // The scanner's own self-test: a planted canary must be found, or a clean result means nothing.
    const planted = scanForLeaks([{ name: 'self-test', text: `x ${probe} y` }], [probeCanary]);
    checks.push(
      check(
        'scanner self-test: a planted canary is found',
        planted.length === 1,
        '1 finding',
        `${planted.length} finding(s)`,
      ),
    );

    // What an owner answered a deployment with is kept in part beside each page it made: every answer is scanned whole.
    const ownerSide = context.ownerCalls().flatMap((call) => {
      const statedToCaller = relayedContentIds(context, call);
      const name = `owner call ${call.request.method ?? 'GET'} ${call.request.path}`;
      return [
        { name: `${name} request line`, text: call.request.path },
        { name: `${name} body`, statedToCaller, text: call.response.body },
      ];
    });
    const surfaces = [
      ...recorder.surfaces(),
      ...ownerSide,
      ...deployments.map(({ fixture, output }) => ({ name: `${fixture.id} process output`, text: output.all() })),
    ];
    // The probe canary is what this run itself sent: the request side of an exchange holds it by construction, so it is
    // looked for only in what came back (bodies and response headers) and in the deployment logs.
    const cameBack = surfaces.filter(({ name }) => /(?:body|response headers|process output)$/u.test(name));
    const found = [
      ...scanForLeaks(surfaces, canaries),
      ...scanForLeaks(cameBack, [probeCanary], { tokenPatterns: false }),
    ];
    checks.push(
      check(
        'texts a visitor or a log could show were scanned',
        surfaces.length > 0,
        'some',
        `${surfaces.length} (${deployments.length} of them deployment logs)`,
      ),
      check(
        'no secret, token or id of the run is in any recorded exchange, request line or deployment log',
        found.length === 0,
        'none',
        show(found.map(({ label, surface }) => `${label} in ${surface}`)),
      ),
    );
    return { artifacts, checks };
  }),
};

/** The order is the run order: H-04 scans every exchange recorded before it, so it runs last. */
export const harnessRunners: readonly AcceptanceRunner[] = [h01, h02, h03, h05, h04];
