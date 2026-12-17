import { Effect } from 'effect';

import { SaveRevisionResultSchema } from '../../../../../../verticals/content/shared/action-contracts.ts';
import { commandScopeOf, contentTarget } from '../addresses.ts';
import { articleTexts, plainDocument } from '../content-documents.ts';
import { deploymentOf } from '../fixtures.ts';
import { readPage } from '../html.ts';
import { headerValue } from '../raw-http.ts';
import { check } from '../scenario.ts';
import type { Artifact, Check } from '../scenario.ts';
import { DEPLOYMENT_CHANNEL, SCOPED_NOTICE_USE_KEY } from '../profiles.ts';
import { STORY_FOOTER_USE_KEY, contentUseKeys, scopedNoticeTitles, staffWriter } from '../world.ts';
import { openConsumer } from './consumer-api.ts';
import type { Lookup } from './consumer-api.ts';
import type { AcceptanceRunner, RunContext } from './context.ts';
import { deploymentOfRun } from './e1-deployment.ts';
import { ownerName, visit } from './e1-pages.ts';
import { ask, holdsNone, show, statusIs } from './observe.ts';
import { publishedPage } from './published.ts';
import { publishOwnText } from './texts-of-run.ts';

/*
 * The E1 rows about published editorial text: what the head of a page is named by, and that one Content used twice is
 * two page uses, each answering with its own selections and never with the other's.
 */

const MULTI = 'dep-multi';
const STORY_TITLE = 'Náš příběh';
const NO_LOCATION = 'no Location';

export const textPageOf = (context: RunContext, key: string, language: string) =>
  Effect.fromNullishOr(context.textPages.find((page) => page.key === key && page.language === language)).pipe(
    Effect.mapError(() => `the run published no ${language} address of ${key}`),
  );

export const visitText = Effect.fn('E1.visitText')(function* visitText(
  context: RunContext,
  row: string,
  key: string,
  language: string,
  note: string,
) {
  const deployment = yield* deploymentOfRun(context, MULTI);
  const page = yield* textPageOf(context, key, language);
  const answered = yield* ask(context, row, deployment, page.host, { path: page.path }, note, { language });
  return { ...answered, page };
});

const metadataNames: AcceptanceRunner = {
  id: 'E1-09',
  run: Effect.fn('E1.E1-09')(function* titlesAndDescriptions(context) {
    const artifacts: Artifact[] = [];
    const checks: Check[] = [];
    const article = yield* visitText(context, 'E1-09', 'article', 'cs', 'a text with a published SEO title');
    const plain = yield* visitText(context, 'E1-09', 'published', 'cs', 'a text without SEO fields');
    const deployment = yield* deploymentOfRun(context, MULTI);
    const page = publishedPage(context, MULTI, { language: 'cs' });
    const product = yield* visit(context, 'E1-09', deployment, page, 'a Product, which has no SEO text');
    const name = yield* ownerName(context, deployment, page);
    artifacts.push(article.artifact, plain.artifact, product.artifact);
    const cases = [
      ['the article with an SEO title', article.response, articleTexts.seoTitle, articleTexts.title],
      ['the text without SEO', plain.response, 'O nás (cs)', 'O nás (cs)'],
      ['the Product', product.response, name, name],
    ] as const;
    for (const [label, response, title, heading] of cases) {
      const facts = readPage(response.body);
      checks.push(
        statusIs(label, 200, response),
        check(`${label} is titled ${title}`, show(facts.title) === title, title, show(facts.title)),
        check(
          `${label} shares that title`,
          facts.openGraph['og:title'] === title,
          title,
          facts.openGraph['og:title'] ?? 'none',
        ),
        check(`${label} keeps its public heading`, facts.h1.includes(heading), heading, show(facts.h1)),
        check(
          `${label} invents no description`,
          facts.description.length === 0 && facts.openGraph['og:description'] === undefined,
          'none',
          show([...facts.description, facts.openGraph['og:description'] ?? 'none']),
        ),
      );
    }
    return { artifacts, checks };
  }),
};

/** A use of a text no selection was ever made for. */
const UNSELECTED_USE = 'nikdy-nevybrane';
const DESELECTED_TITLE = 'Text se zrušeným výběrem';
const CONFLICTED_TITLE = 'Text se sporným výběrem';
const OTHER_TITLE = 'Druhá varianta sporného textu';

/** A link a consumer of addresses is given, or its refusal, as one comparable line. */
const answerOf = ({ outcome, reason, url }: Lookup) => `${outcome} ${reason ?? url ?? ''}`.trim();
const isRefusal = ({ outcome, url }: Lookup) => outcome === 'NOT_RESOLVED' && url === undefined;

