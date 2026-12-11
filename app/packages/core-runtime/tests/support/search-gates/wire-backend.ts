import { NodeSocket, NodeSocketServer } from '@effect/platform-node';
import { PgTypes } from '@effect/sql-pg';
import { Effect, Match, Option, Queue, Result } from 'effect';
import { NetAddress } from 'effect/net';
import { Socket } from 'effect/socket';

import { searchCostClient, searchCostDispatches } from '../search-cost-recorder.ts';
import type { SearchCostDispatches, SearchCostSessionStream } from '../search-cost-recorder.ts';

/*
 * A responding PostgreSQL backend for the hop gates (F-5, P-8): the server side of the wire over
 * loopback socket pairs, answering every statement the way a scripted `responder` says, in the
 * binary result format the driver reads. Unlike the recorder's own scripted backend it returns
 * rows, so real Core code (the governed opener, the structured page read, the evidence settlement)
 * runs to completion on it while the recorder counts every query cycle at the stream the driver
 * writes to. Nothing here measures time.
 *
 * The driver's client is built by `searchCostClient`, never multiplexed and without prepared
 * statements, so every statement is one Parse / Bind / Describe / Execute / Sync cycle whose
 * columns the backend describes afresh.
 */

/** A JSON value of a `jsonb` cell. */
export type SearchGateJson =
  | boolean
  | number
  | string
  | null
  | readonly SearchGateJson[]
  | { readonly [key: string]: SearchGateJson };

/** A value of one cell, encoded with the codec of its column's OID. */
export type SearchGateValue = SearchGateJson | bigint | Date;

/** One column of an answer: its name and the PostgreSQL type OID its values are encoded as. */
export interface SearchGateColumn {
  readonly name: string;
  readonly oid: number;
}

/** What the backend answers one statement with: rows of a described result, or a SQLSTATE. */
export type SearchGateAnswer =
  | { readonly code: string; readonly kind: 'error' }
  | {
      readonly columns: readonly SearchGateColumn[];
      readonly kind: 'rows';
      readonly rows: readonly (readonly SearchGateValue[])[];
    };

/** Answers one statement text; the text is test memory only. */
export type SearchGateResponder = (text: string) => SearchGateAnswer;

/** A typed cell of a scripted row. */
export interface SearchGateCell {
  readonly oid: number;
  readonly value: SearchGateValue;
}

const { OID } = PgTypes;

/** Typed cells for the answers a gate scripts. */
export const searchGateCell = {
  bool: (value: boolean | null): SearchGateCell => ({ oid: OID.bool, value }),
  int4: (value: number | null): SearchGateCell => ({ oid: OID.int4, value }),
  int8: (value: bigint | null): SearchGateCell => ({ oid: OID.int8, value }),
  jsonb: (value: SearchGateJson): SearchGateCell => ({ oid: OID.jsonb, value }),
  text: (value: string | null): SearchGateCell => ({ oid: OID.text, value }),
  timestamptz: (value: Date | null): SearchGateCell => ({ oid: OID.timestamptz, value }),
} as const;

/**
 * An answer of `rows`, each a record of named cells; the first row describes the columns, in the
 * record's key order. A select through the query builder reads its columns by position, so its
 * record must list them in the statement's order.
 */
export const searchGateRows = (rows: readonly Readonly<Record<string, SearchGateCell>>[]): SearchGateAnswer => {
  const [first] = rows;
  const columns = Object.entries(first ?? {}).map(([name, { oid }]) => ({ name, oid }));
  return {
    columns,
    kind: 'rows',
    rows: rows.map((row) => columns.map(({ name }) => row[name]?.value ?? null)),
  };
};

/** A statement that returns no rows (an insert, a set, a transaction control). */
export const SEARCH_GATE_NO_ROWS: SearchGateAnswer = { columns: [], kind: 'rows', rows: [] };

