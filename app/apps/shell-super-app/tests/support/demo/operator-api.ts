import { randomUUID } from 'node:crypto';

import { expect } from 'e2e';
import { Effect, Redacted, Ref, Schema } from 'effect';
import type { Cookies } from 'effect/http';
import { HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http';

import { GatewayContextResponseSchema } from '../../../../../packages/shared-contracts/src/gateway-context.ts';
import {
  akrosDemoLegalEntityId,
  demoTenantId,
  localDemoOperatorEmail,
} from '../../../../../scripts/demo/fixture-ids.mts';
import { test } from '../shell-page.ts';
import { compositionPort, demoCredential, demoShell } from './demo-config.ts';
import { demoRuntime } from './demo-runtime.ts';

const shell = `${demoShell}/shell-super-app-api`;
const CompanyComposition = Schema.Struct({ compositionRevision: Schema.String, state: Schema.Literal('available') });
const TenantComposition = Schema.Struct({ composition: Schema.Struct({ revision: Schema.String }) });

type PostBody = Readonly<Record<string, Schema.Json | undefined>>;

/** The demo operator's own API session: it keeps the Shell's cookies and refuses every answer but a success. */
const openOperatorSession = Effect.fn('DemoOperator.open')(function* openOperatorSession() {
  const cookies = yield* Ref.make<readonly Cookies.Cookie[]>([]);
  const http = (yield* HttpClient.HttpClient).pipe(HttpClient.withCookiesRef(cookies), HttpClient.filterStatusOk);
  const post = (url: string, data: PostBody, headers: Readonly<Record<string, string>> = {}) =>
    HttpClientRequest.post(url, { headers: { origin: demoShell, 'x-correlation-id': randomUUID(), ...headers } }).pipe(
      HttpClientRequest.bodyJson(data),
      Effect.flatMap(http.execute),
    );
  const shellPost = (path: string, data: PostBody) => post(`${shell}${path}`, data);
  const resolveRevision = Effect.fn('DemoOperator.resolveRevision')(function* resolveRevision(
    kind: 'company' | 'tenant',
  ) {
    if (kind === 'company') {
      yield* shellPost('/auth/legal-entity/switch', { legalEntityId: akrosDemoLegalEntityId });
      const composition = yield* http
        .get(`${shell}/shell/composition`)
        .pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(CompanyComposition)));
      return composition.compositionRevision;
    }
    yield* shellPost('/auth/context/tenant', {});
    const port = yield* compositionPort;
    const { composition } = yield* http
      .get(`http://127.0.0.1:${port}/active`)
      .pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(TenantComposition)));
    return composition.revision;
  });
  const readThroughGateway = <S extends Schema.ConstraintDecoder<unknown>>(
    kind: 'company' | 'tenant',
    compositionRevision: string,
    audience: string,
    read: string,
    data: PostBody,
    schema: S,
  ) =>
    Effect.gen(function* readGatewayResponse() {
      const assertion = yield* shellPost(
        '/auth/gateway-context',
        kind === 'company'
          ? { audience, compositionRevision, legalEntityId: akrosDemoLegalEntityId }
          : { audience, compositionRevision },
      ).pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(GatewayContextResponseSchema)));
      expect(assertion.apiBaseUrl).toMatch(/^\/(?!\/)[^?#]+$/u);
      expect(new URL(assertion.apiBaseUrl, demoShell).origin).toBe(demoShell);
      return yield* post(`${demoShell}${assertion.apiBaseUrl}/reads/${read}`, data, {
        authorization: `Bearer ${assertion.token}`,
        'x-ontos-composition-revision': assertion.compositionRevision,
      }).pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)));
    });
  return { readThroughGateway, resolveRevision, shellPost };
});

type OperatorSession = Effect.Success<ReturnType<typeof openOperatorSession>>;

const readerOf =
  (session: OperatorSession, kind: 'company' | 'tenant') =>
  (revision: string) =>
  async <S extends Schema.ConstraintDecoder<unknown>>(audience: string, read: string, data: PostBody, schema: S) =>
    await test.step(`Read ${audience}/${read}`, async () =>
      await demoRuntime.runPromise(session.readThroughGateway(kind, revision, audience, read, data, schema)));

/** One owner read in the scope the operator chose. */
export type OperatorRead = ReturnType<ReturnType<typeof readerOf>>;

const operatorOf = (session: OperatorSession) => ({
  /** Reads an owner as the operator acting for the whole tenant or for the demo company. */
  scope: (kind: 'company' | 'tenant') => session.resolveRevision(kind).pipe(Effect.map(readerOf(session, kind))),
});

/** A test that reads owners through the API as the demo operator, signed in only while it runs. */
export const operatorTest = <E>(
  title: string,
  body: (operator: ReturnType<typeof operatorOf>) => Effect.Effect<void, E>,
) => {
  const signedIn = Effect.gen(function* signInOperator() {
    const session = yield* openOperatorSession();
    const credential = yield* demoCredential;
    yield* session.shellPost('/auth/sign-in', {
      email: localDemoOperatorEmail,
      password: Redacted.value(credential),
    });
    return session;
  });
  test(title, async () => {
    await demoRuntime.runPromise(
      Effect.acquireUseRelease(
        signedIn,
        (session) =>
          session
            .shellPost('/auth/tenant/switch', { tenantId: demoTenantId })
            .pipe(Effect.andThen(body(operatorOf(session)))),
        (session) => session.shellPost('/auth/sign-out', {}),
      ),
    );
  });
};
