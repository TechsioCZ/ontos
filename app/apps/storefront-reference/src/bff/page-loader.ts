import type { PageView } from '@app/storefront-foundation/render/view';
import { useHonoContext } from '@modern-js/server-runtime';
import { Effect, flow, Option } from 'effect';

import { serverRuntime } from '../runtime/server-effect-runtime.ts';
import { encodeAudience } from '../search/search-wire.ts';
import type { SearchAudienceSchema } from '../search/search-wire.ts';
import { audienceOf } from './search-audience.ts';
import { releasedPageOf } from './page-handoff.ts';

/** What a route renders: the verified view the gate released for this request, or nothing when it released none. */
export interface LoadedPage {
  readonly audience: typeof SearchAudienceSchema.Encoded;
  readonly view?: PageView | undefined;
}

/**
 * The loader of every storefront route, which runs on the server only. It reads nothing from any owner and resolves
 * nothing: it waits for the one view the gate's reads built and renders that. A request the gate answered, refused or
 * never released has no view, and its render is discarded with the answer.
 */
export const loadReleasedPage = flow(
  () =>
    Effect.suspend(() => {
      const context = useHonoContext();
      const audience = encodeAudience(audienceOf(context.req.raw.headers));
      return releasedPageOf(context).pipe(
        Effect.map((page): LoadedPage => ({ audience, view: Option.getOrUndefined(page) })),
      );
    }),
  serverRuntime.runPromise,
);
