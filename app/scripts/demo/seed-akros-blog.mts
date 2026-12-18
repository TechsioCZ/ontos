#!/usr/bin/env node
/**
 * The AKROS demo blog through Content's own Actions, as a staff person of the AKROS tenant, never through SQL.
 *
 *   cd app && ONTOS_STAFF_PASSWORD=… node scripts/demo/seed-akros-blog.mts --email <staff e-mail>
 *       [--origin https://ontos-stage.web-revolution.cz] [--tenant <tenant id>]
 *       [--withdraw <slug> | --publish <slug>]
 *
 * Without a mode it writes every article of `akros-blog-articles.mts` that has no selection yet: create-content
 * (ARTICLE), then per language (cs, sk, en) create-variant (Tenant scope), save-revision, publish-revision and
 * change-selection for the use `blog-<slug>`. An article whose use already has a selection is left as it is, so a rerun
 * writes nothing. `--withdraw <slug>` withdraws every published language of that article (it leaves the shop);
 * `--publish <slug>` publishes their latest revisions again (it comes back).
 *
 * Content refuses a browser session (D23-G51), so the person's own short-lived API key, named `akros-blog-seed`, asks
 * the Shell for each assertion of audience `content` naming no company; the key is revoked again before the run ends.
 * The password comes from `ONTOS_STAFF_PASSWORD` and is never printed.
 */
import { randomUUID } from 'node:crypto';

