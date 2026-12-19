#!/usr/bin/env node
/**
 * The AKROS demo blog through Content's own Actions, as a staff person of the AKROS tenant, never through SQL.
 *
 *   cd app && ONTOS_STAFF_PASSWORD=… node scripts/demo/seed-akros-blog.mts --email <staff e-mail>
 *       [--origin https://ontos-stage.web-revolution.cz] [--tenant <tenant id>]
 *       [--withdraw <slug> | --publish <slug> | --edit <slug> [--language cs|sk|en] [--title <new title>]]
 *
 * Without a mode it writes every language of every article of `akros-blog-articles.mts` that is not selected yet:
 * create-content (ARTICLE), then per language (cs, sk, en) create-variant (Tenant scope), save-revision,
 * publish-revision and change-selection for the use `blog-<slug>`. A rerun resumes per language: it reuses the ARTICLE
 * of the same internal name and whatever variant, revision and publication an interrupted run left, and leaves a
 * selected language as it is. `--edit <slug>` saves the current texts (or `--title` for one `--language`) as a new
 * revision of each selected language and publishes it; `--withdraw <slug>` withdraws every published language of that
 * article (it leaves the shop); `--publish <slug>` publishes their head revisions again (it comes back).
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
  ContentManagementListRequestSchema,
  ContentManagementListResponseSchema,
} from '../../packages/content-contracts/src/apis/content-management-list.ts';
import type { ContentManagementListResponse } from '../../packages/content-contracts/src/apis/content-management-list.ts';
import type { ContentSelectionListResponse } from '../../packages/content-contracts/src/apis/content-selection-list.ts';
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
import { AKROS_BLOG_ARTICLES, ArticleLanguageSchema, articleDocument, articleUseKey } from './akros-blog-articles.mts';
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
const PUBLISH_REVISION = actionRoute('publish-revision');
const SAVE_REVISION = actionRoute('save-revision');

/** Every Tenant-scope determination of one article's use, whatever it names; one per language at most. */
const determinationsOf = (call: ContentCall, slug: string) =>
  call(
    '/reads/content-selection-list',
    ContentSelectionListRequestSchema,
    { target: TENANT_SCOPE, useKey: articleUseKey(slug) },
    ContentSelectionListResponseSchema,
  ).pipe(Effect.map(({ selections }) => selections));

/** The determinations of one article's use that name a variant now. */
const selectionsOf = (call: ContentCall, slug: string) =>
  determinationsOf(call, slug).pipe(
    Effect.map((selections) => selections.filter((selection) => selection.choice === 'VARIANT')),
  );

const detailOf = (call: ContentCall, contentId: string) =>
  call(
    '/reads/content-management-detail',
    ContentManagementDetailRequestSchema,
    { contentId },
    ContentManagementDetailResponseSchema,
  );

/** The ARTICLE an earlier, interrupted run created under this internal name, if there is one. */
const existingArticle = (call: ContentCall, internalName: string) =>
  Effect.gen(function* findArticle() {
    let afterContentId: string | undefined;
    do {
      const page: ContentManagementListResponse = yield* call(
        '/reads/content-management-list',
        ContentManagementListRequestSchema,
        afterContentId === undefined ? {} : { afterContentId },
        ContentManagementListResponseSchema,
      );
      const found = page.contents.find(
        (content) =>
          content.kind === 'ARTICLE' && content.subject === undefined && content.internalName === internalName,
      );
      if (found !== undefined) {
        return Option.some(found.contentId);
      }
      afterContentId = page.nextAfterContentId;
    } while (afterContentId !== undefined);
    return Option.none();
  });