/**
 * While two determinations of one use, language and target disagree: the second chooses another published variant of
 * the same text, so a reader that took the newest, or either, would show one of the two. The owner's storage admits one,
 * so this state is made as a fault of that storage: its uniqueness is lifted, the second determination is written and
 * both are undone.
 */
const whileDeterminationsConflict = <Value, Failure, Requirements>(
  context: RunContext,
  useKey: string,
  otherVariantId: string,
  inside: Effect.Effect<Value, Failure, Requirements>,
) => {
  const { world } = context.acceptance;
  const columns = 'tenant_id, use_key, subject_key, language, target_kind, channel, storefront_app_id';
  return Effect.acquireUseRelease(
    world.sql('alter table content.use_selection drop constraint use_selection_key_uk').pipe(
      Effect.andThen(
        world.sql(
          `insert into content.use_selection (id, ${columns}, choice, variant_id, version)
           select gen_random_uuid(), ${columns}, 'VARIANT', '${otherVariantId}', version from content.use_selection
            where use_key = '${useKey}' and language = 'cs'`,
        ),
      ),
    ),
    () => inside,
    () =>
      world
        .sql(`delete from content.use_selection where use_key = '${useKey}' and variant_id = '${otherVariantId}'`)
        .pipe(
          Effect.andThen(
            world.sql(
              `alter table content.use_selection add constraint use_selection_key_uk unique nulls not distinct (${columns})`,
            ),
          ),
        ),
  );
};

/**
 * What the page use of a route target answers when its binding is not whole: nothing was chosen, the choices disagree,
 * the target names a scope or a use this storefront has nothing for. None is answered from another use of the text, and
 * a consumer asking for the use is told the same.
 */
