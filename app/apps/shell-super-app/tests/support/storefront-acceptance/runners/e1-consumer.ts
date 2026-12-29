import {
  StorefrontAddressesResponseSchema,
  verifiedVariantUrl,
} from '../../../../../../packages/storefront-url-contracts/src/apis/storefront-addresses.ts';
import { registryRead } from '../consumers.ts';
import { deploymentOfRun } from './e1-deployment.ts';
import { Effect, Predicate, Result, Schema } from 'effect';

import { commandScopeOf } from '../addresses.ts';
import { readPage } from '../html.ts';
import { check } from '../scenario.ts';
import type { Artifact, Check } from '../scenario.ts';
import { contentUseKeys } from '../world.ts';
import { openConsumer } from './consumer-api.ts';
import type { Consumer, Lookup } from './consumer-api.ts';
import type { AcceptanceRunner, RunContext } from './context.ts';
import { ask, locationIs, show, statusIs } from './observe.ts';
import { publishedPage } from './published.ts';
import { publishOwnText } from './texts-of-run.ts';

/*
 * E1-11 and E1-25: what a consumer of addresses reads of a deployment with its Shell-issued identity. A reference has one
 * public link per language or says why it has none, and a consumer that heard nothing rebuilds what it holds from the
 * inventory, the notices of the changes made while it read, and a new reading of what they name.
 */

const MULTI = 'dep-multi';
const UNKNOWN_PRODUCT = '00000000-0000-4000-8000-000000000000';
/** The most pages of two facts a pass of this run's addresses can take before it is not ending. */
const MOST_PAGES = 40;

const answerOf = ({ outcome, reason, url }: Lookup) => `${outcome} ${reason ?? url ?? ''}`.trim();

const resolvesTo = (label: string, expected: string, answer: Lookup): Check =>
  check(
    `${label} has the one link ${expected}`,
    answer.outcome === 'RESOLVED' && answer.url === expected,
    `RESOLVED ${expected}`,
    answerOf(answer),
  );

const refusedAs = (label: string, reasons: readonly string[], answer: Lookup): Check =>
  check(
    `${label} has no link and says why`,
    answer.outcome === 'NOT_RESOLVED' && answer.url === undefined && reasons.includes(answer.reason ?? ''),
    `NOT_RESOLVED ${reasons.join(' or ')}`,
    answerOf(answer),
  );

const textPageOf = (context: RunContext, key: string, language: string) =>
  context.textPages.find((page) => page.deployment === MULTI && page.key === key && page.language === language) ?? {
    host: '',
    path: '/not-published',
  };

const contentLookup = (consumer: Consumer, contentId: string, useKey: string, language: string, note: string) =>
  consumer.lookup(`/contents/${encodeURIComponent(useKey)}`, { contentId, contentScope: 'TENANT', language }, note);

