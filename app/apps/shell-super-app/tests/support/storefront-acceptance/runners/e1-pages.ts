import { pageAnswer, selectedPurchase } from './page-answer.ts';
import { StorefrontProductsDetailResponseSchema } from '@app/commerce-storefront-api-contracts/products';
import { Effect, Option, Schema } from 'effect';

import { during, productRequests } from '../../commerce-storefront-world.ts';
import type { ShellInterceptor } from '../../commerce-storefront-world.ts';
import { changeLanguage, provisionedRevision } from '../addresses.ts';
import type { PublishedPage } from '../addresses.ts';
import type { StartedDeployment } from '../deployments.ts';
import { answeringOwner } from '../faults.ts';
import type { RelayedCall } from '../owner-relay.ts';
import { readPage } from '../html.ts';
import type { PageFacts } from '../html.ts';
import { headerValues } from '../raw-http.ts';
import type { RawResponse } from '../raw-http.ts';
import type { ExchangeMeta } from '../recorder.ts';
import { scanForLeaks } from '../scanners.ts';
import { check } from '../scenario.ts';
import type { Artifact, Check } from '../scenario.ts';
import { runCanaries } from './canaries.ts';
import type { AcceptanceRunner, RunContext } from './context.ts';
import { deploymentOfRun, exchange } from './e1-deployment.ts';
import { PRODUCT_NOTE_USE_KEY } from '../profiles.ts';
import { neverStored, recordOwnerCall } from './observe.ts';
import { publishedPage } from './published.ts';

/*
 * The E1 rows about pages: what a first Guest is served under the addresses the run published, per deployment and
 * language. A Product is identified by the name the Storefront API answers the same deployment for the same language,
 * never by a name the harness chose.
 */

const MULTI = 'dep-multi';
const PATHS = 'dep-paths';
const CATALOG_LOCALE = { cs: 'cs-CZ', en: 'en-US', sk: 'sk-SK' } as const;

const show = (values: readonly string[]) => (values.length === 0 ? 'none' : [...new Set(values)].join(', '));
const urlOf = ({ host, path }: PublishedPage) => `https://${host}${path}`;

const JsonLdSchema = Schema.Struct({
  '@type': Schema.String,
  image: Schema.optionalKey(Schema.Unknown),
  name: Schema.optionalKey(Schema.String),
  offers: Schema.optionalKey(Schema.Unknown),
  url: Schema.optionalKey(Schema.String),
});
const decodeJsonLd = Schema.decodeUnknownOption(JsonLdSchema);
const decodeDetail = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontProductsDetailResponseSchema));

export const productsOf = ({ jsonLd }: PageFacts) =>
  jsonLd.flatMap((document) => Option.toArray(decodeJsonLd(document))).filter((entry) => entry['@type'] === 'Product');

/** The name the Storefront API answers the deployment's own client for the Product in the language. */
export const ownerName = Effect.fn('E1.ownerName')(function* ownerName(
  context: RunContext,
  deployment: StartedDeployment,
  { language, productId }: PublishedPage,
) {
  const { world } = context.acceptance;
  const token = yield* world.accessToken(deployment.client);
  context.recorder.addSecret(token);
  const answer = yield* productRequests(world, token).detail(productId, `locale=${CATALOG_LOCALE[language]}`);
  return Option.match(decodeDetail(answer.text), {
    onNone: () => `no detail (${answer.status})`,
    onSome: ({ name }) => name ?? 'a Product with no name',
  });
});

/** Asks a deployment for one of its published addresses, as a first Guest. */
export const visit = (
  context: RunContext,
  row: string,
  deployment: StartedDeployment,
  page: PublishedPage,
  note: string,
  injection?: ExchangeMeta['injection'],
) =>
  exchange(context, row, deployment, { host: deployment.hostHeader(page.host), path: page.path }, note, {
    injection,
    language: page.language,
  });