/** Creates, or takes over from an interrupted run, the ARTICLE and each missing language's variant, then selects it. */
const writeLanguages = (
  call: ContentCall,
  article: BlogArticle,
  determinations: readonly ContentSelectionListResponse['selections'][number][],
  missing: readonly ArticleLanguage[],
) =>
  Effect.gen(function* write() {
    const found = yield* existingArticle(call, article.internalName);
    const contentId = Option.isSome(found)
      ? found.value
      : (yield* call(
          actionRoute('create-content'),
          CreateContentPayloadSchema,
          { internalName: article.internalName, kind: 'ARTICLE' },
          CreateContentResultSchema,
        )).contentId;
    for (const language of missing) {
      const detail = yield* detailOf(call, contentId);
      const variant = detail.variants.find(
        (candidate) => candidate.language === language && candidate.scope.kind === 'TENANT',
      );
      if (variant === undefined && detail.nextAfterVariantId !== undefined) {
        yield* fail(`${article.slug} [${language}]: content ${contentId} has more than one page of variants.`);
      }
      const variantId =
        variant?.variantId ??
        (yield* call(
          actionRoute('create-variant'),
          CreateVariantPayloadSchema,
          { contentId, language, scope: TENANT_SCOPE },
          CreateVariantResultSchema,
        )).variantId;
      const revisionId =
        variant?.headRevisionId ??
        (yield* call(
          SAVE_REVISION,
          SaveRevisionPayloadSchema,
          { contentId, document: articleDocument(article.texts[language]), variantId },
          SaveRevisionResultSchema,
        )).revisionId;
      if (variant?.publication.state !== 'PUBLISHED') {
        yield* call(
          PUBLISH_REVISION,
          PublishRevisionPayloadSchema,
          { contentId, expectedPublicationVersion: variant?.publication.version ?? 0, revisionId, variantId },
          PublishRevisionResultSchema,
        );
      }
      const determination = determinations.find((candidate) => candidate.language === language);
      yield* call(
        actionRoute('change-selection'),
        ChangeSelectionPayloadSchema,
        {
          choice: 'VARIANT',
          expectedVersion: determination?.version ?? 0,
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

/**
 * Writes every language of one article that is not selected yet, resuming wherever an earlier run stopped: it reuses
 * the ARTICLE of the same internal name, the language's Tenant variant, its head revision and its publication.
 */
const seedArticle = (call: ContentCall, article: BlogArticle) =>
  Effect.gen(function* seed() {
    const determinations = yield* determinationsOf(call, article.slug);
    const missing = LANGUAGES.filter(
      (language) =>
        !determinations.some(
          (determination) => determination.language === language && determination.choice === 'VARIANT',
        ),
    );
    if (missing.length === 0) {
      return yield* Console.log(`${article.slug}: already selected (${LANGUAGES.join(', ')}), left as it is`);
    }
    return yield* writeLanguages(call, article, determinations, missing);
  });

/** The selected variant of every chosen language of one article, read from Content's management detail. */
const selectedVariants = (call: ContentCall, slug: string, only: Option.Option<ArticleLanguage>) =>
  Effect.gen(function* selected() {
    const selections = (yield* selectionsOf(call, slug)).filter(
      (selection) => Option.isNone(only) || selection.language === only.value,
    );
    if (selections.length === 0) {
      return yield* fail(`${slug}: no chosen language is selected for ${articleUseKey(slug)}.`);
    }
    const variants = [];
    for (const selection of selections) {
      const { contentId, language, variantId } = selection;
      if (contentId === undefined || variantId === undefined) {
        return yield* fail(`${slug} [${language}]: the selection names no variant.`);
      }
      const detail = yield* detailOf(call, contentId);
      const variant = detail.variants.find((candidate) => candidate.variantId === variantId);
      if (variant === undefined) {
        return yield* fail(`${slug} [${language}]: variant ${variantId} is not on its first detail page.`);
      }
      variants.push({ contentId, language, variant });
    }
    return variants;
  });

/**
 * Edits one article: saves the texts of `akros-blog-articles.mts` (and `title`, when given, for the one chosen language)
 * as a new revision over each selected variant's head, then publishes it where the variant is on the shop now. A
 * withdrawn variant keeps the new revision as its head, so `--publish` brings it back edited.
 */
const editArticle = (
  call: ContentCall,
  slug: string,
  only: Option.Option<ArticleLanguage>,
  title: Option.Option<string>,
) =>
  Effect.gen(function* edit() {
    const article = yield* Effect.fromNullishOr(AKROS_BLOG_ARTICLES.find((candidate) => candidate.slug === slug)).pipe(
      Effect.mapError(() => fail(`${slug}: no such article in akros-blog-articles.mts.`)),
    );
    if (Option.isSome(title) && Option.isNone(only)) {
      yield* fail('--title edits one language: name it with --language.');
    }
    for (const { contentId, language, variant } of yield* selectedVariants(call, slug, only)) {
      const written = yield* Schema.decodeUnknownEffect(ArticleLanguageSchema)(language).pipe(
        Effect.mapError(() => fail(`${slug} [${language}]: akros-blog-articles.mts has no text in this language.`)),
      );
      const expectedHeadRevisionId = yield* Effect.fromNullishOr(variant.headRevisionId).pipe(
        Effect.mapError(() => fail(`${slug} [${language}]: the selected variant has no revision to edit.`)),
      );
      const text = Option.match(title, {
        onNone: () => article.texts[written],
        onSome: (value) => ({ ...article.texts[written], title: value }),
      });
      const { revisionId, sequence } = yield* call(
        SAVE_REVISION,
        SaveRevisionPayloadSchema,
        {
          contentId,
          document: articleDocument(text),
          expectedHeadRevisionId,
          variantId: variant.variantId,
        },
        SaveRevisionResultSchema,
      );
      if (variant.publication.state !== 'PUBLISHED') {
        yield* Console.log(`${slug} [${language}]: revision ${sequence} saved; not on the shop, --publish shows it`);
        continue;
      }
      yield* call(
        PUBLISH_REVISION,
        PublishRevisionPayloadSchema,
        {
          contentId,
          expectedPublicationVersion: variant.publication.version,
          revisionId,
          variantId: variant.variantId,
        },
        PublishRevisionResultSchema,
      );
      yield* Console.log(`${slug} [${language}]: revision ${sequence} saved and published ("${text.title}")`);
    }
  });

/** Withdraws or publishes again every selected language of one article. */
const changePublication = (call: ContentCall, slug: string, mode: 'publish' | 'withdraw') =>
  Effect.gen(function* change() {
    for (const { contentId, language, variant } of yield* selectedVariants(call, slug, Option.none())) {
      const target = {
        contentId,
        expectedPublicationVersion: variant.publication.version,
        variantId: variant.variantId,
      };
      if (mode === 'withdraw' && variant.publication.state === 'PUBLISHED') {
        yield* call(
          actionRoute('withdraw-publication'),
          WithdrawPublicationPayloadSchema,
          target,
          WithdrawPublicationResultSchema,
        );
      }
      if (
        mode === 'publish' &&
        variant.headRevisionId !== undefined &&
        (variant.publication.state !== 'PUBLISHED' ||
          variant.headRevisionId !== variant.publication.publishedRevisionId)
      ) {
        yield* call(
          PUBLISH_REVISION,
          PublishRevisionPayloadSchema,
          { ...target, revisionId: variant.headRevisionId },
          PublishRevisionResultSchema,
        );
      }
      yield* Console.log(`${slug} [${language}]: ${mode === 'withdraw' ? 'withdrawn' : 'published'}`);
    }
  });

const command = Command.make(
  'seed-akros-blog',
  {
    edit: Flag.String('edit').pipe(Flag.optional),
    email: Flag.String('email'),
    language: Flag.Literals('language', ArticleLanguageSchema.literals).pipe(Flag.optional),
    origin: Flag.String('origin').pipe(Flag.withDefault(STABLE_STAFF_ORIGIN)),
    publish: Flag.String('publish').pipe(Flag.optional),
    tenant: Flag.String('tenant').pipe(Flag.withDefault(AKROS_TENANT_ID)),
    title: Flag.String('title').pipe(Flag.optional),
    withdraw: Flag.String('withdraw').pipe(Flag.optional),
  },
  (options) =>
    Effect.scoped(
      Effect.gen(function* run() {
        const password = yield* Config.Redacted('ONTOS_STAFF_PASSWORD');
        const { origin } = new URL(options.origin);
        const call = yield* openContent(origin, options.tenant, options.email, password);
        if (Option.isSome(options.edit)) {
          return yield* editArticle(call, options.edit.value, options.language, options.title);
        }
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
