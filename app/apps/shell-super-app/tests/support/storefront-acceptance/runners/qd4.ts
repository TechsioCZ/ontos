import { pageAnswer } from './page-answer.ts';
import { madeBy } from '../callers.ts';
import { Effect } from 'effect';

import { WithdrawPublicationResultSchema } from '../../../../../../verticals/content/shared/action-contracts.ts';
import type { RelayedCall } from '../owner-relay.ts';
import { rawRequest } from '../raw-http.ts';
import type { RawRequest } from '../raw-http.ts';
import { check } from '../scenario.ts';
import type { Artifact, Check } from '../scenario.ts';
import { scopedNoticeTitles, staffWriter } from '../world.ts';
import type { AcceptanceRunner, RunContext } from './context.ts';
import { deploymentOfRun } from './e1-deployment.ts';
import { ask, holdsNone, recordOwnerCall, statusIs } from './observe.ts';

/*
 * QD4: one Content use selected apart for the Tenant, the Channel and each of two storefront applications. What a
 * homepage shows is its own application's notice; the other scopes are read by naming them to the Storefront API, with
 * the credential the deployment itself used.
 */

const ROW = 'QD4';
const MULTI = 'dep-multi';
const PATHS = 'dep-paths';
const SCOPED_READ = '/storefront/v1/contents/shop-notice';

type Scope = keyof typeof scopedNoticeTitles;

const titlesExcept = (own: Scope) =>
  Object.entries(scopedNoticeTitles).flatMap(([scope, title]) => (scope === own ? [] : [title]));
const everyTitle = Object.values(scopedNoticeTitles);

const homepageOf = (context: RunContext, deployment: string, language: 'cs' | 'sk') =>
  Effect.fromNullishOr(
    context.textPages.find(
      (page) => page.deployment === deployment && page.key === 'homepage' && page.language === language,
    ),
  ).pipe(Effect.mapError(() => `${deployment} was given no ${language} homepage`));

/** The read of the scoped use a deployment made for its homepage, as its own client. */
const scopedReadOf = (context: RunContext, deployment: string) => {
  const principal = context.acceptance.clients.find((client) => client.deployment === deployment)?.principalId ?? '';
  return Effect.fromNullishOr(
    context.ownerCalls().findLast((call) => {
      const answer = pageAnswer(call);
      return (
        madeBy(principal, call) &&
        answer?.page.language === 'cs' &&
        answer.page.texts?.some(
          ({ content, contentScope }) => contentScope === 'STOREFRONT' && content.useKey === 'shop-notice',
        ) === true
      );
    }),
  ).pipe(Effect.mapError(() => `${deployment} made no Storefront-scoped read of its homepage use`));
};

/** The deployment's read with some of its query or its credential changed, asked of the edge itself. */
const replayed = (
  call: RelayedCall,
  query: Readonly<Record<string, string>>,
  credential: 'kept' | 'left out' = 'kept',
): RawRequest => {
  const url = new URL(call.request.path, 'https://edge.invalid');
  // Ask the standalone content intent with the same credential, language and market.
  url.pathname = url.pathname.replace(/\/storefront\/v1\/contents$/u, SCOPED_READ);
  const market = url.searchParams.get('marketId');
  url.search = new URLSearchParams({ contentScope: 'STOREFRONT', language: 'cs' }).toString();
  if (market !== null) {
    url.searchParams.set('marketId', market);
  }
  for (const [name, value] of Object.entries(query)) {
    url.searchParams.set(name, value);
  }
  const left = new Set(['connection', 'content-length', 'host', ...(credential === 'kept' ? [] : ['authorization'])]);
  const headers = Object.entries(call.request.headers ?? {}).filter(([name]) => !left.has(name.toLowerCase()));
  return { ...call.request, headers: Object.fromEntries(headers), path: `${url.pathname}${url.search}` };
};