/** The control goes straight to the edge, never through the recording relay. The page still has an exclusive
 * window for its owner calls, and both reads finish before the next visit or any change to the Product. */
export const visitWithOwnerName = (
  context: RunContext,
  row: string,
  deployment: StartedDeployment,
  page: PublishedPage,
  note: string,
) =>
  Effect.all([visit(context, row, deployment, page, note), ownerName(context, deployment, page)], { concurrency: 2 });

/** What a Guest's page must not carry: a cookie of any session, or a redirect to sign in. */
const anonymous = (response: RawResponse) =>
  headerValues(response, 'set-cookie').length === 0 && headerValues(response, 'location').length === 0;

const singleProductPage = (calls: readonly RelayedCall[], published: PublishedPage) => {
  const answer = pageAnswer(calls[0]);
  return check(
    'one page read returns the localized product and its verified destinations',
    calls.length === 1 &&
      answer?.query.get('host') === published.host &&
      answer.address === published.path &&
      answer.page.product?.productId === published.productId &&
      answer.page.language === published.language &&
      answer.page.canonicalUrl === urlOf(published) &&
      answer.page.alternates?.status === 'COMPLETE',
    urlOf(published),
    `${String(calls.length)} calls, ${answer?.page.canonicalUrl ?? 'no canonical'}`,
  );
};

const pricedGuest = Effect.fn('E1.pricedGuest')(function* pricedGuest(
  context: RunContext,
  deployment: StartedDeployment,
) {
  // The price seed is shared with E1-15. This request carries no Retail session.
  const { priced } = context.acceptance;
  const page = publishedPage(context, MULTI, { language: 'cs' });
  const before = context.ownerCalls().length;
  const chosen = yield* visit(
    context,
    'E1-01',
    deployment,
    { ...page, path: `${page.path}?variant=${priced.variantId}` },
    'one unit of the priced Variant as a first Guest',
  );
  const artifacts = [chosen.artifact];
  const calls = context.ownerCalls().slice(before);
  for (const call of calls) {
    artifacts.push(yield* recordOwnerCall(context, 'E1-01', call, 'public price and availability for the same unit'));
  }
  const purchase = selectedPurchase(calls, priced.productId, priced.variantId);
  const price = purchase?.price.price;
  const availability = purchase?.availability.availability.outcome;
  const html = readPage(chosen.response.body);
  const amount = price?.outcome === 'PRICED' ? `${price.amount} ${price.currencyCode}` : price?.outcome;
  const shownPrice = />100,00\sKč</u.test(chosen.response.body);
  const shownAvailability = />Dostupnost není jistá</u.test(chosen.response.body);
  const checks = [
    check(
      'a first Guest can select a Variant without a session or change of canonical',
      chosen.response.status === 200 && anonymous(chosen.response) && html.canonical.join(',') === urlOf(page),
      `200, ${urlOf(page)}`,
      `${chosen.response.status}, ${show(html.canonical)}`,
    ),
    check(
      'D24 answers the price and availability for one unit of the same Variant',
      amount === '100 CZK' && availability === 'INDETERMINATE',
      '100 CZK, INDETERMINATE',
      `${amount}, ${availability}`,
    ),
    check(
      'the first HTML shows the amount and states that availability is uncertain',
      shownPrice && shownAvailability,
      '100,00 Kč and Dostupnost není jistá',
      `price shown ${shownPrice}, uncertain availability shown ${shownAvailability}`,
    ),
  ];
  return { artifacts, checks };
});

