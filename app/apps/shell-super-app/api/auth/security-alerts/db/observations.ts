import type { staffSecurityEvents } from '../../db/schema.ts';

/** One browser as its evidence describes it. The client states all of it, so it supports a suspicion and proves none. */
export interface SeenClient {
  readonly address: string | null;
  readonly browser: string | null;
  readonly deviceId: string | null;
  readonly fingerprint: string | null;
  /** What evidence version 2 takes the client for; null in version 1. */
  readonly kind: 'api' | 'browser' | 'mcp' | 'server' | null;
  readonly platform: string | null;
}

export interface TrailEvent {
  readonly at: number;
  /** Null without request evidence: no HTTP request caused the event. */
  readonly client: SeenClient | null;
  readonly databaseApplication: string | null;
  readonly databaseRole: string | null;
  readonly failureCode: string | null;
  readonly id: string;
  readonly initiatorUserId: string | null;
  readonly kind: (typeof staffSecurityEvents.$inferSelect)['kind'];
  /** Refusals of any source dropped since the last sample, because too many sources came at once. */
  readonly overflow: number;
  /** Events of one request share it. */
  readonly requestId: string | null;
  readonly sessionId: string | null;
  readonly subjectDigest: string | null;
  readonly userId: string | null;
  /** How many refusals this sampled event stands for. */
  readonly weight: number;
}

/** A browser one account has signed in from, and when it first did. */
export interface KnownClient {
  readonly browser: string | null;
  readonly deviceId: string | null;
  readonly firstAt: number;
  readonly platform: string | null;
  readonly userId: string;
}

/** A browser one session acted from. Only sessions seen with more than one are observed. */
export interface SessionClient {
  readonly address: string | null;
  readonly browser: string | null;
  readonly deviceId: string | null;
  readonly firstAt: number;
  readonly lastAt: number;
  readonly platform: string | null;
  readonly sessionId: string;
}

interface Reader {
  readonly principalId: string;
  readonly sessionId: string | null;
  readonly tenantId: string;
}

/** What one session read about customers on one day in Prague. Opening the same list again counts once. */
export interface CustomerReads extends Reader {
  readonly day: string;
  readonly details: number;
  readonly firstAt: number;
  readonly lastAt: number;
  readonly records: number;
}

export interface PersonalDataExport extends Reader {
  readonly authMethod: string;
  readonly contextRef: string;
  readonly events: number;
  readonly exportKey: string;
  readonly firstAt: number;
  readonly lastAt: number;
  readonly records: number;
  /** The same principal ran the same export before, within the history. */
  readonly repeated: boolean;
}

export interface SecurityObservations {
  readonly accountByDigest: ReadonlyMap<string, string>;
  readonly accountBySession: ReadonlyMap<string, string>;
  /** The days `customerReads` is compared with, of the same principals. */
  readonly customerReadHistory: readonly CustomerReads[];
  readonly customerReads: readonly CustomerReads[];
  readonly exports: readonly PersonalDataExport[];
  readonly knownClients: readonly KnownClient[];
  /** When the trail began to name devices; null before the first such sign-in. */
  readonly recordedSince: number | null;
  readonly sessionClients: readonly SessionClient[];
  readonly trail: readonly TrailEvent[];
}
