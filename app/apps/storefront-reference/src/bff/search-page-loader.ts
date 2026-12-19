import { useHonoContext } from '@modern-js/server-runtime';
import { Effect, flow } from 'effect';
import { serverRuntime } from '../runtime/server-effect-runtime.ts';
import { searchStateOf } from '../search/search-url.ts';
import type { SearchUrlRead } from '../search/search-url.ts';
import type { SearchAudience } from '../search/search-wire.ts';
import { audienceOf } from './search-audience.ts';

export interface LoadedSearchPage {
  readonly audience: SearchAudience;
  readonly initial: SearchUrlRead;
}
export const loadSearchPage = flow(
  () =>
    Effect.sync((): LoadedSearchPage => {
      const request = useHonoContext().req.raw;
      return { audience: audienceOf(request.headers), initial: searchStateOf(new URL(request.url).search) };
    }),
  serverRuntime.runPromise,
);