const pageUseBindings = Effect.fn('E1.pageUseBindings')(function* pageUseBindings(context: RunContext) {
  const artifacts: Artifact[] = [];
  const checks: Check[] = [];
  const consumer = yield* openConsumer(context, 'E1-24', MULTI);
  const lookup = Effect.fn('E1.lookupUse')(function* lookupUse(
    contentId: string,
    useKey: string,
    note: string,
    language = 'cs',
  ) {
    const { answer, artifact } = yield* consumer.lookup(
      `/contents/${encodeURIComponent(useKey)}`,
      { alternates: 'true', contentId, contentScope: 'TENANT', language },
      note,
    );
    artifacts.push(artifact);
    return answer;
  });
  const pageAnswers = Effect.fn('E1.pageAnswers')(function* pageAnswers(
    page: { readonly host: string; readonly path: string },
    note: string,
    expected: number,
    title: string,
    injection?: { readonly fault: string; readonly point: string },
  ) {
    const { artifact, response } = yield* ask(
      context,
      'E1-24',
      consumer.deployment,
      page.host,
      { path: page.path },
      note,
      { injection },
    );
    artifacts.push(artifact);
    checks.push(statusIs(note, expected, response));
    const shown = response.body.includes(title);
    checks.push(
      check(
        `${note}: ${expected === 200 ? 'shows' : 'shows nothing of'} the text`,
        shown === (expected === 200),
        expected === 200 ? title : 'not shown',
        shown ? title : 'not shown',
      ),
    );
    if (expected !== 200) {
      const location = headerValue(response, 'location') ?? NO_LOCATION;
      checks.push(check(`${note}: redirects to no other use`, location === NO_LOCATION, NO_LOCATION, location));
    }
    return response;
  });

  // The consumer's resolution keeps the use: the page use has the page's link, the footer use has none.
  const { story } = context.acceptance.contents;
  const storyPage = yield* textPageOf(context, 'story', 'cs');
  const storyUrl = `https://${storyPage.host}${storyPage.path}`;
  const own = yield* lookup(story, contentUseKeys.story, 'the page use of the story');
  const footer = yield* lookup(story, STORY_FOOTER_USE_KEY, 'the footer use of the story');
  const slovak = yield* lookup(story, contentUseKeys.story, 'the page use in a language only the footer selects', 'sk');
  const languages = (own.alternates?.alternates ?? []).map(({ language }) => language);
  checks.push(
    check('the page use resolves to its page', answerOf(own) === `RESOLVED ${storyUrl}`, storyUrl, answerOf(own)),
    check(
      'it lists no language only another use selects',
      !languages.includes('sk'),
      'no Slovak alternate',
      show(languages),
    ),
    check(
      'the footer use, which no route target names, has no link',
      isRefusal(footer),
      'NOT_RESOLVED',
      answerOf(footer),
    ),
    check('a language the page use does not select has no link', isRefusal(slovak), 'NOT_RESOLVED', answerOf(slovak)),
  );

  // Nothing chosen on purpose: a footer selection of the same text does not stand in.
  const deselected = yield* publishOwnText(context, 'zruseny-vyber', DESELECTED_TITLE);
  yield* pageAnswers(deselected.page, 'the page use while it selects the text', 200, DESELECTED_TITLE);
  yield* deselected.selectFor(`${deselected.useKey}-footer`);
  yield* deselected.deselect;
  yield* pageAnswers(
    deselected.page,
    'the page use after the Tenant chose to show nothing, its footer use still selecting the text',
    404,
    DESELECTED_TITLE,
  );
  const nothing = yield* lookup(deselected.contentId, deselected.useKey, 'the deselected page use');
  checks.push(check('the deselected use has no link', isRefusal(nothing), 'NOT_RESOLVED', answerOf(nothing)));

  // Choices that disagree, with a footer use of the same text selected.
  const conflicted = yield* publishOwnText(context, 'sporny-vyber', CONFLICTED_TITLE);
  yield* conflicted.selectFor(`${conflicted.useKey}-footer`);
  const otherVariantId = yield* conflicted.publishChannelVariant(OTHER_TITLE);
  const fault = 'two determinations of the page use disagree';
  const unsettled = yield* whileDeterminationsConflict(
    context,
    conflicted.useKey,
    otherVariantId,
    Effect.gen(function* whileItStands() {
      const answered = yield* pageAnswers(conflicted.page, `the page use while ${fault}`, 404, CONFLICTED_TITLE, {
        fault,
        point: "the Content owner's storage of determinations",
      });
      checks.push(
        holdsNone(`the page use while ${fault}: the answer, which no determination wins`, answered, [OTHER_TITLE]),
      );
      return yield* lookup(conflicted.contentId, conflicted.useKey, `the use while ${fault}`);
    }),
  );
  checks.push(check('the conflicting use has no link', isRefusal(unsettled), 'NOT_RESOLVED', answerOf(unsettled)));
  yield* pageAnswers(conflicted.page, 'the page use once one determination is left', 200, CONFLICTED_TITLE);

  // Targets that bind a use this storefront has nothing for. A scope of another storefront is refused an address
  // outright, which the same target bound to this storefront, given one, shows to be the reason.
  const { scopedNotices } = context.acceptance;
  const paths = deploymentOf['dep-paths'];
  const ownScope = deploymentOf[MULTI];
  const noticeScopedTo = (storefrontAppId: string) => ({
    ...contentTarget(consumer.deployment.client.tenantId, scopedNotices.paths.contentId, SCOPED_NOTICE_USE_KEY),
    scope: { channel: DEPLOYMENT_CHANNEL, kind: 'STOREFRONT', storefrontAppId },
  });
  const bindings = [
    {
      admitted: false,
      key: 'cizi-rozsah',
      note: 'a target bound to the use of another storefront',
      target: noticeScopedTo(paths.appId),
      title: scopedNoticeTitles.paths,
    },
    {
      admitted: true,
      key: 'vlastni-rozsah',
      note: 'the same target bound to this storefront, which selects no such text',
      target: noticeScopedTo(ownScope.appId),
      title: scopedNoticeTitles.paths,
    },
    {
      admitted: true,
      key: 'nevybrane-pouziti',
      note: 'a target bound to a use that selects nothing',
      target: contentTarget(consumer.deployment.client.tenantId, story, UNSELECTED_USE),
      title: STORY_TITLE,
    },
  ];
  for (const { admitted, key, note, target, title } of bindings) {
    const page = { host: storyPage.host, path: `/cs/cs-content/${key}` };
    const assigned = yield* context.operate(MULTI, [
      {
        ...commandScopeOf(consumer.deployment),
        host: page.host,
        idempotencyKey: `bind:${key}`,
        kind: 'ASSIGN',
        language: 'cs',
        path: page.path,
        target,
      },
    ]);
    checks.push(
      check(
        `${note} is ${admitted ? 'given its address' : 'refused an address'}`,
        (assigned.code === 0) === admitted,
        admitted ? 'exit 0' : 'a refusal',
        `exit ${assigned.code} ${assigned.output.slice(-200)}`,
      ),
    );
    yield* pageAnswers(page, note, 404, title);
  }
  return { artifacts, checks };
});