const LATIN1 = 'latin1';
const LOOPBACK = '127.0.0.1';
const PROTOCOL_3 = 196_608;
const IDLE = 'I';
const IN_TRANSACTION = 'T';
const FAILED = 'E';
/** A script whose value its declared type cannot encode is answered as a server failure, never as a row. */
const UNENCODABLE = 'XX000';
const LEADING_COMMENTS = /^(?:\s|\/\*[^]*?\*\/)*/u;
const OPENING: ReadonlySet<string> = new Set(['BEGIN', 'START']);
const CLOSING: ReadonlySet<string> = new Set(['ABORT', 'COMMIT', 'END', 'ROLLBACK']);
const SAVEPOINT_ROLLBACK = /\bto\b/iu;
const ROWS_COMMANDS: ReadonlySet<string> = new Set(['SELECT', 'WITH']);
const NOTHING = Buffer.alloc(0);

const int16 = (value: number): Buffer => {
  const bytes = Buffer.alloc(2);
  bytes.writeInt16BE(value);
  return bytes;
};
const int32 = (value: number): Buffer => {
  const bytes = Buffer.alloc(4);
  bytes.writeInt32BE(value);
  return bytes;
};
const terminated = (text: string): Buffer => Buffer.from(`${text}\u0000`, 'utf-8');
const message = (type: string, ...parts: readonly Buffer[]): Buffer => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from(type, LATIN1), int32(body.length + 4), body]);
};
const readyForQuery = (status: string): Buffer => message('Z', Buffer.from(status, LATIN1));
const errorResponse = (code: string): Buffer =>
  message(
    'E',
    Buffer.from('S', LATIN1),
    terminated('ERROR'),
    Buffer.from('C', LATIN1),
    terminated(code),
    Buffer.from('M', LATIN1),
    terminated('scripted refusal'),
    Buffer.alloc(1),
  );

/** The NUL-terminated string at `from` and the offset after it; an empty string past the end. */
const stringAt = (body: Buffer, from: number): readonly [string, number] => {
  const end = body.indexOf(0, from);
  return end === -1 ? ['', body.length] : [body.toString('utf-8', from, end), end + 1];
};
const commandOf = (text: string): string => (text.replace(LEADING_COMMENTS, '').split(/[\s;]/u)[0] ?? '').toUpperCase();
const statusAfter = (status: string, text: string): string => {
  const command = commandOf(text);
  if (OPENING.has(command) || (command === 'ROLLBACK' && SAVEPOINT_ROLLBACK.test(text))) {
    return IN_TRANSACTION;
  }
  return CLOSING.has(command) ? IDLE : status;
};

/** The RowDescription of `columns`, every column in the binary format. */
const rowDescription = (columns: readonly SearchGateColumn[]): Buffer =>
  message(
    'T',
    int16(columns.length),
    ...columns.flatMap(({ name, oid }) => [
      terminated(name),
      int32(0),
      int16(0),
      int32(oid),
      int16(-1),
      int32(-1),
      int16(1),
    ]),
  );

/** One encoded cell: its length and bytes, or -1 for null; none when its codec refuses the value. */
const encodedCell = (value: SearchGateValue, oid: number): Option.Option<Buffer> => {
  if (value === null) {
    return Option.some(int32(-1));
  }
  const encoded = PgTypes.encode(value, oid);
  return Result.isFailure(encoded)
    ? Option.none()
    : Option.some(Buffer.concat([int32(encoded.success.length), Buffer.from(encoded.success)]));
};

/** One DataRow; none when a cell cannot be encoded. */
const dataRow = (columns: readonly SearchGateColumn[], row: readonly SearchGateValue[]): Option.Option<Buffer> =>
  Option.map(Option.all(columns.map(({ oid }, index) => encodedCell(row[index] ?? null, oid))), (cells) =>
    message('D', int16(columns.length), ...cells),
  );

