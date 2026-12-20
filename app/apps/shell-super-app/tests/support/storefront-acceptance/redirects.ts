import { Effect, Schema } from 'effect';

import { headerValue, rawRequest } from './raw-http.ts';
import type { RawResponse } from './raw-http.ts';

/*
 * The redirect graph of a public address: walked by hand, one hop at a time, so every hop is its own exchange and the
 * walk can say what a browser would never show: a cycle, a chain, a hop to another host, a Location that is not an
 * http(s) URL or that leaves the hosts the deployments admit.
 */

const RedirectKindSchema = Schema.Literals(['PERMANENT', 'TEMPORARY']);
type RedirectKind = typeof RedirectKindSchema.Type;

const REDIRECT_KINDS = new Map<number, RedirectKind>([
  [301, 'PERMANENT'],
  [308, 'PERMANENT'],
  [302, 'TEMPORARY'],
  [303, 'TEMPORARY'],
  [307, 'TEMPORARY'],
]);

export interface Hop {
  /** The `host:port` of the request, as sent. */
  readonly host: string;
  readonly kind: RedirectKind | undefined;
  readonly location: string | undefined;
  readonly path: string;
  readonly response: RawResponse;
  readonly status: number;
}

const RedirectIssueSchema = Schema.Literals([
  'chain',
  'cross_host',
  'cycle',
  'invalid_location',
  'missing_location',
  'open_redirect',
  'scheme',
  'too_many_hops',
]);
type RedirectIssue = typeof RedirectIssueSchema.Type;

export interface RedirectWalk {
  readonly hops: readonly Hop[];
  /** Why the walk is not a clean permanent chain to a 2xx, empty when it is. */
  readonly issues: readonly RedirectIssue[];
  readonly terminal: Hop;
}

interface Address {
  readonly host: string;
  readonly path: string;
}

const hostName = (hostHeader: string) => hostHeader.replace(/:\d+$/u, '').toLowerCase();

interface Step {
  readonly issues: readonly RedirectIssue[];
  /** Where the walk goes on; null ends it. */
  readonly next: Address | null;
}

const stop = (...issues: readonly RedirectIssue[]): Step => ({ issues, next: null });

/** What a redirect hop asks the walk to do: follow it, or end with the reason it cannot be followed. */
const stepOf = (hop: Hop, admittedHosts: readonly string[], hopCount: number, maxHops: number): Step => {
  const { location } = hop;
  if (hop.kind === undefined) {
    return stop();
  }
  if (location === undefined) {
    return stop('missing_location');
  }
  if (!URL.canParse(location, `http://${hop.host}`)) {
    return stop('invalid_location');
  }
  const target = new URL(location, `http://${hop.host}`);
  const targetHost = target.hostname.toLowerCase();
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    return stop('scheme');
  }
  if (!admittedHosts.includes(targetHost)) {
    return stop('open_redirect');
  }
  if (hopCount >= maxHops) {
    return stop('too_many_hops');
  }
  return {
    issues: targetHost === hostName(hop.host) ? [] : ['cross_host'],
    next: {
      host: target.port === '' ? target.hostname : `${target.hostname}:${target.port}`,
      path: `${target.pathname}${target.search}`,
    },
  };
};

export interface WalkInput {
  /** The host names of the deployments: a hop elsewhere is an open redirect. */
  readonly admittedHosts: readonly string[];
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly maxHops?: number;
  readonly method?: string | undefined;
  readonly port: number;
  readonly start: Address;
}

/** Follows `Location` from a start address until a non-redirect answer, a repeated address, or `maxHops`. */
export const walkRedirects = Effect.fn('StorefrontAcceptance.walkRedirects')(function* walk(input: WalkInput) {
  const maxHops = input.maxHops ?? 8;
  const hops: Hop[] = [];
  const seen = new Set<string>();
  const issues: RedirectIssue[] = [];
  let current: Address | null = input.start;
  while (current !== null) {
    const here: Address = current;
    const key = `${hostName(here.host)}${here.path}`;
    if (seen.has(key)) {
      issues.push('cycle');
      current = null;
    } else {
      seen.add(key);
      const response = yield* rawRequest({
        headers: input.headers,
        host: here.host,
        method: input.method,
        path: here.path,
        port: input.port,
      });
      const hop: Hop = {
        host: here.host,
        kind: REDIRECT_KINDS.get(response.status),
        location: headerValue(response, 'location'),
        path: here.path,
        response,
        status: response.status,
      };
      hops.push(hop);
      const step = stepOf(hop, input.admittedHosts, hops.length, maxHops);
      issues.push(...step.issues);
      current = step.next;
    }
  }
  const redirects = hops.filter(({ kind }) => kind !== undefined);
  if (redirects.length > 1) {
    issues.push('chain');
  }
  const terminal = hops.at(-1);
  if (terminal === undefined) {
    return yield* Effect.die('A redirect walk has at least one hop');
  }
  return { hops, issues, terminal } satisfies RedirectWalk;
});
