import { subscribe } from "node:diagnostics_channel";
import { IncomingMessage, ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { Schema } from "effect";

// The warm-up reads what only the next shopper or a crawler needs. A shopper who waits for a page now goes first: every
// background read runs in the same owner process that also answers the page.

/** The warm-up's own requests, which never count as a shopper. */
export const WARM_UP_AGENT = "ontos-akros-storefront-warmup";
const LOOK_EVERY_MS = 100;
/** A busy shop still gets its feeds and its next pages: a step waits at most this long. */
const LONGEST_WAIT_MS = 5000;

/** What Node publishes when a request arrives, as far as this file reads it. */
const isRequestStart = Schema.is(
  Schema.Struct({
    request: Schema.instanceOf(IncomingMessage),
    response: Schema.instanceOf(ServerResponse),
  }),
);
/** This module as the instrumentation hook takes it: loaded in the Node runtime only. */
export interface ShopperRequests {
  readonly behindShoppers: () => Promise<void>;
  readonly followShoppers: () => void;
  readonly WARM_UP_AGENT: string;
}
const waiting = new Set<ServerResponse>();

/** Follows the requests this server answers. Call it once per process. */
export const followShoppers = () => {
  subscribe("http.server.request.start", (message) => {
    if (!isRequestStart(message)) {
      return;
    }
    const { request, response } = message;
    if (request.headers["user-agent"] === WARM_UP_AGENT) {
      return;
    }
    waiting.add(response);
    response.once("close", () => {
      waiting.delete(response);
    });
  });
};

/** Resolves at the first moment when no shopper waits for an answer, and always within the limit. */
export const behindShoppers = async (left = LONGEST_WAIT_MS): Promise<void> => {
  if (waiting.size === 0 || left <= 0) {
    return;
  }
  await delay(LOOK_EVERY_MS, undefined, { ref: false });
  await behindShoppers(left - LOOK_EVERY_MS);
};
