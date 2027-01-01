import "server-only";
import { randomBytes } from "node:crypto";
import { Option } from "effect";
import { Headers as HttpHeaders, HttpTraceContext } from "effect/http";
import { workUnitAsyncStorage } from "next/dist/server/app-render/work-unit-async-storage.external";
import { isDetached } from "./channel";

/**
 * The trace identifier of a valid W3C `traceparent`. Nothing else the caller sent travels on: no `tracestate`, baggage,
 * parent or sampling flag.
 */
export const traceIdOf = (traceparent: string | null): string | undefined =>
  Option.getOrUndefined(
    HttpTraceContext.w3c(HttpHeaders.fromRecordUnsafe({ traceparent: traceparent ?? "" })),
  )?.traceId;

/**
 * The trace of the request this work belongs to. Detached work (a shared answer, its renewal) belongs to no request.
 * Next's request store is read instead of `headers()`, which would make a static page dynamic; a prerender has none.
 */
export const requestTraceId = (): string | undefined => {
  const unit = workUnitAsyncStorage.getStore();
  return isDetached() || unit?.type !== "request"
    ? undefined
    : traceIdOf(unit.headers.get("traceparent"));
};

/**
 * The `traceparent` of one upstream call. The storefront decides the sampling: always sampled, as the edge samples a
 * request that names no trace, so a visitor can neither hide a request nor change how others are sampled.
 */
export const upstreamTraceparent = (traceId: string): string =>
  `00-${traceId}-${randomBytes(8).toString("hex")}-01`;