const restoreEnglish = Effect.fn('E1.restoreEnglish')(function* restoreEnglish(context: RunContext) {
  const artifacts: Artifact[] = [];
  const checks: Check[] = [];
  const paths = yield* deploymentOfRun(context, PATHS);
  const english = publishedPage(context, PATHS, { language: 'en' });
  const czech = publishedPage(context, PATHS, { language: 'cs' });
  const revise = (revision: number, operation: 'ENABLE' | 'DISABLE') =>
    changeLanguage(context.acceptance, paths, revision, operation, 'en').pipe(
      Effect.mapError((failure) => failure.reason),
    );
  const disabledRevision = yield* revise(provisionedRevision(paths.fixture), 'DISABLE');
  const disabledPaths = [english.path, ...english.formerPaths];
  const disabledAnswers = yield* Effect.forEach(
    disabledPaths,
    (path) => visit(context, 'E1-01', paths, { ...english, path }, 'disabled English route'),
    { concurrency: 'unbounded', discard: false },
  );
  for (const { artifact, response } of disabledAnswers) {
    artifacts.push(artifact);
    checks.push(
      neverStored('disabled English route', response),
      check(
        'a disabled language discloses no page or redirect',
        response.status === 404 && headerValues(response, 'location').length === 0,
        '404 without Location',
        String(response.status),
      ),
    );
  }
  const sibling = yield* visit(context, 'E1-01', paths, czech, 'unchanged Czech route while English is off');
  artifacts.push(sibling.artifact);
  const active = readPage(sibling.response.body);
  checks.push(
    check(
      'Czech canonical survives without English hreflang',
      sibling.response.status === 200 &&
        show(active.canonical) === urlOf(czech) &&
        !active.alternates.some(({ hreflang }) => hreflang === 'en'),
      urlOf(czech),
      show(active.canonical),
    ),
  );
  const enabledRevision = yield* revise(disabledRevision, 'ENABLE');
  const restored = yield* visit(context, 'E1-01', paths, english, 'English enabled again on the same process');
  artifacts.push(restored.artifact);
  const canonical = show(readPage(restored.response.body).canonical);
  checks.push(
    neverStored('re-enabled English route', restored.response),
    check(
      're-enabling advances the Registry revision',
      enabledRevision > disabledRevision,
      `after ${disabledRevision}`,
      String(enabledRevision),
    ),
    check(
      're-enabled English retains its canonical',
      restored.response.status === 200 && canonical === urlOf(english),
      urlOf(english),
      canonical,
    ),
  );
  yield* context.restart(PATHS);
  const cold = yield* visit(context, 'E1-01', paths, english, 'first English request after a process restart');
  artifacts.push(cold.artifact);
  const afterRestart = show(readPage(cold.response.body).canonical);
  checks.push(
    check(
      'a fresh process serves the same English canonical',
      cold.response.status === 200 && afterRestart === urlOf(english),
      urlOf(english),
      afterRestart,
    ),
  );
  const movedAnswers = yield* Effect.forEach(
    english.formerPaths,
    (path) => visit(context, 'E1-01', paths, { ...english, path }, 'reserved alias after restart'),
    { concurrency: 'unbounded', discard: false },
  );
  for (const [index, moved] of movedAnswers.entries()) {
    const path = english.formerPaths[index] ?? '';
    artifacts.push(moved.artifact);
    const [location] = headerValues(moved.response, 'location');
    checks.push(
      check(
        `a fresh process redirects ${path} directly`,
        moved.response.status === 308 && location === urlOf(english),
        urlOf(english),
        location ?? 'missing',
      ),
    );
  }
  return { artifacts, checks };
});