interface BackendSession {
  /** The answer described for the portal being executed, computed at Describe. */
  answer: Option.Option<SearchGateAnswer>;
  /** The statement text of the cycle being received. */
  current: string;
  failed: boolean;
  readonly named: Map<string, string>;
  status: string;
  unnamed: string;
}

const refuse = (session: BackendSession, code: string): Buffer => {
  session.failed = true;
  session.status = session.status === IDLE ? IDLE : FAILED;
  return errorResponse(code);
};

const describe = (session: BackendSession, responder: SearchGateResponder): Buffer => {
  const answer = responder(session.current);
  session.answer = Option.some(answer);
  if (answer.kind === 'error') {
    return refuse(session, answer.code);
  }
  return answer.columns.length === 0 ? message('n') : rowDescription(answer.columns);
};

const execute = (session: BackendSession, responder: SearchGateResponder, cycles: string[]): Buffer => {
  const answer = Option.getOrElse(session.answer, () => responder(session.current));
  session.answer = Option.none();
  cycles.push(session.current);
  if (answer.kind === 'error') {
    return refuse(session, answer.code);
  }
  const rows = Option.all(answer.rows.map((row) => dataRow(answer.columns, row)));
  if (Option.isNone(rows)) {
    return refuse(session, UNENCODABLE);
  }
  session.status = statusAfter(session.status, session.current);
  const command = commandOf(session.current);
  const tag = ROWS_COMMANDS.has(command) ? `SELECT ${String(answer.rows.length)}` : command;
  return Buffer.concat([...rows.value, message('C', terminated(tag))]);
};

const parse = (session: BackendSession, body: Buffer): Buffer => {
  const [name, next] = stringAt(body, 0);
  const [query] = stringAt(body, next);
  if (name === '') {
    session.unnamed = query;
  } else {
    session.named.set(name, query);
  }
  session.current = query;
  return message('1');
};

const bind = (session: BackendSession, body: Buffer): Buffer => {
  const [, next] = stringAt(body, 0);
  const [name] = stringAt(body, next);
  session.current = name === '' ? session.unnamed : (session.named.get(name) ?? '');
  return message('2');
};

const simpleQuery = (session: BackendSession, cycles: string[], body: Buffer): Buffer => {
  const [query] = stringAt(body, 0);
  session.status = statusAfter(session.status, query);
  cycles.push(query);
  return Buffer.concat([message('C', terminated(commandOf(query))), readyForQuery(session.status)]);
};

/** The reply to one typed frontend message; nothing for a message skipped after an error. */
const reply = (
  session: BackendSession,
  responder: SearchGateResponder,
  cycles: string[],
  type: string,
  body: Buffer,
): Buffer => {
  if (type === 'S') {
    session.failed = false;
    session.answer = Option.none();
    return readyForQuery(session.status);
  }
  if (session.failed) {
    return NOTHING;
  }
  return Match.value(type).pipe(
    Match.when('P', () => parse(session, body)),
    Match.when('B', () => bind(session, body)),
    Match.when('D', () => describe(session, responder)),
    Match.when('E', () => execute(session, responder, cycles)),
    Match.when('C', () => message('3')),
    Match.when('Q', () => simpleQuery(session, cycles, body)),
    Match.orElse(() => NOTHING),
  );
};

/** The backend side of one session: the reply to each chunk the driver writes. */
const backendSession = (responder: SearchGateResponder, cycles: string[]) => {
  const session: BackendSession = {
    answer: Option.none(),
    current: '',
    failed: false,
    named: new Map(),
    status: IDLE,
    unnamed: '',
  };
  let pending = Buffer.alloc(0);
  let startup = true;
  const complete = (): number => {
    const header = startup ? 4 : 5;
    const length = pending.length < header ? 0 : pending.readInt32BE(header - 4) + header - 4;
    return pending.length < length ? 0 : length;
  };
  const answerFirst = (length: number): Buffer => {
    if (!startup) {
      return reply(session, responder, cycles, pending.toString(LATIN1, 0, 1), pending.subarray(5, length));
    }
    if (pending.readInt32BE(4) !== PROTOCOL_3) {
      return NOTHING;
    }
    startup = false;
    return Buffer.concat([message('R', int32(0)), message('K', int32(1), int32(2)), readyForQuery(IDLE)]);
  };
  return (chunk: Uint8Array): Buffer => {
    pending = Buffer.concat([pending, chunk]);
    const replies: Buffer[] = [];
    let length = complete();
    while (length > 0) {
      replies.push(answerFirst(length));
      pending = pending.subarray(length);
      length = complete();
    }
    return Buffer.concat(replies);
  };
};