const pageUse: AcceptanceRunner = {
  id: 'E1-24',
  run: Effect.fn('E1.E1-24')(function* onePageUse(context) {
    const artifacts: Artifact[] = [];
    const checks: Check[] = [];
    // The story is selected for its page use in Czech only, and for a footer use in Czech and Slovak.
    const czech = yield* visitText(context, 'E1-24', 'story', 'cs', 'the page use in the language it selects');
    const slovak = yield* visitText(
      context,
      'E1-24',
      'story',
      'sk',
      'the page use in a language only the footer selects',
    );
    artifacts.push(czech.artifact, slovak.artifact);
    const facts = readPage(czech.response.body);
    const url = `https://${czech.page.host}${czech.page.path}`;
    const languages = facts.alternates.map(({ hreflang }) => hreflang);
    checks.push(
      statusIs('the page use in Czech', 200, czech.response),
      check('its canonical is its own address', show(facts.canonical) === url, url, show(facts.canonical)),
      check(
        'it offers no language the page use does not select',
        !languages.includes('sk'),
        'no Slovak alternate',
        show(languages),
      ),
      statusIs('the page use in Slovak', 404, slovak.response),
      holdsNone('the Slovak answer', slovak.response, [STORY_TITLE]),
      check(
        'the Slovak address redirects to no other use',
        headerValue(slovak.response, 'location') === undefined,
        NO_LOCATION,
        headerValue(slovak.response, 'location') ?? NO_LOCATION,
      ),
    );
    const bindings = yield* pageUseBindings(context);
    artifacts.push(...bindings.artifacts);
    checks.push(...bindings.checks);
    return { artifacts, checks };
  }),
};

/** The title of a revision that is only saved: no page may show it. */
const UNPUBLISHED_TITLE = 'Neveřejné nové vydání';

const currentRevisionOnly: AcceptanceRunner = {
  id: 'E1-07',
  run: Effect.fn('E1.E1-07')(function* explicitlySelectedCurrentRevision(context) {
    const artifacts: Artifact[] = [];
    const checks: Check[] = [];
    const { published, staffSecret, world } = context.acceptance;

    const article = yield* visitText(context, 'E1-07', 'article', 'cs', 'an article with a placed block');
    artifacts.push(article.artifact);
    const { body } = article.response;
    const shown = [
      articleTexts.title,
      articleTexts.intro,
      articleTexts.heading,
      ...articleTexts.steps,
      articleTexts.caption,
      articleTexts.column,
      ...articleTexts.rows,
      ...articleTexts.cells,
      articleTexts.linkExternal,
      articleTexts.placed,
    ];
    const missing = shown.filter((words) => !body.includes(words));
    checks.push(
      statusIs('the article', 200, article.response),
      check('the article shows its published body', missing.length === 0, 'every block', show(missing)),
      holdsNone('the article with an optional block that is not published', article.response, [articleTexts.unplaced]),
    );

    // A draft of the homepage's text, saved through Content's own Action and never published.
    yield* staffWriter(world, staffSecret)
      .act(
        'save-revision',
        {
          contentId: published.contentId,
          document: plainDocument(UNPUBLISHED_TITLE, 'cs'),
          expectedHeadRevisionId: published.revisionId,
          variantId: published.variantId,
        },
        SaveRevisionResultSchema,
      )
      .pipe(Effect.mapError(({ reason }) => reason));
    for (const language of ['cs', 'sk']) {
      const home = yield* visitText(context, 'E1-07', 'homepage', language, 'the homepage of the selected use');
      const text = yield* visitText(context, 'E1-07', 'published', language, 'the text the homepage selects');
      artifacts.push(home.artifact, text.artifact);
      for (const [label, response] of [
        [`the homepage in ${language}`, home.response],
        [`the page of that text in ${language}`, text.response],
      ] as const) {
        checks.push(
          statusIs(label, 200, response),
          check(
            `${label} shows the Current revision`,
            response.body.includes(`O nás (${language})`),
            `O nás (${language})`,
            response.body.includes(`O nás (${language})`) ? `O nás (${language})` : 'not shown',
          ),
          holdsNone(`${label}, with a newer draft saved`, response, [UNPUBLISHED_TITLE]),
        );
      }
    }

    const absences = [
      ['draft', 'cs', 'a text that was never published', 'Rozpracováno'],
      ['withdrawn', 'cs', 'a withdrawn text', 'Stažený text'],
      ['missingLanguage', 'sk', 'a language the text is not published in', 'Jen česky'],
    ] as const;
    for (const [key, language, note, title] of absences) {
      const absent = yield* visitText(context, 'E1-07', key, language, note);
      artifacts.push(absent.artifact);
      checks.push(statusIs(note, 404, absent.response), holdsNone(note, absent.response, [title]));
    }
    const czech = yield* visitText(context, 'E1-07', 'missingLanguage', 'cs', 'that text in its own language');
    artifacts.push(czech.artifact);
    checks.push(statusIs('the text in its published language', 200, czech.response));
    return { artifacts, checks };
  }),
};

export const e1ContentRunners: readonly AcceptanceRunner[] = [currentRevisionOnly, metadataNames, pageUse];
