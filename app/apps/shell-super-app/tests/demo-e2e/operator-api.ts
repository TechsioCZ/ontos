import { randomUUID } from 'node:crypto';

import { expect, mergeTests, test } from '@playwright/test';
import type { APIRequestContext, APIResponse } from '@playwright/test';
import { Effect, Redacted, Schema } from 'effect';

import { GatewayContextResponseSchema } from '../../../../packages/shared-contracts/src/gateway-context.ts';
import { akrosDemoLegalEntityId, demoTenantId, localDemoOperatorEmail } from '../../../../scripts/demo/fixture-ids.mts';
import { compositionPort, demoCredential } from './demo-config';
import { demoTest } from './demo-runtime';
import type { DemoWorkerFixtures } from './demo-runtime';
import type { ManagedRuntime } from 'effect';

const shell = '/shell-super-app-api';
const CompanyComposition = Schema.Struct({ compositionRevision: Schema.String, state: Schema.Literal('available') });
const TenantComposition = Schema.Struct({ composition: Schema.Struct({ revision: Schema.String }) });

type PostBody = Readonly<Record<string, Schema.Json | undefined>>;

const check = (response: APIResponse, operation: string) => {
  expect(response.ok(), `${operation} returned HTTP ${response.status()}`).toBe(true);
  return response;
};

const parse = <S extends Schema.ConstraintDecoder<unknown>>(response: APIResponse, operation: string, schema: S) =>
  Effect.promise(async () => await check(response, operation).json()).pipe(
    Effect.map(Schema.decodeUnknownSync(schema)),
  );

const operatorSession = (
  request: APIRequestContext,
  baseURL: string,
  demoRuntime: ManagedRuntime.ManagedRuntime<never, never>,
) => {
  const { origin } = new URL(baseURL);
  expect(origin).toBe('http://localhost:3020');
  const post = (path: string, data: PostBody, headers?: Record<string, string>) =>
    Effect.promise(
      async () =>
        await request.post(path, {
          data,
          headers: { origin, 'x-correlation-id': randomUUID(), ...headers },
          maxRedirects: 0,
        }),
    );
  const shellPost = (path: string, data: PostBody) =>
    post(`${shell}${path}`, data).pipe(Effect.map((response) => check(response, path)));
  const resolveRevision = (kind: 'company' | 'tenant') =>
    Effect.gen(function* loadCompositionRevision() {
      if (kind === 'company') {
        yield* shellPost('/auth/legal-entity/switch', { legalEntityId: akrosDemoLegalEntityId });
        const response = yield* Effect.promise(async () => await request.get(`${shell}/shell/composition`));
        const composition = yield* parse(response, 'Company composition', CompanyComposition);
        return composition.compositionRevision;
      }
      yield* shellPost('/auth/context/tenant', {});
      const port = yield* compositionPort;
      const response = yield* Effect.promise(
        async () => await request.get(`http://127.0.0.1:${port}/active`, { maxRedirects: 0 }),
      );
      const { composition } = yield* parse(response, 'Published composition', TenantComposition);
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
      const assertionRequest =
        kind === 'company'
          ? { audience, compositionRevision, legalEntityId: akrosDemoLegalEntityId }
          : { audience, compositionRevision };
      const assertionResponse = yield* shellPost('/auth/gateway-context', assertionRequest);
      const assertion = yield* parse(assertionResponse, `${audience} gateway assertion`, GatewayContextResponseSchema);
      expect(assertion.apiBaseUrl).toMatch(/^\/(?!\/)[^?#]+$/u);
      expect(new URL(assertion.apiBaseUrl, origin).origin).toBe(origin);
      const response = yield* post(`${assertion.apiBaseUrl}/reads/${read}`, data, {
        authorization: `Bearer ${assertion.token}`,
        'x-ontos-composition-revision': assertion.compositionRevision,
      });
      return yield* parse(response, `${audience}/${read}`, schema);
    });
  const scope = (kind: 'company' | 'tenant') =>
    Effect.gen(function* selectScope() {
      const revision = yield* resolveRevision(kind);
      return async <S extends Schema.ConstraintDecoder<unknown>>(
        audience: string,
        read: string,
        data: PostBody,
        schema: S,
      ) =>
        await test.step(`Read ${audience}/${read}`, async () =>
          await demoRuntime.runPromise(readThroughGateway(kind, revision, audience, read, data, schema)));
    });
  return { scope, shellPost };
};

export const demoApiTest = mergeTests(
  demoTest,
  test.extend<{ operator: Pick<ReturnType<typeof operatorSession>, 'scope'> }, DemoWorkerFixtures>({
    operator: async ({ baseURL, demoRuntime, request }, runTest) => {
      if (baseURL === undefined) {
        throw new Error('Set the local demo baseURL');
      }
      const { scope, shellPost } = operatorSession(request, baseURL, demoRuntime);
      await demoRuntime.runPromise(
        Effect.gen(function* operator() {
          const credential = yield* demoCredential;
          yield* shellPost('/auth/sign-in', { email: localDemoOperatorEmail, password: Redacted.value(credential) });
        }),
      );
      try {
        await demoRuntime.runPromise(shellPost('/auth/tenant/switch', { tenantId: demoTenantId }));
        await runTest({ scope });
      } finally {
        await demoRuntime.runPromise(shellPost('/auth/sign-out', {}));
      }
    },
  }),
);
