import { STOREFRONT_SERVER_ONLY_MARKER } from '@app/storefront-foundation/d24';
import {
  STOREFRONT_CLIENT_ID_ENV,
  STOREFRONT_CLIENT_SECRET_ENV,
  STOREFRONT_DEPLOYMENT_PROFILE_ENV,
} from '@app/storefront-foundation/host';
import { Effect } from 'effect';

import { BUILD_CLIENT_ID, BUILD_CLIENT_SECRET } from '../deployments.ts';
import type { StartedDeployment } from '../deployments.ts';
import { rawRequest } from '../raw-http.ts';
import type { RawRequest, RawResponse } from '../raw-http.ts';
import type { ExchangeMeta } from '../recorder.ts';
import { sha256OfBytes } from '../digest.ts';
import { scanForLeaks } from '../scanners.ts';
import { check } from '../scenario.ts';
import type { Artifact, Check } from '../scenario.ts';
import { named, runCanaries } from './canaries.ts';
import { publishedPage } from './published.ts';
import type { AcceptanceRunner, RunContext } from './context.ts';

/*
 * The E1 rows a deployment answers without reading a page: the client files a browser fetches and the refusal of a host
 * it does not approve. The rows about pages are in `e1-pages.ts`.
 */

const BUNDLE_ROW = 'E1-02.bundle';
/** What only a development build of the client holds: a scan of it says nothing about what a deployment ships. */
const DEVELOPMENT_BUILD = /react(?:-dom)?(?:-client|-jsx-runtime)?\.development\.js/u;
const REFUSAL_ROW = 'E1-03.refusal';

/** Everything of an answer a visitor can read, as the text a leak scan looks through. */
const answerText = ({ body, headers }: RawResponse) => [...headers.map((header) => header.join(': ')), body].join('\n');
const show = (values: readonly string[]) => (values.length === 0 ? 'none' : [...new Set(values)].join(', '));

export const deploymentOfRun = (context: RunContext, id: string) =>
  Effect.fromNullishOr(context.deployments.find(({ fixture }) => fixture.id === id)).pipe(
    Effect.mapError(() => `the run started no ${id} deployment`),
  );

/** One anonymous exchange with a deployment, recorded as it was sent and answered. */
export const exchange = Effect.fn('E1.exchange')(function* exchange(
  context: RunContext,
  id: string,
  deployment: StartedDeployment,
  request: Omit<RawRequest, 'port'>,
  note: string,
  asked: Partial<Pick<ExchangeMeta, 'caller'>> & Pick<ExchangeMeta, 'injection' | 'language' | 'statedToCaller'> = {},
) {
  const sent = { ...request, port: deployment.port };
  const response = yield* rawRequest(sent).pipe(Effect.mapError((error) => error.reason));
  const artifact = yield* context.recorder.recordRaw(id, sent, response, {
    caller: 'a first Guest: no account, cookie or credential',
    ...asked,
    note,
  });
  return { artifact, response } as const;
});

/** The names and wire words of the server's confidential path, and the values the build itself was given. */
const serverOnly = [
  named('the client id variable name', STOREFRONT_CLIENT_ID_ENV),
  named('the client secret variable name', STOREFRONT_CLIENT_SECRET_ENV),
  named('the deployment profile variable name', STOREFRONT_DEPLOYMENT_PROFILE_ENV),
  named('the server-only module marker', STOREFRONT_SERVER_ONLY_MARKER),
  named('the client credentials grant', 'client_credentials'),
  named('the token endpoint path', '/auth/oauth2/token'),
  named('the client id the build was given', BUILD_CLIENT_ID),
  named('the client secret the build was given', BUILD_CLIENT_SECRET),
];

const bundle: AcceptanceRunner = {
  id: BUNDLE_ROW,
  run: Effect.fn('E1.E1-02.bundle')(function* clientFiles(context) {
    const artifacts: Artifact[] = [];
    const checks: Check[] = [];
    const served: { readonly name: string; readonly text: string }[] = [];
    const refused: string[] = [];
    const altered: string[] = [];
    for (const deployment of context.deployments) {
      const [approved] = deployment.fixture.hosts;
      for (const path of context.clientFiles) {
        const { artifact, response } = yield* exchange(
          context,
          BUNDLE_ROW,
          deployment,
          { host: deployment.hostHeader(approved ?? ''), path },
          `${deployment.fixture.id} serves a built client file`,
        );
        artifacts.push(artifact);
        served.push({
          name: `${deployment.fixture.id} ${path}`,
          text: answerText(response),
        });
        if (response.status !== 200) {
          refused.push(`${deployment.fixture.id} ${path} ${response.status}`);
        }
        if ((yield* sha256OfBytes(response.bytes)) !== context.clientDigests.get(path)) {
          altered.push(`${deployment.fixture.id} ${path}`);
        }
      }
    }
    const found = scanForLeaks(served, [...runCanaries(context), ...serverOnly]);
    const scripts = context.clientFiles.filter((path) => path.endsWith('.js'));
    const development = served.filter(({ text }) => DEVELOPMENT_BUILD.test(text)).map(({ name }) => name);
    checks.push(
      check('the build has client scripts to serve', scripts.length > 0, 'some', String(scripts.length)),
      check('the served files are a release build', development.length === 0, 'none of development', show(development)),
      check(
        'every built client file is served by every deployment',
        refused.length === 0,
        'none refused',
        show(refused),
      ),
      check('the bytes served are the bytes of the built files', altered.length === 0, 'none altered', show(altered)),
      check(
        'no served client file holds a credential, token, id or server-only name of the run',
        found.length === 0,
        'none',
        show(found.map(({ label, surface }) => `${label} in ${surface}`)),
      ),
    );
    return { artifacts, checks };
  }),
};

