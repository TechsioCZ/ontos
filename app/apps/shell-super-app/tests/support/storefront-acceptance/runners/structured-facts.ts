import { StorefrontContentSchema } from '@app/commerce-storefront-api-contracts/product-content';
import { Effect, Option, Schema } from 'effect';

import { readPage } from '../html.ts';
import { check } from '../scenario.ts';
import type { Artifact, Check } from '../scenario.ts';
import type { AcceptanceRunner, RunContext } from './context.ts';
import { textPageOf, visitText } from './e1-content.ts';
import { deploymentOfRun } from './e1-deployment.ts';
import { ownerName, visit } from './e1-pages.ts';
import { show, statusIs } from './observe.ts';
import { publishedPage } from './published.ts';

/*
 * The structured data of an article, of a Product and of the path to them (E1-F13), each fact compared with what the
 * owner answered for that very page: the headline, the author and the publisher of an article with the text the
 * deployment read, and each step of a breadcrumb with a published address. What no owner states is not stated.
 */

const MULTI = 'dep-multi';
const ROW = 'E1-10.facts';
const HOME_LABEL = 'Domů';

const NamedSchema = Schema.Struct({ name: Schema.String });
const ArticleSchema = Schema.Struct({
  '@type': Schema.Literal('Article'),
  author: Schema.optionalKey(NamedSchema),
  headline: Schema.String,
  inLanguage: Schema.String,
  mainEntityOfPage: Schema.String,
  publisher: Schema.optionalKey(NamedSchema),
});
const BreadcrumbsSchema = Schema.Struct({
  '@type': Schema.Literal('BreadcrumbList'),
  itemListElement: Schema.Array(Schema.Struct({ item: Schema.String, name: Schema.String, position: Schema.Int })),
});
const decodeArticle = Schema.decodeUnknownOption(ArticleSchema);
const decodeBreadcrumbs = Schema.decodeUnknownOption(BreadcrumbsSchema);
const decodeContent = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontContentSchema));

const articlesOf = (documents: readonly unknown[]) =>
  documents.flatMap((document) => Option.toArray(decodeArticle(document)));
const stepsOf = (documents: readonly unknown[]) =>
  documents
    .flatMap((document) => Option.toArray(decodeBreadcrumbs(document)))
    .flatMap(({ itemListElement }) => itemListElement.map(({ item, name, position }) => `${position} ${name} ${item}`));

const pathCheck = (label: string, documents: readonly unknown[], steps: readonly (readonly [string, string])[]) => {
  const expected = steps.map(([name, url], index) => `${index + 1} ${name} ${url}`).join(' | ');
  const stated = stepsOf(documents).join(' | ');
  return check(
    `${label} states its path from the homepage by published addresses`,
    stated === expected,
    expected,
    stated,
  );
};

/** What an article page states about itself. */
const statedFacts = (article: typeof ArticleSchema.Type | undefined) =>
  show([
    article?.headline ?? 'no headline',
    article?.author?.name ?? 'no author',
    article?.publisher?.name ?? 'no publisher',
    article?.inLanguage ?? 'no language',
    article?.mainEntityOfPage ?? 'no address',
  ]);

/** What the owner answered those facts to be. */
const ownedFacts = ({ attribution, seo, title }: typeof StorefrontContentSchema.Type, url: string) =>
  show([title, attribution?.author ?? 'no author', seo?.publisher?.name ?? 'no publisher', 'cs', url]);

/** One article page against the text the deployment read for it, taken from the pass-through of that very request. */
const articleFacts = Effect.fn('E1.articleFacts')(function* articleFacts(
  context: RunContext,
  key: 'article' | 'hostile',
  useKey: string,
  home: string,
) {
  const mark = context.ownerCalls().length;
  const answered = yield* visitText(context, ROW, key, 'cs', `an article: the ${key} text`);
  const read = context
    .ownerCalls()
    .slice(mark)
    .find(
      ({ request, response }) => request.path.includes(`/storefront/v1/contents/${useKey}?`) && response.status === 200,
    );
  const owner = read === undefined ? Option.none() : decodeContent(read.response.body);
  if (Option.isNone(owner)) {
    return yield* Effect.fail(`no owner answer of the ${key} article was read while its page was served`);
  }
  const { title } = owner.value;
  const facts = readPage(answered.response.body);
  const [article, ...more] = articlesOf(facts.jsonLd);
  const url = `https://${answered.page.host}${answered.page.path}`;
  const stated = statedFacts(article);
  const owned = ownedFacts(owner.value, url);
  return {
    artifacts: [answered.artifact],
    checks: [
      statusIs(`the ${key} article`, 200, answered.response),
      check(
        `the ${key} article states its Article facts as its owner answered them, and no other`,
        article !== undefined && more.length === 0 && stated === owned,
        owned,
        stated,
      ),
      pathCheck(`the ${key} article`, facts.jsonLd, [
        [HOME_LABEL, home],
        [title, url],
      ]),
    ],
  };
});

const structuredFacts = Effect.fn('E1.E1-10.facts')(function* structuredFacts(context: RunContext) {
  const artifacts: Artifact[] = [];
  const checks: Check[] = [];
  const homepage = yield* textPageOf(context, 'homepage', 'cs');
  const home = `https://${homepage.host}${homepage.path}`;
  for (const [key, useKey] of [
    ['article', 'article-page'],
    ['hostile', 'hostile-page'],
  ] as const) {
    const article = yield* articleFacts(context, key, useKey, home);
    artifacts.push(...article.artifacts);
    checks.push(...article.checks);
  }

  const deployment = yield* deploymentOfRun(context, MULTI);
  const page = publishedPage(context, MULTI, { language: 'cs' });
  const product = yield* visit(context, ROW, deployment, page, 'the path to a Product');
  const name = yield* ownerName(context, deployment, page);
  artifacts.push(product.artifact);
  const { jsonLd } = readPage(product.response.body);
  checks.push(
    pathCheck('the Product', jsonLd, [
      [HOME_LABEL, home],
      [name, `https://${page.host}${page.path}`],
    ]),
    check('the Product is no article', articlesOf(jsonLd).length === 0, 'no Article', `${articlesOf(jsonLd).length}`),
  );

  // A text that is no article states none, and one that is no longer published states nothing at all.
  const plain = yield* visitText(context, ROW, 'published', 'cs', 'a text that is no article');
  const withdrawn = yield* visitText(context, ROW, 'withdrawn', 'cs', 'a withdrawn text');
  artifacts.push(plain.artifact, withdrawn.artifact);
  const plainArticles = articlesOf(readPage(plain.response.body).jsonLd).length;
  const withdrawnData = readPage(withdrawn.response.body).jsonLd.length;
  checks.push(
    statusIs('the text that is no article', 200, plain.response),
    check('it states no Article', plainArticles === 0, 'no Article', `${plainArticles}`),
    statusIs('the withdrawn text', 404, withdrawn.response),
    check('it states no structured data', withdrawnData === 0, 'none', `${withdrawnData}`),
  );
  return { artifacts, checks };
});

const comparedFacts: AcceptanceRunner = { id: ROW, run: structuredFacts };

export const e1StructuredRunners: readonly AcceptanceRunner[] = [comparedFacts];
