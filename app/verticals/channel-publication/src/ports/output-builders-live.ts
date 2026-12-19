import { Effect, Layer } from 'effect';
import type { Context } from 'effect';

import { feedOutputBuilder } from '../feeds/build.ts';
import type { FeedBuildRequirements } from '../feeds/build.ts';
import { sitemapOutputBuilder } from '../sitemap/build.ts';
import type { SitemapBuildRequirements } from '../sitemap/build.ts';
import { OutputBuilders, outputBuildersByContext } from './output-builder.ts';
import type { OutputBuilder } from './output-builder.ts';
import { withReadScope } from '../owners/read-memos.ts';
import { withPortReuse } from './reuse.ts';

type BuilderServices = FeedBuildRequirements | SitemapBuildRequirements;

/**
 * The lifecycle's one builder: the sitemap builder for sitemap contexts and the feed builder for feed contexts, chosen by
 * the context tag, over the services both builders read.
 */
export const outputBuildersOver = (services: Context.Context<BuilderServices>): OutputBuilder => {
  // The covered owner ports may answer from the previous pass of the running build (`refresh/incremental.ts`).
  const reusing = withPortReuse(services);
  const builders = outputBuildersByContext({
    FeedContext: feedOutputBuilder(reusing),
    SitemapContext: sitemapOutputBuilder(reusing),
  });
  // What the owners answer is kept for the one build that asks it and for no other (#2244).
  return { build: (request) => withReadScope(builders.build(request)) };
};

/**
 * `OutputBuilders` with every input of both builders left as a requirement, so a composition that does not bind one does
 * not compile; a test binds test ports, and the production composition binds the unavailable ones.
 */
export const OutputBuildersLive: Layer.Layer<OutputBuilders, never, BuilderServices> = Layer.effect(
  OutputBuilders,
  Effect.context<BuilderServices>().pipe(Effect.map(outputBuildersOver)),
);