/** Serves one session on the dialled end of a socket pair until it closes. */
const serveSession = (socket: Socket.Socket, responder: SearchGateResponder, cycles: string[]) =>
  Effect.scoped(
    Effect.gen(function* serveGateSession() {
      const pull = yield* Socket.readerBytes(socket);
      const { write } = yield* socket.writer;
      const receive = backendSession(responder, cycles);
      const answer = (bytes: Buffer) => (bytes.length > 0 ? write(bytes) : Effect.void);
      return yield* pull.pipe(
        Effect.flatMap((chunks) => answer(Buffer.concat(chunks.map(receive)))),
        Effect.forever,
      );
    }),
  ).pipe(Effect.catchTag('SocketError', () => Effect.void));

export interface SearchGateBackend {
  /** Opens the next prepared session stream; a stream past the prepared ones is already destroyed. */
  readonly connect: () => SearchCostSessionStream;
  /** The statement text of every executed query cycle, in order; test memory only. */
  readonly cycles: readonly string[];
}

/**
 * A responding backend for the scope of a test, over loopback socket pairs: the driver's session
 * stream is the accepted end of a pair, the backend serves the dialled end. It trusts every login
 * and answers every statement through `responder`. `sessions` are prepared (the client's own and
 * spares, for example for a cancel request); one more is closed at once and answers every later
 * `connect`.
 */
export const searchGateBackend = (responder: SearchGateResponder, sessions = 3) =>
  Effect.gen(function* listenGateBackend() {
    const cycles: string[] = [];
    const accepted = yield* Queue.unbounded<SearchCostSessionStream>();
    const server = yield* NodeSocketServer.make({ host: LOOPBACK, port: 0 });
    const keepAccepted = Effect.serviceOption(NodeSocket.NetSocket).pipe(
      Effect.flatMap((stream) =>
        Option.isSome(stream) ? Queue.offer(accepted, stream.value.resume()) : Effect.die('No accepted stream'),
      ),
      Effect.andThen(Effect.never),
    );
    yield* server.run(() => keepAccepted).pipe(Effect.forkScoped);
    const { address } = server;
    if (!NetAddress.isInetAddress(address)) {
      return yield* Effect.die('The gate backend must bind one loopback TCP port');
    }
    const pair = Effect.gen(function* dialGateSession() {
      const dialled = yield* NodeSocket.makeNet({ host: LOOPBACK, port: address.port });
      yield* serveSession(dialled, responder, cycles).pipe(Effect.forkScoped);
      return yield* Queue.take(accepted);
    });
    const ready = [...(yield* Effect.replicateEffect(pair, sessions))];
    const exhausted = yield* pair;
    exhausted.destroy();
    const backend: SearchGateBackend = { connect: () => ready.shift() ?? exhausted, cycles };
    return backend;
  });

const GATE_LOGIN = 'search_gate';

/**
 * An observed client of `backend` (`searchCostClient`): no multiplexing and no prepared
 * statements, so every statement is one fully described query cycle the recorder counts.
 */
export const searchGateClient = (
  backend: SearchGateBackend,
  dispatches: SearchCostDispatches = searchCostDispatches(),
) =>
  searchCostClient(
    { database: GATE_LOGIN, prepare: false, ssl: false, username: GATE_LOGIN },
    backend.connect,
    dispatches,
  ).pipe(Effect.orDie);