import { NodeServices } from '@effect/platform-node';
import { Config, Console, Effect, Exit, Layer, Option, Ref, Schema } from 'effect';
import type { Redacted } from 'effect';
import { Command, Flag } from 'effect/cli';
import { Cookies, FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http';

import {
  IssueApiKeyPayloadSchema,
  SignInPayloadSchema,
  SwitchTenantPayloadSchema,
} from '../../apps/shell-super-app/shared/browser-api.ts';
import { TenantIdSchema } from '../../packages/core-runtime/src/access/ids.ts';
import {
  ContentManagementDetailRequestSchema,
  ContentManagementDetailResponseSchema,
} from '../../packages/content-contracts/src/apis/content-management-detail.ts';
import {
  ContentSelectionListRequestSchema,
  ContentSelectionListResponseSchema,
} from '../../packages/content-contracts/src/apis/content-selection-list.ts';
import { issueApiKeyGatewayContext } from '../../packages/shared-contracts/src/gateway-context-api-key.ts';
import {
  ChangeSelectionPayloadSchema,
  ChangeSelectionResultSchema,
  CreateContentPayloadSchema,
  CreateContentResultSchema,
  CreateVariantPayloadSchema,
  CreateVariantResultSchema,
  PublishRevisionPayloadSchema,
  PublishRevisionResultSchema,
  SaveRevisionPayloadSchema,
  SaveRevisionResultSchema,
  WithdrawPublicationPayloadSchema,
  WithdrawPublicationResultSchema,
} from '../../verticals/content/shared/action-contracts.ts';
import { AKROS_BLOG_ARTICLES, articleDocument, articleUseKey } from './akros-blog-articles.mts';
import type { ArticleLanguage, BlogArticle } from './akros-blog-articles.mts';
import { DemoSeedError } from './seed-client.mts';

const STABLE_STAFF_ORIGIN = 'https://ontos-stage.web-revolution.cz';
/** The AKROS tenant on STABLE. */
const AKROS_TENANT_ID = 'bceaa540-13eb-5508-9ac0-9ed7e40a2ee9';
const LANGUAGES: readonly ArticleLanguage[] = ['cs', 'sk', 'en'];
const TENANT_SCOPE = { kind: 'TENANT' } as const;
const KEY_NAME = 'akros-blog-seed';

const fail = (reason: string) => new DemoSeedError({ reason });
/** A failure's tag, never its contents (which may carry a credential). */
const tagOf = (problem: { readonly _tag: string }) => problem._tag;
const failedAt = (where: string) => (problem: { readonly _tag: string }) =>
  Schema.is(DemoSeedError)(problem) ? problem : fail(`${where}: ${tagOf(problem)}`);

const AuthBindingIdSchema = Schema.String.pipe(Schema.brand('AuthBindingId'));
const IssuedKeySchema = Schema.Struct({
  authBindingId: AuthBindingIdSchema,
  secret: Schema.RedactedFromValue(Schema.String),
});
const RevokeKeySchema = Schema.Struct({
  authBindingId: AuthBindingIdSchema,
  expectedStatus: Schema.Literal('active'),
  newStatus: Schema.Literal('revoked'),
  reason: Schema.String,
});

/** One Content route: an Action (`write`, with an Idempotency-Key) or a read. */
type ContentCall = <P extends Schema.Top, R extends Schema.Top>(
  route: string,
  input: P,
  payload: P['Encoded'],
  output: R,
) => Effect.Effect<R['Type'], DemoSeedError, P['DecodingServices'] | P['EncodingServices'] | R['DecodingServices']>;

/** Sends one request with the session's cookies and keeps the cookies it sets; a non-2xx answer fails. */
const sendWith =
  (http: HttpClient.HttpClient, jar: Ref.Ref<Cookies.Cookies>, origin: string) =>
  (request: HttpClientRequest.HttpClientRequest) =>
    Effect.gen(function* sendRequest() {
      const path = new URL(request.url).pathname;
      const cookies = yield* Ref.get(jar);
      const headers = { cookie: Cookies.toCookieHeader(cookies), origin, 'x-correlation-id': randomUUID() };
      const response = yield* http
        .execute(HttpClientRequest.setHeaders(request, headers))
        .pipe(Effect.timeout('30 seconds'), Effect.mapError(failedAt(path)));
      if (response.status < 200 || response.status >= 300) {
        const body = yield* response.text.pipe(Effect.orElseSucceed(() => ''));
        return yield* fail(`${path}: HTTP ${response.status} ${body.slice(0, 600)}`);
      }
      yield* Ref.set(jar, Cookies.merge(cookies, response.cookies));
      return response;
    });

/** Signs in, enters the tenant context and opens a Content caller under the person's own short-lived API key. */
const openContent = (origin: string, tenantId: string, email: string, password: Redacted.Redacted) =>
  Effect.gen(function* openContentCaller() {
    const shellApi = `${origin}/shell-super-app-api`;
    const send = sendWith(yield* HttpClient.HttpClient, yield* Ref.make(Cookies.empty), origin);
    const post = <P extends Schema.Top>(route: string, schema: P, value: P['Type'], key?: string) =>
      HttpClientRequest.schemaBodyJson(schema)(
        HttpClientRequest.post(`${shellApi}${route}`, {
          headers: key === undefined ? {} : { 'idempotency-key': key },
        }),
        value,
      ).pipe(Effect.mapError(failedAt(route)), Effect.flatMap(send));

    yield* post('/auth/sign-in', SignInPayloadSchema, { email, password });
    yield* Effect.addFinalizer(() => post('/auth/sign-out', Schema.Struct({}), {}).pipe(Effect.ignore));
    yield* post('/auth/tenant/switch', SwitchTenantPayloadSchema, { tenantId: TenantIdSchema.make(tenantId) });
    // Content is a Tenant-level module: no company is selected.
    yield* post('/auth/context/tenant', Schema.Struct({}), {});
    const issued = yield* post(
      '/auth/identity/api-keys/self',
      IssueApiKeyPayloadSchema,
      { name: KEY_NAME },
      randomUUID(),
    ).pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(IssuedKeySchema)), Effect.mapError(failedAt('api key')));
    yield* Effect.addFinalizer(() =>
      post(
        '/auth/identity/api-keys/self/status',
        RevokeKeySchema,
        {
          authBindingId: issued.authBindingId,
          expectedStatus: 'active',
          newStatus: 'revoked',
          reason: 'AKROS blog seed finished',
        },
        randomUUID(),
      ).pipe(Effect.ignore),
    );

    const call: ContentCall = (route, input, payload, output) =>
      Effect.gen(function* callContent() {
        const assertion = yield* issueApiKeyGatewayContext(
          { audience: 'content' },
          { apiKey: issued.secret, baseUrl: shellApi, requestCorrelation: randomUUID() },
        );
        const asserted = {
          authorization: `Bearer ${assertion.token}`,
          'x-ontos-composition-revision': assertion.compositionRevision,
        };
        // An Action is written once under its own Idempotency-Key; a read sends none.
        const headers = route.includes('/actions/') ? { ...asserted, 'idempotency-key': randomUUID() } : asserted;
        const request = yield* HttpClientRequest.schemaBodyJson(input)(
          HttpClientRequest.post(`${new URL(assertion.apiBaseUrl, origin).href.replace(/\/$/u, '')}${route}`, {
            headers,
          }),
          yield* Schema.decodeUnknownEffect(input)(payload),
        );
        const response = yield* send(request);
        return yield* HttpClientResponse.schemaBodyJson(output)(response);
      }).pipe(Effect.mapError(failedAt(route)));
    return call;
  });

const actionRoute = (slug: string) => `/content/actions/${slug}`;

/** The Tenant-scope determinations of one article's use, one per language at most. */
const selectionsOf = (call: ContentCall, slug: string) =>
  call(
    '/reads/content-selection-list',
    ContentSelectionListRequestSchema,
    { target: TENANT_SCOPE, useKey: articleUseKey(slug) },
    ContentSelectionListResponseSchema,
  ).pipe(Effect.map(({ selections }) => selections.filter((selection) => selection.choice === 'VARIANT')));

