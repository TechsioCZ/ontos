import { inspect } from 'node:util';

import { leaksOfTelemetry } from '@app/core-runtime/testing/telemetry-surface-scan';
import { Effect } from 'effect';
import { expect } from 'effect-rstest';

import { PORTAL_PASSWORD } from './commerce-storefront-customer.ts';
import { storefrontCorrelationId } from './commerce-storefront-world.ts';
import type { Answer, Unit, World } from './commerce-storefront-world.ts';

/*
 * What a composed proof of the Commerce Storefront API leaves behind (#1426; #1427 rows SEC-01 and SEC-02): the logs of
 * every process, the values the run handled that none of them nor any refusal may repeat, and the owners' records of
 * the Reads one correlation id followed.
 */

/** The message of the edge's request record. */
export const edgeRequestRecord = 'Commerce storefront request';

/** What a suite handled that no log or refusal may repeat, and every refusal it was answered. */
export interface Ledger {
  readonly refusals: string[];
  readonly secrets: Map<string, string>;
}

export const makeLedger = (): Ledger => ({ refusals: [], secrets: new Map() });

export const remember = (ledger: Ledger, name: string, value: string) => {
  if (value.length >= 8) {
    ledger.secrets.set(value, name);
  }
};

export const seen = (ledger: Ledger, answer: Answer) => {
  if (answer.status >= 400) {
    ledger.refusals.push(`${answer.text} ${[...answer.headers].join(' ')}`);
  }
  return answer;
};

/** Every value of the session cookie, so that neither the cookie nor its token alone may appear anywhere. */
export const rememberSession = (ledger: Ledger, cookie: string) => {
  remember(ledger, 'session cookie', cookie);
  for (const pair of cookie.split('; ')) {
    const value = pair.slice(pair.indexOf('=') + 1);
    remember(ledger, 'session value', value);
    remember(ledger, 'session value', decodeURIComponent(value));
    remember(ledger, 'session token', decodeURIComponent(value).split('.')[0] ?? '');
  }
};

/** The visitor's own technical Guest cookie, whole and by value: the edge knows no such session and must never repeat it. */
export const rememberGuestCookie = (ledger: Ledger, cookie: string) => {
  remember(ledger, 'guest cookie', cookie);
  remember(ledger, 'guest cookie value', cookie.slice(cookie.indexOf('=') + 1));
};

export const rememberAccessToken = (ledger: Ledger, bearer: string) => {
  remember(ledger, 'access token', bearer);
  remember(ledger, 'access token signature', bearer.split('.')[2] ?? '');
};

export const rememberClient = (ledger: Ledger, client: World['storefront']) => {
  remember(ledger, 'client secret', client.secret);
  remember(ledger, 'client basic credential', Buffer.from(`${client.principalId}:${client.secret}`).toString('base64'));
};

const secretSettings = /(?:API_KEY|CURSOR_KEY|PRESHARED_KEY|AUTH_SECRET|DATABASE_URL|DATABASE_ADMIN_URL)$/u;

/** Remembers every secret setting a process is started with. */
export const rememberEnvironment = (ledger: Ledger, environment: Readonly<Record<string, string>>) => {
  for (const [name, value] of Object.entries(environment)) {
    if (secretSettings.test(name)) {
      remember(ledger, name, value);
    }
  }
  return environment;
};

/** A `unitEnvironment` of `makeWorld` that changes nothing and remembers each process's secret settings. */
export const rememberingEnvironment =
  (ledger: Ledger) => (_unit: Unit, environment: Readonly<Record<string, string>>) =>
    rememberEnvironment(ledger, environment);

/**
 * The world with every storefront call remembered: the credentials it sent and any refusal it was answered. The
 * portal password, the module keys and the clients of the world are remembered at once.
 */
export const recordingWorld = (world: World, ledger: Ledger): World => {
  remember(ledger, 'portal password', PORTAL_PASSWORD);
  for (const client of [world.edgeModule, world.customerModule]) {
    remember(ledger, 'module key', client.secret);
  }
  for (const client of [world.storefront, ...world.additionalStorefronts]) {
    rememberClient(ledger, client);
  }
  return {
    ...world,
    storefrontCall: (call) => {
      rememberAccessToken(ledger, call.bearer);
      if (call.cookie !== undefined) {
        rememberSession(ledger, call.cookie);
      }
      if (call.guestCookie !== undefined) {
        rememberGuestCookie(ledger, call.guestCookie);
      }
      return world.storefrontCall(call).pipe(Effect.map((answer) => seen(ledger, answer)));
    },
  };
};

