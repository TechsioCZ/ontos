import { Effect } from 'effect';

import { readPage } from '../html.ts';
import { headerValue } from '../raw-http.ts';
import { check } from '../scenario.ts';
import type { Artifact, Check } from '../scenario.ts';
import type { AcceptanceRunner, RunContext } from './context.ts';
import { deploymentOfRun } from './e1-deployment.ts';
import { productsOf, visit, visitWithOwnerName } from './e1-pages.ts';
import { ask, holdsNone, locationIs, show, statusIs } from './observe.ts';
import { selectedPurchase } from './page-answer.ts';
import { publishedPage } from './published.ts';

/*
 * E1-04 and E1-05: a path answers in exactly its own language or not at all, and a Product has one canonical address
 * whatever Variant a link names and however many Categories it is in.
 */

const MULTI = 'dep-multi';
const PATHS = 'dep-paths';
const SINGLE = 'dep-single';
const PRICE_OR_OFFER = /(?:"offers"|"price"\s*:|\bInStock\b|\d\s?(?:Kč|CZK|€|EUR)\b)/u;

const textPage = (context: RunContext, key: string, language: string) =>
  Effect.fromNullishOr(context.textPages.find((page) => page.key === key && page.language === language)).pipe(
    Effect.mapError(() => `the run published no ${language} address of ${key}`),
  );

/** The `marketId` values the deployment sent the Storefront API, in a query or a body, since call number `mark`. */
const marketsAskedSince = (context: RunContext, mark: number) => [
  ...new Set(
    context
      .ownerCalls()
      .slice(mark)
      .flatMap(({ request }) =>
        Array.from(
          `${request.path}\n${request.body ?? ''}`.matchAll(/marketId(?:=|"\s*:\s*")(?<market>[\w-]+)/gu),
          (found) => found.groups?.['market'] ?? '',
        ),
      ),
  ),
];

const exactLanguage: AcceptanceRunner = {
  id: 'E1-04',
  run: Effect.fn('E1.E1-04')(function* languagePaths(context) {
    const artifacts: Artifact[] = [];
    const checks: Check[] = [];
    const paths = yield* deploymentOfRun(context, PATHS);
    const mark = context.ownerCalls().length;
    for (const { language } of paths.fixture.languages) {
      const published = publishedPage(context, PATHS, { language });
      const [served, name] = yield* visitWithOwnerName(
        context,
        'E1-04',
        paths,
        published,
        `the address of the language ${language}`,
      );
      artifacts.push(served.artifact);
      const facts = readPage(served.response.body);
      const [product] = productsOf(facts);
      checks.push(
        statusIs(published.path, 200, served.response),
        check(
          `${published.path} answers in its own language`,
          facts.language === language && product?.name === name,
          `${language}, ${name}`,
          `${facts.language}, ${product?.name ?? 'no Product'}`,
        ),
        check(
          `${published.path} states no price or offer`,
          !PRICE_OR_OFFER.test(served.response.body),
          'none',
          PRICE_OR_OFFER.exec(served.response.body)?.[0] ?? 'none',
        ),
      );
    }
    const markets = marketsAskedSince(context, mark);
    checks.push(
      check(
        'no language chooses another Market: the deployment asked for its own Market and no other',
        markets.length > 0 && markets.every((market) => market === paths.client.marketId),
        'only the Market of the deployment profile',
        show(markets),
      ),
    );
    // A text published in Czech only: its Slovak address answers no page, and never the Czech text.
    const multi = yield* deploymentOfRun(context, MULTI);
    const czech = yield* textPage(context, 'missingLanguage', 'cs');
    const slovak = yield* textPage(context, 'missingLanguage', 'sk');
    const single = yield* deploymentOfRun(context, SINGLE);
    const only = publishedPage(context, SINGLE);
    const prefixed = `/${only.language}${only.path}`;
    const [present, unprefixed] = yield* Effect.all(
      [
        ask(context, 'E1-04', multi, czech.host, { path: czech.path }, 'a Czech-only text in Czech'),
        visit(context, 'E1-04', single, only, 'the single language, without a prefix'),
      ],
      { concurrency: 2 },
    );
    const [absent, redundant] = yield* Effect.all(
      [
        ask(context, 'E1-04', multi, slovak.host, { path: slovak.path }, 'the same text in Slovak'),
        ask(context, 'E1-04', single, only.host, { path: prefixed }, 'a redundant prefix'),
      ],
      { concurrency: 2 },
    );
    artifacts.push(present.artifact, absent.artifact);
    checks.push(
      statusIs(czech.path, 200, present.response),
      statusIs(slovak.path, 404, absent.response),
      holdsNone('the Slovak answer', absent.response, ['Jen česky']),
    );
    artifacts.push(unprefixed.artifact, redundant.artifact);
    checks.push(
      statusIs(only.path, 200, unprefixed.response),
      statusIs(prefixed, 308, redundant.response),
      locationIs(prefixed, `https://${only.host}${only.path}`, redundant.response),
    );
    return { artifacts, checks };
  }),
};

