import { Effect, Layer } from 'effect';

import { feedOutputBuilder } from '../../src/feeds/build.ts';
import type { FeedBuildRequirements } from '../../src/feeds/build.ts';
import { OutputBuilders } from '../../src/ports/output-builder.ts';
import { sitemapOutputBuilder } from '../../src/sitemap/build.ts';
import type { SitemapBuildRequirements } from '../../src/sitemap/build.ts';

/** Only the sitemap builder as `OutputBuilders`, so a sitemap test binds the inputs of a sitemap alone. */
export const SitemapOutputBuildersLive = Layer.effect(
  OutputBuilders,
  Effect.context<SitemapBuildRequirements>().pipe(Effect.map(sitemapOutputBuilder)),
);

/** Only the feed builder as `OutputBuilders`. */
export const FeedOutputBuildersLive = Layer.effect(
  OutputBuilders,
  Effect.context<FeedBuildRequirements>().pipe(Effect.map(feedOutputBuilder)),
);