const oneLinkPerReference: AcceptanceRunner = {
  id: 'E1-11',
  run: Effect.fn('E1.E1-11')(function* linksOfReferences(context) {
    const artifacts: Artifact[] = [];
    const checks: Check[] = [];
    const consumer = yield* openConsumer(context, 'E1-11', MULTI);
    const czech = publishedPage(context, MULTI, { language: 'cs' });
    const slovak = publishedPage(context, MULTI, { language: 'sk' });
    const czechUrl = `https://${czech.host}${czech.path}`;
    const slovakUrl = `https://${slovak.host}${slovak.path}`;
    const product = `/products/${czech.productId}`;

    // Read each language independently. The repeated Czech read still follows the first one, and all four
    // lookups finish before the Registry changes. These are direct edge calls, not deployment renders.
    const [variantId = ''] = context.acceptance.shown[0].variantIds;
    const [cs, sk] = yield* Effect.all(
      [
        consumer.lookup(product, { alternates: 'true', language: 'cs' }, 'the Product in Czech'),
        consumer.lookup(product, { language: 'sk' }, 'the Product in Slovak'),
      ],
      { concurrency: 2 },
    );
    const [again, variant] = yield* Effect.all(
      [
        consumer.lookup(product, { language: 'cs' }, 'the Product in Czech, asked again'),
        consumer.lookup(`${product}/variants/${variantId}`, { language: 'cs' }, 'one Variant of the Product'),
      ],
      { concurrency: 2 },
    );
    artifacts.push(cs.artifact, again.artifact, sk.artifact);
    const alternates = (cs.answer.alternates?.alternates ?? []).map(({ language, url }) => `${language} ${url}`);
    checks.push(
      resolvesTo('the Product in Czech', czechUrl, cs.answer),
      resolvesTo('the Product in Czech asked again', czechUrl, again.answer),
      resolvesTo('the Product in Slovak', slovakUrl, sk.answer),
      check(
        'the Slovak alternate of the Czech link is the Slovak link',
        alternates.includes(`sk ${slovakUrl}`),
        `sk ${slovakUrl}`,
        show(alternates),
      ),
    );
    artifacts.push(variant.artifact);
    const { search } = consumer.deployment.client;
    if (search === undefined) {
      return yield* Effect.fail('No Search reader');
    }
    const address = yield* registryRead(
      context.acceptance.world,
      search.secret,
      { _tag: 'LINKS', language: 'cs', productIds: [czech.productId] },
      commandScopeOf(consumer.deployment).application,
    );
    if (address.status !== 200) {
      return yield* Effect.fail(`Registry Search lookup returned ${address.status}`);
    }
    const exact = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(StorefrontAddressesResponseSchema))(
      address.text,
    ).pipe(Effect.mapError(() => 'Invalid Registry link response'));
    if (!Predicate.isTagged(exact, 'LINKS')) {
      return yield* Effect.fail('Registry did not confirm the links');
    }
    const primary = exact.links.find((link) => link.productId === czech.productId)?.url;
    const selection = verifiedVariantUrl(exact, czech.productId, variantId);
    checks.push(
      check(
        'D24 and the independent Search workload agree on the canonical and selection',
        primary === cs.answer.url && selection === variant.answer.url && selection !== null,
        `${cs.answer.url}, ${variant.answer.url}`,
        `${primary}, ${selection}`,
      ),
      resolvesTo('a Variant', `${czechUrl}?variant=${variantId}`, variant.answer),
    );

    const published = textPageOf(context, 'published', 'cs');
    const [text, home] = yield* Effect.all(
      [
        contentLookup(
          consumer,
          context.acceptance.contents.published,
          contentUseKeys.published,
          'cs',
          'a published text for its page use',
        ),
        consumer.lookup('/contents', { language: 'cs' }, 'the homepage'),
      ],
      { concurrency: 2 },
    );
    artifacts.push(text.artifact, home.artifact);
    checks.push(
      resolvesTo('a Content page', `https://${published.host}${published.path}`, text.answer),
      resolvesTo('the homepage', `https://${czech.host}/cs`, home.answer),
    );

    // The Category has an address too, so that the refusal is of its kind and not of an unknown address.
    const [{ categoryId: category }] = context.acceptance.shown;
    const { client } = consumer.deployment;
    const addressed = yield* context.operate(MULTI, [
      {
        ...commandScopeOf(consumer.deployment),
        host: czech.host,
        idempotencyKey: 'assign:category:cs',
        kind: 'ASSIGN',
        language: 'cs',
        path: '/cs/cs-category/kategorie',
        target: {
          categoryRef: {
            moduleId: 'commerce.catalog',
            resourceId: category,
            resourceType: 'commerce.catalog.product-category',
            tenantId: client.tenantId,
          },
          kind: 'PRODUCT_CATEGORY',
        },
      },
    ]);
    checks.push(
      check('the Category is given an address', addressed.code === 0, 'exit 0', addressed.output.slice(-200)),
    );
    const categoryPath = `/products/${encodeURIComponent('/cs/cs-category/kategorie')}`;
    const refusals = [
      { label: 'a hidden Product', reasons: ['UNKNOWN'], route: `/products/${context.acceptance.hidden.productId}` },
      { label: 'an unknown Product', reasons: ['UNKNOWN'], route: `/products/${UNKNOWN_PRODUCT}` },
      { label: 'a Product Category', reasons: ['UNKNOWN'], route: categoryPath },
    ];
    const productAnswers = yield* Effect.forEach(
      refusals,
      ({ label, reasons, route }) =>
        Effect.gen(function* lookupRefusal() {
          const { answer, artifact } = yield* consumer.lookup(
            route,
            route === categoryPath ? {} : { language: 'cs' },
            label,
          );
          return { answer, artifact, label, reasons };
        }),
      { concurrency: 3 },
    );
    for (const { answer, artifact, label, reasons } of productAnswers) {
      artifacts.push(artifact);
      checks.push(refusedAs(label, reasons, answer));
    }
    const texts = [
      { key: 'draft', label: 'a text never published', language: 'cs', reasons: ['UNKNOWN'] },
      { key: 'withdrawn', label: 'a withdrawn text', language: 'cs', reasons: ['UNKNOWN'] },
      { key: 'missingLanguage', label: 'a text without Slovak', language: 'sk', reasons: ['UNKNOWN'] },
    ] as const;
    const textAnswers = yield* Effect.forEach(
      texts,
      ({ key, label, language, reasons }) =>
        Effect.gen(function* lookupRefusal() {
          const { answer, artifact } = yield* contentLookup(
            consumer,
            context.acceptance.contents[key],
            contentUseKeys[key],
            language,
            label,
          );
          return { answer, artifact, label, reasons };
        }),
      { concurrency: 3 },
    );
    for (const { answer, artifact, label, reasons } of textAnswers) {
      artifacts.push(artifact);
      checks.push(refusedAs(label, reasons, answer));
    }

    // The link is a page, and the page states that link as its own.
    const page = yield* ask(context, 'E1-11', consumer.deployment, czech.host, { path: czech.path }, 'the link');
    artifacts.push(page.artifact);
    const canonical = readPage(page.response.body).canonical.join(', ');
    checks.push(
      statusIs(czech.path, 200, page.response),
      check('the page states the link as its canonical', canonical === czechUrl, czechUrl, canonical),
    );
    return { artifacts, checks };
  }),
};

