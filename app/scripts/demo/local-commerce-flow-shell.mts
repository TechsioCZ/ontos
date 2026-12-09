import { randomUUID } from 'node:crypto';
import { Effect, Schema } from 'effect';
import type { Redacted } from 'effect';
import { Cookies, HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http';

import {
  GatewayContextRequestSchema,
  GatewayContextResponseSchema,
} from '../../packages/shared-contracts/src/gateway-context.ts';
import {
  CurrentSessionSchema,
  SignInPayloadSchema,
  SwitchLegalEntityPayloadSchema,
  SwitchTenantPayloadSchema,
} from '../../apps/shell-super-app/shared/browser-api.ts';
import { akrosDemoLegalEntityId, demoTenantId } from './fixture-ids.mts';
import { DemoSeedError } from './seed-client.mts';

export const localCommerceOperator = 'operator@local-demo.example';
export const localCommerceCoreAdmin = 'obchod@demo.ontos';
const Empty = Schema.Struct({});
const PublishedRevision = Schema.Struct({
  composition: Schema.Struct({ revision: GatewayContextRequestSchema.fields.compositionRevision }),
});

/** Cart authority must be initialized with a tenant-only assertion, rather than a company assertion with the ID omitted. */
export const openCommerceSession = (
  origin: string,
  password: Redacted.Redacted,
  email: typeof localCommerceOperator | typeof localCommerceCoreAdmin,
) =>
  Effect.gen(function* openSession() {
    const http = yield* HttpClient.HttpClient;
    const root = `${origin}/shell-super-app-api`;
    let cookies = Cookies.empty;
    const send = (request: HttpClientRequest.HttpClientRequest) =>
      Effect.gen(function* sendRequest() {
        const response = yield* http
          .execute(
            HttpClientRequest.setHeaders(request, {
              cookie: Cookies.toCookieHeader(cookies),
              origin,
              'x-correlation-id': randomUUID(),
            }),
          )
          .pipe(Effect.timeout('30 seconds'));
        if (response.status < 200 || response.status >= 300) {
          return yield* new DemoSeedError({ reason: `${new URL(request.url).pathname}: HTTP ${response.status}` });
        }
        cookies = Cookies.merge(cookies, response.cookies);
        return response;
      });
    const post = <P extends Schema.Top>(path: string, schema: P, value: P['Type'], key?: string) =>
      HttpClientRequest.schemaBodyJson(schema)(
        HttpClientRequest.post(`${root}${path}`, {
          headers: key === undefined ? {} : { 'idempotency-key': key },
        }),
        value,
      ).pipe(Effect.flatMap(send));
    yield* post('/auth/sign-in', SignInPayloadSchema, { email, password });
    yield* Effect.addFinalizer(() => post('/auth/sign-out', Empty, {}).pipe(Effect.ignore));
    const tenant = yield* Schema.decodeUnknownEffect(SwitchTenantPayloadSchema)({ tenantId: demoTenantId });
    yield* post('/auth/tenant/switch', SwitchTenantPayloadSchema, tenant);
    yield* post('/auth/context/tenant', Empty, {});
    const session = yield* send(HttpClientRequest.get(`${root}/auth/session`)).pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(CurrentSessionSchema)),
    );
    if (session.state !== 'tenant_authenticated' || session.identity.tenantId !== demoTenantId) {
      return yield* new DemoSeedError({
        reason: 'The local commerce session must be in the authenticated sales-demo tenant context.',
      });
    }
    const selectCompany = Schema.decodeUnknownEffect(SwitchLegalEntityPayloadSchema)({
      legalEntityId: akrosDemoLegalEntityId,
    }).pipe(Effect.flatMap((company) => post('/auth/legal-entity/switch', SwitchLegalEntityPayloadSchema, company)));
    const tenantCall = <P extends Schema.Top, R extends Schema.Top>(
      audience: string,
      route: string,
      input: P,
      payload: P['Type'],
      output: R,
      compositionUrl: URL,
      idempotencyKey?: string,
    ) =>
      Effect.gen(function* callTenantOwner() {
        const published = yield* http
          .get(compositionUrl)
          .pipe(
            Effect.timeout('10 seconds'),
            Effect.flatMap(HttpClientResponse.filterStatusOk),
            Effect.flatMap(HttpClientResponse.schemaBodyJson(PublishedRevision)),
          );
        const body = yield* Schema.decodeUnknownEffect(GatewayContextRequestSchema)({
          audience,
          compositionRevision: published.composition.revision,
        });
        const assertion = yield* post('/auth/gateway-context', GatewayContextRequestSchema, body).pipe(
          Effect.flatMap(HttpClientResponse.schemaBodyJson(GatewayContextResponseSchema)),
        );
        const url = new URL(assertion.apiBaseUrl, origin);
        if (url.origin !== origin || !assertion.apiBaseUrl.startsWith('/') || url.search || url.hash) {
          return yield* new DemoSeedError({ reason: 'Tenant owner API is not published on the local Shell origin.' });
        }
        const request = yield* HttpClientRequest.schemaBodyJson(input)(
          HttpClientRequest.post(`${url.href.replace(/\/$/u, '')}${route}`, {
            headers: {
              authorization: `Bearer ${assertion.token}`,
              'idempotency-key': idempotencyKey,
              'x-ontos-composition-revision': assertion.compositionRevision,
            },
          }),
          payload,
        );
        return yield* send(request).pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(output)));
      });
    return { post, selectCompany, tenantCall };
  });