/** Everything the Shell, which runs in this process, logs while the case runs. */
export const captureShellLog = (lines: string[]) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const originals = (['debug', 'error', 'info', 'log', 'warn'] as const).map(
        (method) => [method, console[method]] as const,
      );
      for (const [method, original] of originals) {
        console[method] = (...args: readonly unknown[]) => {
          lines.push(inspect(args, { breakLength: Number.POSITIVE_INFINITY, depth: 8, maxStringLength: null }));
          original(...args);
        };
      }
      return originals;
    }),
    (originals) =>
      Effect.sync(() => {
        for (const [method, original] of originals) {
          console[method] = original;
        }
      }),
  );

/** The log of every process of the world, and the Shell's. */
export const logsOf = (world: World, shellLines: readonly string[]) =>
  Effect.forEach([...world.processes], ([unit, child]) =>
    child.transcript.pipe(Effect.map((text): readonly [source: string, text: string] => [unit, text])),
  ).pipe(Effect.map((logs) => [...logs, ['shell', shellLines.join('\n')] as const]));

export const logOf = (logs: readonly (readonly [string, string])[], source: string) =>
  logs.find(([name]) => name === source)?.[1] ?? '';

/** The log entries of one process under one correlation id that hold a message. */
export const entriesOf = (transcript: string, correlationId: string, message: string) =>
  transcript
    .split(/^(?=\[\d{2}:\d{2}:\d{2}\.\d{3}\] )/mu)
    .filter((entry) => entry.includes(message) && entry.includes(`'${correlationId}'`));

/**
 * SEC-02: no credential, session or personal value in any log of any process, or in any refusal. `exercised` names the
 * processes the suite sent requests through: the scan of each must be of a live log.
 */
export const keepsSecretsOutOfLogs = (
  ledger: Ledger,
  logs: readonly (readonly [string, string])[],
  exercised: readonly string[],
) => {
  expect(ledger.secrets.size).toBeGreaterThan(20);
  const found: string[] = [];
  for (const [value, name] of ledger.secrets) {
    for (const [source, text] of logs) {
      if (text.includes(value)) {
        found.push(`${name} in the log of ${source}`);
      }
    }
    if (ledger.refusals.some((refusal) => refusal.includes(value))) {
      found.push(`${name} in a refusal`);
    }
  }
  for (const [source, text] of logs) {
    // Any signed assertion, whether or not this suite held it.
    if (/eyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{20,}/u.test(text)) {
      found.push(`a signed token in the log of ${source}`);
    }
  }
  expect([...new Set(found)]).toStrictEqual([]);
  for (const source of exercised) {
    // The edge keeps the URL path, which holds personal identifiers, out of the platform's request log: its own request
    // record, which names the route key, is the live entry of its log.
    expect(logOf(logs, source), source).toContain(
      source === 'commerce-storefront-api' ? edgeRequestRecord : 'Sent HTTP response',
    );
  }
};

/**
 * SEC-02: the span and metric surface a process exports, as an exporter would read it, repeats no value of the ledger
 * (credentials, sessions, module keys, personal values, and the profile and Counterparty identifiers a URL path carries)
 * and no signed token. The processes of the world export no span (the native tracer keeps none) and register no metric of
 * their own; the Shell's metric registry runs in the suite's own process, so what it holds is scanned here, and the
 * edge's own spans and metrics are scanned at its real HTTP boundary (`channel-boundary-limits.test.ts`).
 */
export const keepsSecretsOutOfTelemetry = (ledger: Ledger, surface: string) => {
  expect(ledger.secrets.size).toBeGreaterThan(0);
  expect(leaksOfTelemetry(ledger.secrets, new Map(), surface)).toStrictEqual([]);
};

/**
 * The negative control of that scan: a server span that kept the URL path, as the platform's server span does for a host tracer,
 * is caught by it for every identifier of the ledger named as a path identifier.
 */
