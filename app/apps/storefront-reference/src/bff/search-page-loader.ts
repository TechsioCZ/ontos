import { useHonoContext } from '@modern-js/server-runtime';
import { Effect, flow } from 'effect';
import { serverRuntime } from '../runtime/server-effect-runtime.ts';
import { searchStateOf } from '../search/search-url.ts';
import type { SearchUrlRead } from '../search/search-url.ts';
import { encodeAudience } from '../search/search-wire.ts';
import type { SearchAudienceSchema } from '../search/search-wire.ts';
import { audienceOf } from './search-audience.ts';

export interface LoadedSearchPage {
  readonly audience: typeof SearchAudienceSchema.Encoded;
  readonly initial: SearchUrlRead;
}
export const loadSearchPage = flow(
  () =>
    Effect.sync((): LoadedSearchPage => {
      const request = useHonoContext().req.raw;
      return {
        audience: encodeAudience(audienceOf(request.headers)),
        initial: searchStateOf(new URL(request.url).search),
      };
    }),
  serverRuntime.runPromise,
);
