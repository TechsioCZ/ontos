import { pageAnswer } from './page-answer.ts';
import { Effect } from 'effect';

import { articleTexts, externalGuide, hostileTexts } from '../content-documents.ts';
import { readPage } from '../html.ts';
import { inspectInjection, xssPayloads } from '../scanners.ts';
import { check } from '../scenario.ts';
import { staffWriter } from '../world.ts';
import {
  CreateContentResultSchema,
  CreateVariantResultSchema,
  SaveRevisionResultSchema,
} from '../../../../../../verticals/content/shared/action-contracts.ts';
import { browserTests } from './browser-tests.ts';
import type { AcceptanceRunner, RunContext } from './context.ts';
import { deploymentOfRun } from './e1-deployment.ts';
import { ask, recordOwnerCall, show, statusIs } from './observe.ts';

/*
 * The E1 rows a real browser answers. The browser tests run before the runners, over the same deployments; a row cites
 * the trace of each of its tests and passes only if every one passed. What the server did meanwhile is read from the
 * recording pass-through, and what it sent from a request of the harness's own.
 */

const MULTI = 'dep-multi';

const ownBff: AcceptanceRunner = {
  id: 'E1-02',
  run: Effect.fn('E1.E1-02')(function* browserThroughOwnBff(context) {
    const { artifacts, checks } = yield* browserTests(context, 'E1-02');
    const [shown] = context.acceptance.shown;
    const detail = context
      .browserCalls()
      .filter((call) => pageAnswer(call)?.page.product?.productId === shown.productId);
    const [first] = detail;
    if (first !== undefined) {
      artifacts.push(
        yield* recordOwnerCall(
          context,
          'E1-02',
          first,
          'the Product read a deployment made while the browser asked it',
        ),
      );
    }
    checks.push(
      check(
        'the deployment read the Product from the Storefront API under a bearer token',
        detail.length > 0 &&
          detail.every(({ request }) => (request.headers?.['authorization'] ?? '').startsWith('Bearer ')),
        'at least one read, each with a bearer token',
        `${detail.length} reads`,
      ),
    );
    return { artifacts, checks };
  }),
};

const firstHtml: AcceptanceRunner = {
  id: 'E1-08',
  run: (context) => browserTests(context, 'E1-08'),
};

const linkDocument = (url: string) => ({
  blocks: [
    {
      blockId: 'intro',
      spans: [{ link: { target: { type: 'external', url }, text: 'x' }, type: 'link' }],
      type: 'paragraph',
    },
  ],
  title: 'x',
});

/**
 * What Content's own `save-revision` answers a link to a script URL, on a text nothing selects, and then an `https` one
 * on the same Variant: the second being saved shows the address alone was refused.
 */
const scriptLinkSaves = Effect.fn('E1.scriptLinkSaves')(function* saves(context: RunContext) {
  const { staffSecret, world } = context.acceptance;
  const { act } = staffWriter(world, staffSecret);
  const refusedBy = Effect.mapError(({ reason }: { readonly reason: string }) => reason);
  const { contentId } = yield* act(
    'create-content',
    { internalName: 'D25 script link probe', kind: 'PAGE' },
    CreateContentResultSchema,
  ).pipe(refusedBy);
  const { variantId } = yield* act(
    'create-variant',
    { contentId, language: 'cs', scope: { kind: 'TENANT' } },
    CreateVariantResultSchema,
  ).pipe(refusedBy);
  const save = (url: string) =>
    act('save-revision', { contentId, document: linkDocument(url), variantId }, SaveRevisionResultSchema).pipe(
      Effect.match({ onFailure: ({ reason }) => reason, onSuccess: () => 'saved' }),
    );
  return {
    https: yield* save(externalGuide),
    script: yield* save(`${['java', 'script'].join('')}:window.__xss=1`),
  };
});

const untrustedText: AcceptanceRunner = {
  id: 'E1-23',
  run: Effect.fn('E1.E1-23')(function* hostileWords(context) {
    const { artifacts, checks } = yield* browserTests(context, 'E1-23');
    const deployment = yield* deploymentOfRun(context, MULTI);
    const pageOf = (key: 'article' | 'hostile') =>
      Effect.fromNullishOr(context.textPages.find((page) => page.key === key)).pipe(
        Effect.mapError(() => `the run published no ${key} address`),
      );
    const ordinary = yield* pageOf('article');
    const hostile = yield* pageOf('hostile');
    const plain = yield* ask(context, 'E1-23', deployment, ordinary.host, { path: ordinary.path }, 'an ordinary text');
    const served = yield* ask(context, 'E1-23', deployment, hostile.host, { path: hostile.path }, 'the hostile text');
    artifacts.push(plain.artifact, served.artifact);
    const facts = readPage(served.response.body);
    const baseline = { executableScripts: readPage(plain.response.body).executableScripts };
    const violations = xssPayloads.flatMap((payload) =>
      inspectInjection(served.response.body, facts, payload, baseline),
    );
    const saves = yield* scriptLinkSaves(context);
    checks.push(
      statusIs('the ordinary article', 200, plain.response),
      check(
        'the ordinary article is the baseline',
        facts.title.length === 1 && readPage(plain.response.body).h1.includes(articleTexts.title),
        articleTexts.title,
        show(readPage(plain.response.body).h1),
      ),
      statusIs('the hostile article', 200, served.response),
      check('the hostile title is its text', facts.h1.includes(hostileTexts.title), 'the words', show(facts.h1)),
      check('nothing of a payload is live in the first HTML', violations.length === 0, 'none', show(violations)),
      check(
        'the owner refuses a script URL as a link target',
        /answered 400\b/u.test(saves.script),
        'a 400 answer of save-revision',
        saves.script.slice(0, 160),
      ),
      check('and saves the same link to an https address', saves.https === 'saved', 'saved', saves.https.slice(0, 160)),
    );
    return { artifacts, checks };
  }),
};

export const e1BrowserRunners: readonly AcceptanceRunner[] = [ownBff, firstHtml, untrustedText];