const seedArticle = (call: ContentCall, article: BlogArticle) =>
  Effect.gen(function* seed() {
    const existing = yield* selectionsOf(call, article.slug);
    if (existing.length > 0) {
      yield* Console.log(
        `${article.slug}: already selected (${existing.map((s) => s.language).join(', ')}), left as it is`,
      );
      return;
    }
    const { contentId } = yield* call(
      actionRoute('create-content'),
      CreateContentPayloadSchema,
      { internalName: article.internalName, kind: 'ARTICLE' },
      CreateContentResultSchema,
    );
    for (const language of LANGUAGES) {
      const { variantId } = yield* call(
        actionRoute('create-variant'),
        CreateVariantPayloadSchema,
        { contentId, language, scope: TENANT_SCOPE },
        CreateVariantResultSchema,
      );
      const { revisionId } = yield* call(
        actionRoute('save-revision'),
        SaveRevisionPayloadSchema,
        { contentId, document: articleDocument(article.texts[language]), variantId },
        SaveRevisionResultSchema,
      );
      yield* call(
        actionRoute('publish-revision'),
        PublishRevisionPayloadSchema,
        { contentId, expectedPublicationVersion: 0, revisionId, variantId },
        PublishRevisionResultSchema,
      );
      yield* call(
        actionRoute('change-selection'),
        ChangeSelectionPayloadSchema,
        {
          choice: 'VARIANT',
          expectedVersion: 0,
          language,
          target: TENANT_SCOPE,
          use: { useKey: articleUseKey(article.slug) },
          variantId,
        },
        ChangeSelectionResultSchema,
      );
      yield* Console.log(`${article.slug} [${language}]: published and selected (content ${contentId})`);
    }
  });

/** Withdraws or publishes again every selected language of one article. */
const changePublication = (call: ContentCall, slug: string, mode: 'publish' | 'withdraw') =>
  Effect.gen(function* change() {
    const selections = yield* selectionsOf(call, slug);
    if (selections.length === 0) {
      return yield* fail(`${slug}: no language is selected for ${articleUseKey(slug)}.`);
    }
    for (const selection of selections) {
      const { contentId, variantId } = selection;
      if (contentId === undefined || variantId === undefined) {
        continue;
      }
      const detail = yield* call(
        '/reads/content-management-detail',
        ContentManagementDetailRequestSchema,
        { contentId },
        ContentManagementDetailResponseSchema,
      );
      const variant = detail.variants.find((candidate) => candidate.variantId === variantId);
      if (variant === undefined) {
        return yield* fail(`${slug} [${selection.language}]: variant ${variantId} is not on its first detail page.`);
      }
      const target = { contentId, expectedPublicationVersion: variant.publication.version, variantId };
      if (mode === 'withdraw' && variant.publication.state === 'PUBLISHED') {
        yield* call(
          actionRoute('withdraw-publication'),
          WithdrawPublicationPayloadSchema,
          target,
          WithdrawPublicationResultSchema,
        );
      }
      if (mode === 'publish' && variant.publication.state !== 'PUBLISHED' && variant.headRevisionId !== undefined) {
        yield* call(
          actionRoute('publish-revision'),
          PublishRevisionPayloadSchema,
          { ...target, revisionId: variant.headRevisionId },
          PublishRevisionResultSchema,
        );
      }
      yield* Console.log(`${slug} [${selection.language}]: ${mode === 'withdraw' ? 'withdrawn' : 'published'}`);
    }
    return selections.map(({ language }) => language);
  });

const command = Command.make(
  'seed-akros-blog',
  {
    email: Flag.String('email'),
    origin: Flag.String('origin').pipe(Flag.withDefault(STABLE_STAFF_ORIGIN)),
    publish: Flag.String('publish').pipe(Flag.optional),
    tenant: Flag.String('tenant').pipe(Flag.withDefault(AKROS_TENANT_ID)),
    withdraw: Flag.String('withdraw').pipe(Flag.optional),
  },
  (options) =>
    Effect.scoped(
      Effect.gen(function* run() {
        const password = yield* Config.Redacted('ONTOS_STAFF_PASSWORD');
        const { origin } = new URL(options.origin);
        const call = yield* openContent(origin, options.tenant, options.email, password);
        if (Option.isSome(options.withdraw)) {
          return yield* changePublication(call, options.withdraw.value, 'withdraw');
        }
        if (Option.isSome(options.publish)) {
          return yield* changePublication(call, options.publish.value, 'publish');
        }
        return yield* Effect.forEach(AKROS_BLOG_ARTICLES, (article) => seedArticle(call, article), {
          concurrency: 1,
        });
      }),
    ).pipe(
      Effect.tapError((problem) =>
        Console.error('reason' in problem ? problem.reason : `Seed stopped: ${problem._tag}`),
      ),
    ),
);

if (import.meta.main) {
  const runtime = Layer.effectDiscard(Command.run(command, { version: '1.0.0' })).pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)),
  );
  const result = await Effect.runPromiseExit(Effect.scoped(Layer.build(runtime)));
  process.exitCode = Exit.isFailure(result) ? 1 : 0;
}