// Refuse this Read only in the isolated acceptance database. Keep every other owner online.
const whileStoreRefuses = <Value, Failure, Requirements>(
  context: RunContext,
  inside: Effect.Effect<Value, Failure, Requirements>,
) => {
  const { world } = context.acceptance;
  return Effect.acquireUseRelease(
    world.sql(
      'revoke execute on function storefront_registry.read_scoped_storefront_addresses(uuid,jsonb) from ontos_runtime',
    ),
    () => inside,
    () =>
      world.sql(
        'grant execute on function storefront_registry.read_scoped_storefront_addresses(uuid,jsonb) to ontos_runtime',
      ),
  );
};

const rebuiltFromInventory: AcceptanceRunner = {
  id: 'E1-25',
  run: Effect.fn('E1.E1-25')(function* coldStart(context) {
    const { world } = context.acceptance;
    const deployment = yield* deploymentOfRun(context, MULTI);
    const { publication } = deployment.client;
    if (publication === undefined) {
      return yield* Effect.fail('Missing publication credential');
    }
    const text = yield* publishOwnText(context, 'obnova-soupisu', 'Nově vydaný text');
    const { host, path } = text.page;
    const destination = `${path}-presunuto`;
    const { application } = commandScopeOf(deployment);
    const query = { _tag: 'INVENTORY', area: { host, pathPrefix: '/' }, limit: 2 };
    const inventory = Effect.fn('E1.inventory')(function* read(
      cursor?: Extract<typeof StorefrontAddressesResponseSchema.Type, { readonly _tag: 'PAGE' }>['cursor'],
    ) {
      const result = yield* registryRead(
        world,
        publication.secret,
        cursor === undefined ? query : { ...query, cursor },
        application,
      );
      if (result.status !== 200) {
        return yield* Effect.fail(`Registry inventory refused: ${result.status}`);
      }
      return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(StorefrontAddressesResponseSchema))(
        result.text,
      ).pipe(Effect.mapError(() => 'Invalid inventory response'));
    });
    const first = yield* inventory();
    if (!Predicate.isTagged(first, 'PAGE')) {
      return yield* Effect.fail('Cold traversal returned no cursor');
    }
    yield* text.moveTo(destination);
    const conflict = yield* inventory(first.cursor);
    const restart = yield* inventory();
    if (!Predicate.isTagged(restart, 'PAGE')) {
      return yield* Effect.fail('No continuation after address move');
    }
    const outage = yield* whileStoreRefuses(context, inventory(restart.cursor).pipe(Effect.result));
    const rows = new Map<string, string>();
    let page: typeof StorefrontAddressesResponseSchema.Type = restart;
    for (let i = 0; i < MOST_PAGES; i += 1) {
      if (
        (!Predicate.isTagged(page, 'PAGE') && !Predicate.isTagged(page, 'COMPLETE')) ||
        page.revision !== restart.revision
      ) {
        return yield* Effect.fail('Inconsistent inventory after retry');
      }
      for (const row of page.addresses) {
        if (row.host !== host || rows.has(row.path)) {
          return yield* Effect.fail('Repeated or foreign address');
        }
        rows.set(row.path, row.disposition);
      }
      if (Predicate.isTagged(page, 'COMPLETE')) {
        break;
      }
      page = yield* inventory(page.cursor);
    }
    const missing = [...context.pages, ...context.textPages].filter(
      (item) => item.deployment === MULTI && item.host === host && !rows.has(item.path),
    );
    const moved = yield* ask(
      context,
      'E1-25',
      deployment,
      host,
      { path: destination },
      'rebuilt canonical after missing the change signal',
    );
    const former = yield* ask(context, 'E1-25', deployment, host, { path }, 'previously recorded address');
    return {
      artifacts: [moved.artifact, former.artifact],
      checks: [
        check('the stale page is refused', Predicate.isTagged(conflict, 'CONFLICT'), 'CONFLICT', conflict._tag),
        check(
          'an unavailable reader cannot complete a pass',
          Result.isFailure(outage) || Predicate.isTagged(outage.success, 'UNAVAILABLE'),
          'failure or UNAVAILABLE',
          Result.isFailure(outage) ? 'failure' : outage.success._tag,
        ),
        check(
          'the restarted inventory ends at the new revision',
          Predicate.isTagged(page, 'COMPLETE') && restart.revision > first.revision && missing.length === 0,
          'COMPLETE with every fixture address',
          `${page._tag}, ${missing.length} missing`,
        ),
        check(
          'inventory preserves the old path and new canonical',
          rows.get(path) === 'PERMANENT' && rows.get(destination) === 'CANONICAL',
          'PERMANENT, CANONICAL',
          `${rows.get(path)}, ${rows.get(destination)}`,
        ),
        statusIs(destination, 200, moved.response),
        statusIs(path, 308, former.response),
        locationIs(path, `https://${host}${destination}`, former.response),
      ],
    };
  }),
};

export const e1ConsumerRunners: readonly AcceptanceRunner[] = [oneLinkPerReference, rebuiltFromInventory];
