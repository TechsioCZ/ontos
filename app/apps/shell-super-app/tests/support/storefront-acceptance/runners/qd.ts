import { pageAnswer } from './page-answer.ts';
import { Effect, Option } from 'effect';

import { subjectOfBearer } from '../callers.ts';
import { readPage } from '../html.ts';
import { check } from '../scenario.ts';
import type { Artifact, Check } from '../scenario.ts';
import { browserTests } from './browser-tests.ts';
import type { AcceptanceRunner } from './context.ts';
import { deploymentOfRun } from './e1-deployment.ts';
import { ask, recordOwnerCall, show, statusIs } from './observe.ts';
import { publishedPage } from './published.ts';

/* The QD rows: what two Variants, two Storefronts and two hosts show over the running deployments. */

const MULTI = 'dep-multi';
const PATHS = 'dep-paths';
const UNKNOWN_VARIANT = '00000000-0000-4000-8000-000000000000';

/** The Variants a page's first HTML states as chosen: the Variant links marked current. */
const chosenIn = (html: string) =>
  [...html.matchAll(/<a\b[^>]*>/gu)]
    .map(([tag]) => tag)
    .filter((tag) => tag.includes('aria-current="true"'))
    .flatMap((tag) => /href="\?variant=(?<variant>[^"]+)"/u.exec(tag)?.groups?.['variant'] ?? []);

const chooses = (label: string, expected: readonly string[], html: string): Check =>
  check(
    `${label} shows ${expected.length === 0 ? 'no Variant' : 'exactly its own Variant'} as chosen`,
    chosenIn(html).join(',') === expected.join(','),
    show(expected),
    show(chosenIn(html)),
  );

const namesCanonical = (label: string, url: string, html: string): Check => {
  const { canonical } = readPage(html);
  return check(
    `${label} names the Product address as its one canonical`,
    canonical.join(',') === url,
    url,
    show(canonical),
  );
};

const exactVariantLinks: AcceptanceRunner = {
  id: 'QD5',
  run: Effect.fn('QD.QD5')(function* deepLinks(context) {
    // The two groups concern different Products, storefront processes and owner Principals.
    const twoVariants = Effect.gen(function* twoVariants() {
      const artifacts: Artifact[] = [];
      const checks: Check[] = [];
      const multi = yield* deploymentOfRun(context, MULTI);
      const page = publishedPage(context, MULTI, { language: 'cs' });
      const url = `https://${page.host}${page.path}`;
      const [first = '', second = ''] = context.acceptance.shown[0].variantIds;
      for (const [label, variant] of [
        ['V1', first],
        ['V2', second],
      ] as const) {
        const path = `${page.path}?variant=${variant}`;
        const { artifact, response } = yield* ask(context, 'QD5', multi, page.host, { path }, `the link of ${label}`);
        artifacts.push(artifact);
        checks.push(
          statusIs(label, 200, response),
          chooses(label, [variant], response.body),
          namesCanonical(label, url, response.body),
        );
      }
      const [foreign = ''] = context.acceptance.shown[1].variantIds;
      const refusedVariants = [
        ['a Variant of another Product', foreign],
        ['a Variant nothing holds', UNKNOWN_VARIANT],
      ] as const;
      const refusedAnswers = yield* Effect.forEach(
        refusedVariants,
        ([label, variant]) => ask(context, 'QD5', multi, page.host, { path: `${page.path}?variant=${variant}` }, label),
        { concurrency: 'unbounded', discard: false },
      );
      for (const [index, { artifact, response }] of refusedAnswers.entries()) {
        const [label = ''] = refusedVariants[index] ?? [];
        artifacts.push(artifact);
        checks.push(statusIs(label, 404, response), chooses(label, [], response.body));
      }
      return { artifacts, checks };
    });
    const retiredVariant = Effect.gen(function* retiredVariant() {
      const artifacts: Artifact[] = [];
      const checks: Check[] = [];
      const paths = yield* deploymentOfRun(context, PATHS);
      const narrowed = publishedPage(context, PATHS, { language: 'en', state: 'NARROWED' });
      const {
        product: { variantIds },
        retiredVariantId,
      } = context.acceptance.narrowed;
      const [current = ''] = variantIds;
      const plain = yield* ask(
        context,
        'QD5',
        paths,
        narrowed.host,
        { path: narrowed.path },
        'a Product with one left',
      );
      const linked = `${narrowed.path}?variant=${retiredVariantId}`;
      const refused = yield* ask(context, 'QD5', paths, narrowed.host, { path: linked }, 'its retired Variant');
      artifacts.push(plain.artifact, refused.artifact);
      const links = readPage(plain.response.body).links.filter((link) => link.startsWith('?variant='));
      checks.push(
        statusIs(narrowed.path, 200, plain.response),
        check(
          'the Product offers its Current Variant and not the retired one',
          links.join(',') === `?variant=${current}`,
          `?variant=${current}`,
          show(links),
        ),
        statusIs(linked, 404, refused.response),
        chooses('the retired Variant', [], refused.response.body),
      );
      return { artifacts, checks };
    });
    const [multi, paths] = yield* Effect.all([twoVariants, retiredVariant], { concurrency: 2 });
    return { artifacts: [...multi.artifacts, ...paths.artifacts], checks: [...multi.checks, ...paths.checks] };
  }),
};

const twoDeployments: AcceptanceRunner = {
  id: 'QD2',
  run: Effect.fn('QD.QD2')(function* sharedFoundation(context) {
    const browser = yield* browserTests(context, 'QD2');
    const artifacts: Artifact[] = [...browser.artifacts];
    const checks: Check[] = [...browser.checks];
    // One page is asked of one deployment at a time, so the reads that follow are that deployment's own.
    for (const id of [MULTI, PATHS]) {
      const deployment = yield* deploymentOfRun(context, id);
      const page = publishedPage(context, id);
      const mark = context.ownerCalls().length;
      const { artifact, response } = yield* ask(context, 'QD2', deployment, page.host, { path: page.path }, id);
      const reads = context.ownerCalls().slice(mark);
      const [first] = reads;
      artifacts.push(artifact);
      if (first !== undefined) {
        artifacts.push(yield* recordOwnerCall(context, 'QD2', first, `a Product read of ${id}`));
      }
      const own = context.acceptance.clients.find((client) => client.deployment === id)?.principalId;
      const subjects = new Set(
        reads.map(({ request }) => Option.getOrElse(subjectOfBearer(request.headers?.['authorization']), () => '')),
      );
      checks.push(
        statusIs(page.path, 200, response),
        check(
          `${id} read the Storefront API under the token of its own client and no other`,
          reads.length === 1 &&
            pageAnswer(first)?.page.product?.productId === page.productId &&
            subjects.size === 1 &&
            subjects.has(own ?? ''),
          'its own client',
          `${reads.length} reads, ${subjects.size} distinct clients`,
        ),
      );
    }
    return { artifacts, checks };
  }),
};

export const qdRunners: readonly AcceptanceRunner[] = [exactVariantLinks, twoDeployments];
