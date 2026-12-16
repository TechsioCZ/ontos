import type { PageView } from '@app/storefront-foundation/render/view';
import { Deferred, Effect, Option } from 'effect';

/**
 * How the page the gate released reaches the route that renders it, and nothing else does. The guard starts the
 * framework's render of a request at once and decides the request beside it; the route's loader waits here for the one
 * verified `PageView` the gate's reads built, and renders only that. A request the gate answered, refused or never released
 * releases none, so a render that was started for it finds no page and is discarded with the answer. A hand-off settles
 * once: the first release wins and every later one changes nothing.
 */
export type PageHandoff = Deferred.Deferred<Option.Option<PageView>>;

export const newPageHandoff: Effect.Effect<PageHandoff> = Deferred.make<Option.Option<PageView>>();

/** Hands the page over, or none. */
export const releasePage = (handoff: PageHandoff, page: Option.Option<PageView>) =>
  Deferred.succeed(handoff, page).pipe(Effect.asVoid);

/** The name under which the guard leaves the hand-off in the request's own context, where the framework's server keeps it per request. */
export const PAGE_HANDOFF_KEY = 'storefrontPageHandoff';

/** The request's context, as far as reading the hand-off goes. */
export interface HandoffContext {
  readonly get: (key: typeof PAGE_HANDOFF_KEY) => PageHandoff | undefined;
}

/**
 * The verified page of the request whose context this is; none when the gate released none or the request has no hand-off.
 * The hand-off travels in the request's own context (the guard sets it, a route's loader reads it with the framework's
 * `useHonoContext`), the framework's documented way from a server middleware to a loader. A module-level store would be two
 * stores: the guard is loaded from the server's files and the loader is bundled into the framework's own server bundle.
 */
export const releasedPageOf = (context: HandoffContext): Effect.Effect<Option.Option<PageView>> => {
  const handoff = context.get(PAGE_HANDOFF_KEY);
  return handoff === undefined ? Effect.succeed(Option.none<PageView>()) : Deferred.await(handoff);
};