const refusal: AcceptanceRunner = {
  id: REFUSAL_ROW,
  run: Effect.fn('E1.E1-03.refusal')(function* hostRefusal(context) {
    const artifacts: Artifact[] = [];
    const checks: Check[] = [];
    const answers: { readonly body: string; readonly label: string; readonly status: number }[] = [];
    const surfaces: { readonly name: string; readonly text: string }[] = [];
    // The id is made up: a real Tenant id in a request line would be a finding of the run's own leak scan (H-04).
    const claimedTenant = globalThis.crypto.randomUUID();
    const planned: {
      readonly deployment: StartedDeployment;
      readonly label: string;
      readonly request: Omit<RawRequest, 'port'>;
    }[] = [];
    for (const deployment of context.deployments) {
      const claims = new URLSearchParams({
        storefrontAppId: deployment.fixture.appId,
        tenantId: claimedTenant,
      }).toString();
      const [approved] = deployment.fixture.hosts;
      const own = deployment.hostHeader(approved ?? '');
      const stranger = deployment.hostHeader(`unknown-${deployment.fixture.id}.localhost`);
      const foreign = context.deployments
        .filter(({ fixture }) => fixture.id !== deployment.fixture.id)
        .flatMap(({ fixture }) => fixture.hosts.map((host) => deployment.hostHeader(host)));
      const spoofed = { forwarded: `host=${own};proto=https`, 'x-forwarded-host': own };
      const attempts: readonly (readonly [string, Omit<RawRequest, 'port'>])[] = [
        ['an unapproved port on the approved host', { host: `${own}:8443`, path: '/' }],
        ['an unknown host', { host: stranger, path: '/' }],
        [
          'an unknown host with forwarding headers naming an approved one',
          { headers: spoofed, host: stranger, path: '/' },
        ],
        [
          'an unknown host with Tenant and application claims',
          { host: stranger, path: `/tenants/${claimedTenant}?${claims}` },
        ],
        ...foreign.map((host): readonly [string, Omit<RawRequest, 'port'>] => [
          `a host of another deployment (${host.split(':')[0] ?? host})`,
          { headers: spoofed, host, path: `/?${claims}` },
        ]),
      ];
      for (const [label, request] of attempts) {
        planned.push({ deployment, label, request });
      }
    }
    // A refusal by host admission makes no owner call and reads no page: every refusal is independent.
    const refused = yield* Effect.forEach(
      planned,
      ({ deployment, label, request }) =>
        exchange(context, REFUSAL_ROW, deployment, request, `${deployment.fixture.id} is asked with ${label}`),
      { concurrency: 'unbounded', discard: false },
    );
    for (const [index, { artifact, response }] of refused.entries()) {
      const item = planned[index];
      if (item === undefined) {
        continue;
      }
      const name = `${item.deployment.fixture.id}: ${item.label}`;
      artifacts.push(artifact);
      answers.push({ body: response.body, label: name, status: response.status });
      surfaces.push({ name, text: answerText(response) });
    }
    // Each control reads a page of its own deployment, so each is attributed to that deployment's one owner call.
    const controls = yield* Effect.forEach(
      context.deployments,
      (deployment) =>
        Effect.gen(function* control() {
          const [approved] = deployment.fixture.hosts;
          const own = deployment.hostHeader(approved ?? '');
          const { artifact, response } = yield* exchange(
            context,
            REFUSAL_ROW,
            deployment,
            { host: own, path: publishedPage(context, deployment.fixture.id).path },
            `control: ${deployment.fixture.id} under its own host is not refused`,
          );
          return { artifact, deployment, response };
        }),
      { concurrency: 'unbounded', discard: false },
    );
    for (const { artifact, deployment, response: control } of controls) {
      artifacts.push(artifact);
      checks.push(
        check(
          `control: ${deployment.fixture.id} does not refuse its own host`,
          control.status === 200,
          '200',
          String(control.status),
        ),
      );
    }
    const admitted = answers.filter(({ status }) => status !== 404);
    const found = scanForLeaks(surfaces, runCanaries(context));
    checks.push(
      check(
        'every unapproved, spoofed or foreign host is refused',
        admitted.length === 0,
        '404',
        show(admitted.map(({ label, status }) => `${label} ${status}`)),
      ),
      check(
        'every refusal is the same bytes, so none tells what exists',
        new Set(answers.map(({ body }) => body)).size === 1,
        'one body',
        `${new Set(answers.map(({ body }) => body)).size} bodies`,
      ),
      check(
        'no refusal holds a credential, token or id of the run',
        found.length === 0,
        'none',
        show(found.map(({ label, surface }) => `${label} in ${surface}`)),
      ),
    );
    return { artifacts, checks };
  }),
};

export const e1DeploymentRunners: readonly AcceptanceRunner[] = [bundle, refusal];