const scopedContent: AcceptanceRunner = {
  id: ROW,
  run: Effect.fn('QD.QD4')(function* exactScopes(context) {
    const artifacts: Artifact[] = [];
    const checks: Check[] = [];

    const homepage = Effect.fnUntraced(function* page(deployment: string, language: 'cs' | 'sk', note: string) {
      const started = yield* deploymentOfRun(context, deployment);
      const { host, path } = yield* homepageOf(context, deployment, language);
      const mark = context.ownerCalls().length;
      const asked = yield* ask(context, ROW, started, host, { path }, note, { language });
      const calls = context.ownerCalls().slice(mark);
      if (asked.response.status === 200) {
        const answer = pageAnswer(calls[0]);
        checks.push(
          check(
            `${note} reads the localized homepage directly`,
            calls.length === 1 &&
              answer?.page.target.kind === 'HOMEPAGE' &&
              answer.query.get('host') === host &&
              answer.address === path &&
              answer.query.get('uses')?.split(',').includes('STOREFRONT:shop-notice') === true &&
              answer.page.language === language,
            'one matching homepage read',
            String(calls.length),
          ),
        );
      }
      artifacts.push(asked.artifact);
      return asked.response;
    });
    for (const [deployment, language, own] of [
      [MULTI, 'cs', 'multi'],
      [MULTI, 'sk', 'multi'],
      [PATHS, 'cs', 'paths'],
    ] as const) {
      const label = `the ${language} homepage of ${deployment}`;
      const response = yield* homepage(deployment, language, label);
      const shown = `${scopedNoticeTitles[own]} (${language})`;
      checks.push(
        statusIs(label, 200, response),
        check(
          `${label} shows the notice of its own application`,
          response.body.includes(shown),
          shown,
          response.body.includes(shown) ? shown : 'absent',
        ),
        holdsNone(label, response, titlesExcept(own)),
      );
    }

    const read = yield* scopedReadOf(context, PATHS);
    artifacts.push(yield* recordOwnerCall(context, ROW, read, 'the Storefront-scoped read of the homepage'));
    const replay = Effect.fnUntraced(function* again(request: RawRequest, note: string) {
      const response = yield* rawRequest(request).pipe(Effect.mapError((error) => error.reason));
      artifacts.push(
        yield* context.recorder.recordRaw(ROW, request, response, {
          caller: 'the runner, with the read a deployment made',
          note,
        }),
      );
      return response;
    });
    for (const [scope, own] of [
      ['TENANT', 'tenant'],
      ['CHANNEL', 'channel'],
      ['STOREFRONT', 'paths'],
    ] as const) {
      const label = `the ${scope} read`;
      const response = yield* replay(replayed(read, { contentScope: scope }), label);
      const shown = scopedNoticeTitles[own];
      checks.push(
        statusIs(label, 200, response),
        check(
          `${label} answers the ${scope} notice`,
          response.body.includes(shown),
          shown,
          response.body.includes(shown) ? shown : 'absent',
        ),
        holdsNone(label, response, titlesExcept(own)),
      );
    }
    const { multi, paths } = context.acceptance.scopedNotices;
    const denials = [
      ['the other application’s text expected of this one', 404, replayed(read, { contentId: multi.contentId })],
      ['the scoped read without a credential', 401, replayed(read, {}, 'left out')],
    ] as const;
    for (const [label, refusal, request] of denials) {
      const response = yield* replay(request, label);
      // A failure of an owner is no refusal: only the answer the contract gives for this one counts.
      checks.push(statusIs(`${label}, refused`, refusal, response), holdsNone(label, response, everyTitle));
    }

    yield* staffWriter(context.acceptance.world, context.acceptance.staffSecret)
      .act(
        'withdraw-publication',
        { contentId: paths.contentId, expectedPublicationVersion: 1, variantId: paths.variantId },
        WithdrawPublicationResultSchema,
      )
      .pipe(Effect.mapError((failure) => failure.reason));
    const revoked = yield* replay(replayed(read, {}), 'the same read after the text was withdrawn');
    const gone = yield* homepage(PATHS, 'cs', 'the homepage after the text was withdrawn');
    const kept = yield* homepage(MULTI, 'cs', 'the other application after that withdrawal');
    checks.push(
      statusIs('the withdrawn scope', 404, revoked),
      holdsNone('the withdrawn scope, with a Tenant and a Channel text beside it', revoked, everyTitle),
      statusIs('the homepage of that application after the withdrawal', 404, gone),
      holdsNone('that homepage', gone, everyTitle),
      statusIs('the other application', 200, kept),
      check(
        'the other application keeps its own notice',
        kept.body.includes(scopedNoticeTitles.multi),
        scopedNoticeTitles.multi,
        kept.body.includes(scopedNoticeTitles.multi) ? scopedNoticeTitles.multi : 'absent',
      ),
    );
    return { artifacts, checks };
  }),
};

export const qd4Runners: readonly AcceptanceRunner[] = [scopedContent];