const variantLinks = (html: string) => [
  ...new Set(readPage(html).links.filter((link) => link.startsWith('?variant='))),
];

const oneCanonical: AcceptanceRunner = {
  id: 'E1-05',
  run: Effect.fn('E1.E1-05')(function* canonicalAddress(context) {
    const artifacts: Artifact[] = [];
    const checks: Check[] = [];
    const deployment = yield* deploymentOfRun(context, MULTI);
    const page = publishedPage(context, MULTI, { language: 'cs' });
    const url = `https://${page.host}${page.path}`;
    const canonicalOf = (label: string, html: string) => {
      const facts = readPage(html);
      const [product] = productsOf(facts);
      const named = [...facts.canonical, facts.openGraph['og:url'] ?? 'none', product?.url ?? 'none'];
      return check(
        `${label} names one canonical, the Product address`,
        facts.canonical.length === 1 &&
          named.every((value) => value === url) &&
          facts.alternates.every(({ href }) => !href.includes('?')),
        url,
        show([...named, ...facts.alternates.map(({ href }) => href)]),
      );
    };
    const plain = yield* visit(context, 'E1-05', deployment, page, 'the Product address');
    artifacts.push(plain.artifact);
    const links = variantLinks(plain.response.body);
    checks.push(
      statusIs(page.path, 200, plain.response),
      canonicalOf('the Product page', plain.response.body),
      check('the page links its two Variants', links.length === 2, '2', String(links.length)),
    );
    for (const link of links) {
      const path = `${page.path}${link}`;
      const mark = context.ownerCalls().length;
      const output = deployment.output.all().length;
      const chosen = yield* ask(context, 'E1-05', deployment, page.host, { path }, 'a Variant preselected by its link');
      if (chosen.response.status !== 200) {
        // Keep only timings and status codes, never the deployment log, URLs or visitor headers.
        yield* Effect.logWarning('E1-05 variant page refused', {
          deadlineReported: deployment.output.all().slice(output).includes('DEADLINE'),
          elapsedMs: chosen.response.endAtMs,
          ownerCalls: context
            .ownerCalls()
            .slice(mark)
            .map(({ response }) => [response.status, response.endAtMs]),
          status: chosen.response.status,
        });
      }
      const calls = context.ownerCalls().slice(mark);
      const variantId = new URLSearchParams(link).get('variant') ?? '';
      checks.push(
        check(
          'one product detail supplies price and availability for the linked variant',
          selectedPurchase(calls, page.productId, variantId) !== null,
          variantId,
          `${calls.length} calls`,
        ),
      );
      artifacts.push(chosen.artifact);
      checks.push(statusIs(path, 200, chosen.response), canonicalOf(path, chosen.response.body));
    }
    // A second Category for the Product, written straight into Catalog (`catalog-category-assignment-sql`).
    const [shown] = context.acceptance.shown;
    const { admin } = context.acceptance.world.accessCase;
    yield* admin
      .unsafe(
        `insert into catalog.product_category_assignments
           (tenant_id, product_id, category_id, assigned_by_action_invocation_id, assigned_by_principal_id)
         select tenant_id, '${shown.productId}', category_id, assigned_by_action_invocation_id, assigned_by_principal_id
         from catalog.product_category_assignments
         where tenant_id = '${deployment.client.tenantId}' and category_id <> '${shown.categoryId}'
         limit 1`,
      )
      .pipe(Effect.mapError(() => 'the second Category could not be assigned'));
    const categories = yield* admin
      .unsafe<{ readonly total: number }>(
        `select count(*)::int as total from catalog.product_category_assignments where product_id = '${shown.productId}'`,
      )
      .pipe(Effect.mapError(() => 'the Categories could not be counted'));
    const again = yield* visit(context, 'E1-05', deployment, page, 'the Product address with two Categories');
    artifacts.push(again.artifact);
    const total = categories[0]?.total ?? 0;
    checks.push(
      check('the Product is in two Categories', total === 2, '2', String(total)),
      statusIs(page.path, 200, again.response),
      canonicalOf('the Product page with two Categories', again.response.body),
      check(
        'no Category redirects the address',
        headerValue(again.response, 'location') === undefined,
        'no Location',
        headerValue(again.response, 'location') ?? 'no Location',
      ),
    );
    return { artifacts, checks };
  }),
};

export const e1LanguageRunners: readonly AcceptanceRunner[] = [exactLanguage, oneCanonical];
