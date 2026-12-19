import { Effect, Layer, Predicate } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { PublicationTargetIdSchema } from '../../../src/domain/identifiers.ts';
import type { PublicationTargetId } from '../../../src/domain/identifiers.ts';
import { OutputBuilders, outputBuildersByContext } from '../../../src/ports/output-builder.ts';
import type { BuildOutcome } from '../../../src/ports/output-builder.ts';
import { OutputBuildersLive } from '../../../src/ports/output-builders-live.ts';
import { composedBuilderInputs } from '../../support/composed-world.fixture.ts';
import { productionPortsLive } from '../../support/production-ports.fixture.ts';
import {
  buildRequestFor,
  contextOf,
  feedConfigurationOf,
  offer,
  selectionOf,
  uuid,
} from '../../support/feed-world.fixture.ts';
import { expectTagged } from '../../support/tagged.ts';
import { homepage } from '../../support/sitemap-world.fixture.ts';
import type { SitemapWorld } from '../../support/sitemap-world.fixture.ts';
import { sitemapContext } from '../domain/fixtures.ts';
import type { FeedContext } from '../../../src/domain/context.ts';
import type { FeedConfiguration } from '../../../src/feeds/configuration.ts';

/*
 * #1728, #1729, #1733: the lifecycle's one `OutputBuilders` serves a sitemap and every feed by context tag. With test
 * owners it builds each of them (a D27-layer proof, never an integrated PASS); with the production composition every
 * owner is unavailable, so each build ends as a `NotBuilt` and nothing is published; a context without a builder is
 * `CONTEXT_NOT_SERVED`.
 */

const OUTPUTS = ['GOOGLE_MERCHANT', 'HEUREKA', 'ZBOZI'] as const;
const targetOf = (output: (typeof OUTPUTS)[number]): PublicationTargetId =>
  PublicationTargetIdSchema.make(uuid(OUTPUTS.indexOf(output) + 900));

const sitemapWorld: SitemapWorld = {
  inventory: [{ language: 'cs', route: homepage, url: 'https://obchod.cz/' }],
  scopes: [{ host: 'obchod.cz', languages: ['cs'], pathPrefix: '/' }],
};
const offers = [1, 2].map((n) => offer(selectionOf({ variantId: uuid(100 + n) })));

const configurations = Effect.all(
  OUTPUTS.map((output) =>
    feedConfigurationOf(output).pipe(Effect.map((configuration) => [targetOf(output), configuration] as const)),
  ),
).pipe(Effect.map((pairs): ReadonlyMap<string, FeedConfiguration> => new Map(pairs)));

const testComposition = Layer.unwrap(
  configurations.pipe(
    Effect.orDie,
    Effect.map((byTarget) =>
      OutputBuildersLive.pipe(Layer.provide(composedBuilderInputs(sitemapWorld, offers, byTarget))),
    ),
  ),
);

const feedRequest = (context: FeedContext) => buildRequestFor(context, targetOf(context.output));

const stoppedAs = (outcome: BuildOutcome) =>
  Predicate.isTagged(outcome, 'NotBuilt') ? [outcome.reason, outcome.code] : [];

const built = (outcome: BuildOutcome) => (Predicate.isTagged(outcome, 'Built') ? outcome : undefined);

describe('The composed OutputBuilders (#1728, #1729)', () => {
  it.effect('builds a sitemap and each feed through one OutputBuilders, chosen by the context tag', () =>
    Effect.gen(function* composed() {
      const builders = yield* OutputBuilders;
      const sitemap = built(yield* builders.build(buildRequestFor(sitemapContext())));
      expect(sitemap?.artifacts.map(({ kind }) => kind)).toEqual(['SITEMAP_INDEX', 'SITEMAP_PART']);
      expect(sitemap?.report).toMatchObject({ ineligible: [], missing: [] });
      for (const output of OUTPUTS) {
        const feed = built(yield* builders.build(feedRequest(contextOf(output))));
        expect({ items: feed?.itemCount, kinds: feed?.artifacts.map(({ kind }) => kind), output }).toEqual({
          items: 2,
          kinds: ['FEED'],
          output,
        });
        // What the operator is told about a feed travels with it, and claims only D27's own issuance.
        expect(feed?.report?.receiver?.claim).toBe('OWN_ISSUANCE_ONLY');
        expect(feed?.report?.registrationScopeKey).toBeDefined();
      }
    }).pipe(Effect.provide(testComposition)),
  );

  it.effect('answers CONTEXT_NOT_SERVED for a context no builder serves, and never falls back to another builder', () =>
    Effect.gen(function* unserved() {
      const feedOnly = outputBuildersByContext({
        FeedContext: { build: () => Effect.die('a feed builder is never asked to build a sitemap') },
      });
      const outcome = yield* feedOnly.build(buildRequestFor(sitemapContext()));
      expectTagged(outcome, 'NotBuilt', { code: 'CONTEXT_NOT_SERVED', reason: 'CONTEXT_NOT_SERVED' });
      expectTagged(yield* outputBuildersByContext({}).build(feedRequest(contextOf('HEUREKA'))), 'NotBuilt', {
        reason: 'CONTEXT_NOT_SERVED',
      });
    }),
  );

  it.effect('builds nothing with the production composition: every owner is unavailable and nothing is published', () =>
    Effect.gen(function* production() {
      const builders = yield* OutputBuilders;
      const requests = [buildRequestFor(sitemapContext()), ...OUTPUTS.map((output) => feedRequest(contextOf(output)))];
      const outcomes = yield* Effect.all(requests.map((request) => builders.build(request)));
      // The sitemap is stopped by its unavailable address owner, every feed by its unavailable feed state: the same
      // seam, each with its own finer code.
      expect(outcomes.map(stoppedAs)).toEqual([
        ['MANDATORY_FACT_UNVERIFIABLE', 'EVIDENCE_MISSING'],
        ...OUTPUTS.map(() => ['MANDATORY_FACT_UNVERIFIABLE', 'FEED_STATE_REFUSED']),
      ]);
      for (const outcome of outcomes) {
        // An outage is never an empty set: only NO_ELIGIBLE_ITEMS may end a published revision, and it is never reached here.
        expect(Predicate.isTagged(outcome, 'NotBuilt') ? outcome.reason : '').not.toBe('NO_ELIGIBLE_ITEMS');
        expect(Predicate.isTagged(outcome, 'NotBuilt') ? outcome.evidence : undefined).toEqual([]);
      }
    }).pipe(Effect.provide(productionPortsLive)),
  );
});