const addSlovak = Effect.fn('E1.addSlovak')(function* addSlovak(context: RunContext) {
  const artifacts: Artifact[] = [];
  const checks: Check[] = [];
  const single = yield* deploymentOfRun(context, 'dep-single');
  const bare = publishedPage(context, 'dep-single');
  const original = yield* visit(context, 'E1-01', single, bare, 'the original unprefixed Czech page');
  const expanded = {
    ...single.fixture,
    languages: [...single.fixture.languages, { language: 'sk' as const, preferredHost: bare.host, urlSegment: 'sk' }],
  };
  const expandedEntry = { client: single.client, fixture: expanded };
  const created = yield* changeLanguage(
    context.acceptance,
    expandedEntry,
    provisionedRevision(single.fixture),
    'CREATE',
    'sk',
  ).pipe(Effect.mapError((f) => f.reason));
  const enabled = yield* changeLanguage(context.acceptance, expandedEntry, created, 'ENABLE', 'sk').pipe(
    Effect.mapError((f) => f.reason),
  );
  const retained = yield* visit(context, 'E1-01', single, bare, 'the unprefixed Czech page after enabling Slovak');
  const empty = yield* visit(
    context,
    'E1-01',
    single,
    { ...bare, language: 'sk', path: '/sk/sk-product/verejny-produkt' },
    'no automatic translation or URL',
  );
  artifacts.push(original.artifact, retained.artifact, empty.artifact);
  const unchanged = [original, retained].every(
    ({ response }) => response.status === 200 && show(readPage(response.body).canonical) === urlOf(bare),
  );
  checks.push(
    check(
      'adding a language keeps the unprefixed default canonical',
      unchanged,
      urlOf(bare),
      show(readPage(retained.response.body).canonical),
    ),
    check(
      'a language without a representation has no page or alternate',
      empty.response.status === 404 &&
        !readPage(retained.response.body).alternates.some((link) => link.hreflang === 'sk'),
      '404 without Slovak hreflang',
      String(empty.response.status),
    ),
  );
  yield* changeLanguage(context.acceptance, expandedEntry, enabled, 'DISABLE', 'sk').pipe(
    Effect.mapError((f) => f.reason),
  );
  return { artifacts, checks };
});

const firstGuest: AcceptanceRunner = {
  id: 'E1-01',
  run: Effect.fn('E1.E1-01')(function* firstGuestPage(context) {
    const deployment = yield* deploymentOfRun(context, MULTI);
    const artifacts: Artifact[] = [];
    const checks: Check[] = [];
    for (const { language, preferredHost } of deployment.fixture.languages) {
      const published = publishedPage(context, MULTI, { language });
      const mark = context.ownerCalls().length;
      const { artifact, response } = yield* visit(
        context,
        'E1-01',
        deployment,
        published,
        `the published Product address of ${preferredHost} (${language})`,
      );
      artifacts.push(artifact);
      checks.push(singleProductPage(context.ownerCalls().slice(mark), published));
      const facts = readPage(response.body);
      const name = yield* ownerName(context, deployment, published);
      const [product] = productsOf(facts);
      checks.push(
        check(`${preferredHost} answers the Product page`, response.status === 200, '200', String(response.status)),
        check(
          'the page shows the Product the address names',
          product?.name === name && facts.h1.includes(name),
          name,
          `JSON-LD ${product?.name ?? 'none'}, heading ${show(facts.h1)}`,
        ),
        check('the document states its language', facts.language === language, language, facts.language),
        check(
          'the canonical is the published address',
          show(facts.canonical) === urlOf(published),
          urlOf(published),
          show(facts.canonical),
        ),
        check(
          'no session, cookie or sign-in redirect',
          anonymous(response),
          'no Set-Cookie and no Location',
          show(
            response.headers
              .map(([header]) => header.toLowerCase())
              .filter((header) => header === 'set-cookie' || header === 'location'),
          ),
        ),
      );
    }
    const selected = yield* pricedGuest(context, deployment);
    artifacts.push(...selected.artifacts);
    checks.push(...selected.checks);
    // The global single-read checks above must stand alone. The language changes below use separate Tenants,
    // Registry journals, client Principals and deployment processes; each deployment's visits stay in order.
    // A failure in one chain must not interrupt the other's restart or final language change.
    const [pathsExit, singleExit] = yield* Effect.all(
      [Effect.exit(restoreEnglish(context)), Effect.exit(addSlovak(context))],
      { concurrency: 2 },
    );
    const paths = yield* pathsExit;
    const single = yield* singleExit;
    artifacts.push(...paths.artifacts, ...single.artifacts);
    checks.push(...paths.checks, ...single.checks);
    return { artifacts, checks };
  }),
};