export const expectsPathIdentifierToBeCaught = (ledger: Ledger) => {
  const identifiers = [...ledger.secrets].filter(([, name]) => /\bid$/u.test(name));
  expect(identifiers.length, 'a path identifier in the ledger').toBeGreaterThan(0);
  for (const [value, name] of identifiers) {
    const span = JSON.stringify({ attributes: { 'url.path': `/storefront/v1/retail-profiles/${value}/addresses` } });
    expect(leaksOfTelemetry(ledger.secrets, new Map(), span)).toContain(`${name} in the telemetry`);
  }
};

/** A correlation id no other request of the run carries, for a request whose records are looked up. */
export const followedCorrelationId = (name: string) =>
  Effect.sync(() => `${storefrontCorrelationId}-${name}-${globalThis.crypto.randomUUID().slice(0, 8)}`);

interface ServedRead {
  readonly readKey: string;
  readonly unit: Unit;
}

/**
 * SEC-01: each named owner recorded, under the request's correlation id, that it served the named Read. Core's read
 * evidence holds no correlation id, so this record is how the owner's side of a Read is found.
 */
export const expectServedReads = (
  logs: readonly (readonly [string, string])[],
  correlationId: string,
  served: readonly ServedRead[],
) => {
  for (const { readKey, unit } of served) {
    const records = entriesOf(logOf(logs, unit), correlationId, 'A governed Read was served');
    expect(records.join('\n'), `${unit} ${readKey}`).toContain(`'${readKey}'`);
  }
};

/** One printed `key: value,` line of a log record, without its quotes and comma. */
const fieldOf = (line: string) => {
  const colon = line.indexOf(': ');
  const value = line.slice(colon + 2).replaceAll("'", '');
  return [line.slice(0, colon).trim(), value.endsWith(',') ? value.slice(0, -1) : value] as const;
};

/** The request records the edge wrote under one correlation id; `raw` is the printed entry, lists included. */
export const recordsOf = (transcript: string, correlationId: string): Record<string, string>[] =>
  entriesOf(transcript, correlationId, `${edgeRequestRecord} {`).map((entry) => ({
    ...Object.fromEntries(
      entry
        .split('\n')
        .filter((line) => line.startsWith(' '))
        .map(fieldOf),
    ),
    raw: entry,
  }));

/** Every owner a followed request called, in the order the edge asked them, as its record lists them. */
export const expectOwnersCalled = (record: Readonly<Record<string, string>> | undefined, owners: readonly string[]) => {
  const listed = owners.map((owner) => `'${owner}'`).join(', ');
  expect(record?.['raw']?.replaceAll(/\s+/gu, ' ')).toContain(`ownersCalled: [ ${listed} ]`);
};

/** What each governed owner writes under a request's correlation id: a Read served or not, an Action not completed, a refusal. */
const ownerRecordMessages = [
  'A governed Read was served',
  'A governed Read did not succeed',
  'A governed Read was refused at principal authentication',
  'A governed Action was refused at principal authentication',
  'An Action request did not succeed',
] as const;

/** The owners an edge record lists as called, in the order it lists them. */
const ownersListedBy = (record: Readonly<Record<string, string>> | undefined) => {
  const listed = /ownersCalled: \[(?<listed>[^\]]*)\]/u.exec(record?.['raw'] ?? '')?.groups?.['listed'] ?? '';
  return [...listed.matchAll(/'(?<owner>[^']+)'/gu)].map((found) => found.groups?.['owner'] ?? '');
};

/**
 * SEC-03: one followed request of a route resolves from its correlation id alone: the edge wrote one record that names
 * the route, and every owner it lists as called wrote its own record under the same id.
 */
export const expectRouteRecorded = (
  logs: readonly (readonly [string, string])[],
  followed: { readonly correlationId: string; readonly routeKey: string },
) => {
  const { correlationId, routeKey } = followed;
  const records = recordsOf(logOf(logs, 'commerce-storefront-api'), correlationId);
  expect(records, `${routeKey} ${correlationId}`).toHaveLength(1);
  expect(records[0], routeKey).toMatchObject({ routeKey });
  const owners = ownersListedBy(records[0]);
  expect(owners.length, `${routeKey} calls an owner`).toBeGreaterThan(0);
  for (const owner of owners) {
    const written = ownerRecordMessages.flatMap((message) => entriesOf(logOf(logs, owner), correlationId, message));
    expect(written.length, `${routeKey}: no record of ${owner} under ${correlationId}`).toBeGreaterThan(0);
  }
  return owners;
};
