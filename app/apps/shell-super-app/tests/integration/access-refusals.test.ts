import { randomUUID } from 'node:crypto';
import { loadDatabaseConnectionPair } from '@app/core-runtime';
import { eq, sql } from 'drizzle-orm';
import { Context, Effect, Layer, Logger } from 'effect';
import { HttpRouter, HttpServerResponse } from 'effect/http';
import { expect, it } from 'effect-rstest';
import { AccessRefusalsLive } from '../../api/auth/db/access-refusals.ts';
import { AuthDatabase, makeAuthDatabase } from '../../api/auth/db/client.ts';
import { staffSecurityEvents } from '../../api/auth/db/schema.ts';

it.live('records refused HTTP credentials outside the request without storing or logging their values', () =>
  Effect.scoped(
    Effect.gen(function* refusalTrail() {
      const connections = yield* loadDatabaseConnectionPair();
      const db = yield* makeAuthDatabase(connections.runtime);
      const admin = (yield* makeAuthDatabase(connections.admin)).executor;
      const marker = randomUUID();
      const logs: string[] = [];
      const own = eq(sql<string>`${staffSecurityEvents.requestEvidence}->>'userAgent'`, marker);
      const { dispose, handler } = HttpRouter.toWebHandler(
        Layer.mergeAll(
          AccessRefusalsLive.pipe(Layer.provide(Layer.succeed(AuthDatabase, db))),
          HttpRouter.add('GET', '/*', Effect.succeed(HttpServerResponse.empty({ status: 401 }))),
          Logger.layer([Logger.formatJson.pipe(Logger.map((line) => logs.push(line)))]),
        ),
      );
      yield* Effect.addFinalizer(() =>
        Effect.promise(dispose).pipe(Effect.andThen(admin.delete(staffSecurityEvents).where(own)), Effect.orDie),
      );
      const send = (path: string, headers: Record<string, string>) =>
        Effect.promise(() =>
          handler(
            new Request(`https://example.invalid${path}`, { headers: { ...headers, 'user-agent': marker } }),
            Context.makeUnsafe<unknown>(new Map()),
          ),
        );
      yield* send('/', {});
      yield* send('/api/symmy/v1/jobs', { 'x-api-key': 'FAKE_KEY_1' });
      yield* send('/api/symmy/v1/jobs', { 'x-api-key': 'FAKE_KEY_2' });
      for (const device of [randomUUID(), randomUUID()]) {
        const headers = { cookie: `ontos-device=${device}`, 'x-api-key': 'FAKE_KEY_3', 'x-real-ip': '192.0.2.1' };
        yield* send('/api/symmy/v1/jobs', headers);
        yield* send('/api/symmy/v1/jobs', headers);
      }
      yield* send('/mcp', { authorization: 'Bearer FAKE_TOKEN' });
      yield* send('/oauth/token', { authorization: 'Basic FAKE_BASIC' });
      yield* send('/read', { cookie: 'better-auth.session_token=FAKE_SESSION' });
      yield* send('/read', { authorization: 'Bearer FAKE_ASSERTION' });
      const rows = yield* admin.select().from(staffSecurityEvents).where(own);
      expect(
        rows.map((row) => row.failureCode).toSorted((left, right) => (left ?? '').localeCompare(right ?? '')),
      ).toEqual([
        'api_key_refused',
        'api_key_refused',
        'api_key_refused',
        'assertion_refused',
        'mcp_refused',
        'oauth_refused',
        'session_refused',
      ]);
      expect(rows.every((row) => row.kind === 'access_refused')).toBe(true);
      expect(JSON.stringify({ logs, rows })).not.toContain('FAKE_');
    }),
  ),
);