const hosts: AcceptanceRunner = {
  id: 'E1-03',
  run: Effect.fn('E1.E1-03')(function* hostIsolation(context) {
    const artifacts: Artifact[] = [];
    const checks: Check[] = [];
    const refusals: { readonly body: string; readonly label: string; readonly status: number }[] = [];
    const surfaces: { readonly name: string; readonly text: string }[] = [];
    const controls = yield* Effect.forEach(
      context.deployments,
      (deployment) =>
        Effect.gen(function* ownHost() {
          const own = publishedPage(context, deployment.fixture.id);
          const served = yield* visit(context, 'E1-03', deployment, own, `${deployment.fixture.id} under its own host`);
          return { deployment, own, served };
        }),
      { concurrency: 3 },
    );
    for (const { deployment, own, served } of controls) {
      artifacts.push(served.artifact);
      surfaces.push({ name: `${deployment.fixture.id} own page`, text: served.response.body });
      checks.push(
        check(
          `${deployment.fixture.id} serves its own host`,
          served.response.status === 200,
          '200',
          String(served.response.status),
        ),
      );
      const stranger = deployment.hostHeader(`unknown-${deployment.fixture.id}.localhost`);
      const spoofed = {
        forwarded: `host=${deployment.hostHeader(own.host)};proto=https`,
        'x-forwarded-host': deployment.hostHeader(own.host),
      };
      const foreign = context.deployments
        .filter(({ fixture }) => fixture.id !== deployment.fixture.id)
        .flatMap(({ fixture }) => fixture.hosts);
      const attempts = [
        ['an unknown host', { host: stranger, path: own.path }],
        ['an unknown host spoofing an approved one', { headers: spoofed, host: stranger, path: own.path }],
        ...foreign.map(
          (host) =>
            [`the host ${host} of another deployment`, { host: deployment.hostHeader(host), path: own.path }] as const,
        ),
      ] as const;
      for (const [label, request] of attempts) {
        const { artifact, response } = yield* exchange(
          context,
          'E1-03',
          deployment,
          request,
          `${deployment.fixture.id} is asked with ${label}`,
        );
        artifacts.push(artifact);
        refusals.push({ body: response.body, label: `${deployment.fixture.id}: ${label}`, status: response.status });
        surfaces.push({ name: `${deployment.fixture.id}: ${label}`, text: response.body });
      }
    }
    const admitted = refusals.filter(({ status }) => status !== 404);
    const found = scanForLeaks(surfaces, runCanaries(context));
    checks.push(
      check(
        'every unknown, spoofed or foreign host is refused',
        admitted.length === 0,
        '404',
        show(admitted.map(({ label, status }) => `${label} ${status}`)),
      ),
      check(
        'every refusal is the same bytes, so none tells what exists',
        new Set(refusals.map(({ body }) => body)).size === 1,
        'one body',
        `${new Set(refusals.map(({ body }) => body)).size} bodies`,
      ),
      check(
        'no page or refusal holds a credential, token or id of the run',
        found.length === 0,
        'none',
        show(found.map(({ label, surface }) => `${label} in ${surface}`)),
      ),
    );
    return { artifacts, checks };
  }),
};

const metadata: AcceptanceRunner = {
  id: 'E1-10',
  run: Effect.fn('E1.E1-10')(function* publicMetadata(context) {
    const observe = Effect.fnUntraced(function* observe(id: string) {
      const artifacts: Artifact[] = [];
      const checks: Check[] = [];
      const deployment = yield* deploymentOfRun(context, id);
      const published = deployment.fixture.languages.map(({ language }) => publishedPage(context, id, { language }));
      const urls = published.map(urlOf).toSorted();
      for (const page of published) {
        const { artifact, response } = yield* visit(context, 'E1-10', deployment, page, `${id} in ${page.language}`);
        artifacts.push(artifact);
        const facts = readPage(response.body);
        const [product] = productsOf(facts);
        const alternates = facts.alternates.filter(({ hreflang }) => hreflang !== 'x-default');
        const fallback = facts.alternates.filter(({ hreflang }) => hreflang === 'x-default').map(({ href }) => href);
        const named = [facts.openGraph['og:url'] ?? 'none', product?.url ?? 'none'];
        checks.push(
          check(`${page.path} of ${page.host} answers`, response.status === 200, '200', String(response.status)),
          check(
            'the canonical is the published address',
            show(facts.canonical) === urlOf(page),
            urlOf(page),
            show(facts.canonical),
          ),
          check(
            'the alternates are exactly the published addresses of the languages',
            alternates
              .map(({ href }) => href)
              .toSorted()
              .join(' ') === urls.join(' '),
            urls.join(' '),
            show(alternates.map(({ href, hreflang }) => `${hreflang} ${href}`)),
          ),
          check(
            'x-default is one of them',
            fallback.every((href) => urls.includes(href)),
            'a published address or none',
            show(fallback),
          ),
          check(
            'Open Graph and JSON-LD name the canonical',
            named.every((url) => url === urlOf(page)),
            urlOf(page),
            show(named),
          ),
          check(
            'no image or offer is invented where no owner gave one',
            product !== undefined &&
              product.image === undefined &&
              product.offers === undefined &&
              facts.openGraph['og:image'] === undefined,
            'none',
            `image ${facts.openGraph['og:image'] ?? 'none'}, offers ${product?.offers === undefined ? 'none' : 'some'}`,
          ),
        );
      }
      return { artifacts, checks };
    });
    const observations = yield* Effect.forEach([MULTI, PATHS], (id) => observe(id), { concurrency: 2 });
    return {
      artifacts: observations.flatMap(({ artifacts }) => artifacts),
      checks: observations.flatMap(({ checks }) => checks),
    };
  }),
};

/** A price of zero or a stock statement a page would make, in any of the deployment's words or in its data. */
const COMMERCIAL_CLAIMS = [
  /\bInStock\b/u,
  /\b0(?:[,.]0+)?\s?(?:Kč|CZK|€|EUR)/u,
  /"(?:price|amount)"\s*:\s*"?0(?:\.0+)?"?\s*[,}]/u,
] as const;
const claimOf = (body: string) => COMMERCIAL_CLAIMS.map((claim) => claim.exec(body)?.[0]).find(Boolean);
interface ChosenVariant {
  /** A fault of Pricing, installed while the page is asked. */
  readonly fault?: { readonly interceptor: ShellInterceptor; readonly name: string };
  readonly label: string;
  readonly page: PublishedPage;
  readonly variantId: string;
}

/** One page with a chosen Variant: what it asked of Pricing and availability, and what it then claims. */
const chosenVariant = Effect.fn('E1.E1-16.chosen')(function* chosen(
  context: RunContext,
  deployment: StartedDeployment,
  { fault, label, page, variantId }: ChosenVariant,
) {
  const mark = context.ownerCalls().length;
  const asked = { ...page, path: `${page.path}?variant=${variantId}` };
  const visited =
    fault === undefined
      ? visit(context, 'E1-16', deployment, asked, label)
      : during(
          context.acceptance.world,
          fault.interceptor,
          visit(context, 'E1-16', deployment, asked, label, {
            fault: fault.name,
            point: 'the Shell interceptor on the relay to Pricing',
          }),
        );
  const { artifact, response } = yield* visited;
  const artifacts: Artifact[] = [artifact];
  const calls = context.ownerCalls().slice(mark);
  const purchase = selectedPurchase(calls, page.productId, variantId);
  for (const call of calls) {
    artifacts.push(yield* recordOwnerCall(context, 'E1-16', call, `${label}: what the page was answered`));
  }
  const [product] = productsOf(readPage(response.body));
  const claim = claimOf(response.body);
  const checks: Check[] = [
    check(`${label}: the page stays 200`, response.status === 200, '200', String(response.status)),
    check(`${label}: the Product is shown`, product !== undefined, 'a Product', product?.name ?? 'none'),
    check(
      `${label}: the page asked the price and was given no amount`,
      purchase !== null && !('amount' in purchase.price.price),
      'asked, answered without an amount',
      purchase?.price.price.outcome ?? `no matching purchase in ${calls.length} calls`,
    ),
    check(
      `${label}: the page asked the availability and was told of no stock`,
      purchase?.availability.availability.outcome === 'INDETERMINATE',
      'asked, answered without stock',
      purchase?.availability.availability.outcome ?? `no matching purchase in ${calls.length} calls`,
    ),
    check(
      `${label}: there is no Offer`,
      product !== undefined && product.offers === undefined,
      'none',
      product?.offers === undefined ? 'none' : 'some',
    ),
    check(`${label}: there is no price of zero or stock claim`, claim === undefined, 'none', claim ?? 'none'),
  ];
  return { artifacts, checks };
});

/**
 * A chosen Variant asks its price and its availability. No availability owner runs in this world, so availability is
 * unknown throughout. Pricing holds no price for the Product the path-language storefront alone shows, and is made to
 * fail for the one Product it does hold a price for.
 */
const withoutCommerce: AcceptanceRunner = {
  id: 'E1-16',
  run: Effect.fn('E1.E1-16')(function* optionalAbsent(context) {
    const artifacts: Artifact[] = [];
    const checks: Check[] = [];
    const { narrowed, priced } = context.acceptance;
    const paths = yield* deploymentOfRun(context, PATHS);
    for (const { language } of paths.fixture.languages) {
      const unpriced = yield* chosenVariant(context, paths, {
        label: `${language}: Pricing holds no price for the chosen Variant`,
        page: publishedPage(context, PATHS, { language, state: 'NARROWED' }),
        variantId: narrowed.product.variantIds[0] ?? '',
      });
      artifacts.push(...unpriced.artifacts);
      checks.push(...unpriced.checks);
    }
    const deployment = yield* deploymentOfRun(context, MULTI);
    for (const { language } of deployment.fixture.languages) {
      const failed = yield* chosenVariant(context, deployment, {
        fault: { interceptor: answeringOwner('pricing', 503), name: 'the Pricing owner answers 503' },
        label: `${language}: the Pricing owner fails for the chosen Variant`,
        page: publishedPage(context, MULTI, { language }),
        variantId: priced.variantId,
      });
      artifacts.push(...failed.artifacts);
      checks.push(...failed.checks);
      const mark = context.ownerCalls().length;
      const { artifact, response } = yield* visit(
        context,
        'E1-16',
        deployment,
        publishedPage(context, MULTI, { language }),
        `${language}: no Variant is chosen`,
      );
      artifacts.push(artifact);
      const calls = context.ownerCalls().slice(mark);
      const answer = pageAnswer(calls[0]);
      checks.push(
        check(
          'the single product page read requested the optional note and omitted the absent selection',
          calls.length === 1 &&
            answer?.page.product?.productId === publishedPage(context, MULTI, { language }).productId &&
            answer?.query.get('productUses')?.split(',').includes(`TENANT:${PRODUCT_NOTE_USE_KEY}`) === true &&
            answer.page.texts?.some(({ content }) => content.useKey === PRODUCT_NOTE_USE_KEY) === false &&
            response.status === 200,
          'one complete page without the note',
          `${String(calls.length)} calls, HTTP ${String(response.status)}`,
        ),
      );
    }
    return { artifacts, checks };
  }),
};

export const e1PageRunners: readonly AcceptanceRunner[] = [firstGuest, hosts, metadata, withoutCommerce];
