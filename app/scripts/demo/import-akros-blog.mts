#!/usr/bin/env node
/** From app: node scripts/demo/import-akros-blog.mts --inventory /path/to/inventory --dry-run
 * Remove --dry-run to publish on DEV with ONTOS_STAFF_PASSWORD. Inventory is posts.json + html/<slug>.html.
 * Other environments must explicitly supply all three of origin, tenant and company.
 */

import { randomUUID } from 'node:crypto';

import { NodeServices } from '@effect/platform-node';
import { Config, Console, Effect, Equal, Exit, FileSystem, Layer, Option, Record, Ref, Schedule, Schema } from 'effect';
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

import {
  ContentSelectionListRequestSchema,
  ContentSelectionListResponseSchema,
} from '../../packages/content-contracts/src/apis/content-selection-list.ts';
import {
  ContentRevisionPreviewRequestSchema,
  ContentRevisionPreviewResponseSchema,
} from '../../packages/content-contracts/src/apis/content-revision-preview.ts';
import type { ContentLinkTarget } from '../../packages/content-contracts/src/document/inline.ts';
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
} from '../../verticals/content/shared/action-contracts.ts';

import { convertArticle, articleUseKey } from './import-akros-article.mts';
import { downloadCovers } from './akros-blog-covers.mts';
import { blogCatalog } from './akros-blog-catalog.mts';
import { connectSeedClient, DemoSeedError } from './seed-client.mts';

const TENANT_SCOPE = { kind: 'TENANT' } as const;
const KEY_NAME = 'akros-blog-import';

const isMedia = (block: { readonly type: string }) => block.type === 'mediaPlacement';
const hasMedia = (revision: typeof ContentRevisionPreviewResponseSchema.Type.revision | undefined) =>
  revision?.document.blocks.some(isMedia) === true;
const isBody = (block: { readonly type: string }) => !isMedia(block);
const transportFailure = (e: DemoSeedError) => e.reason.endsWith('HttpClientError');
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
        return yield* fail(`${path}: HTTP ${response.status}`);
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
          reason: 'AKROS blog import finished',
        },
        randomUUID(),
      ).pipe(Effect.ignore),
    );

    const call: ContentCall = (route, input, payload, output) =>
      Effect.gen(function* callContent() {
        const assertion = yield* issueApiKeyGatewayContext(
          { audience: 'content' },
          { apiKey: issued.secret, baseUrl: shellApi, requestCorrelation: randomUUID() },
        ).pipe(Effect.retry({ schedule: Schedule.spaced(1000), times: 2 }));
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
        const response = yield* send(request).pipe(
          Effect.retry({
            schedule: Schedule.spaced(1500),
            times: 2,
            while: transportFailure,
          }),
        );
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
    { subjectKey: '', target: TENANT_SCOPE, useKey: articleUseKey(slug) },
    ContentSelectionListResponseSchema,
  ).pipe(Effect.map(({ selections }) => selections));

const detailOf = (call: ContentCall, contentId: string) =>
  call(
    '/reads/content-management-detail',
    ContentManagementDetailRequestSchema,
    { contentId },
    ContentManagementDetailResponseSchema,
  );

/** The ARTICLE an earlier, interrupted run created under this internal name, if there is one. */
const existingArticles = (call: ContentCall) =>
  Effect.gen(function* findArticle() {
    const byName = new Map<string, string>();
    let afterContentId: string | undefined;
    do {
      const page: ContentManagementListResponse = yield* call(
        '/reads/content-management-list',
        ContentManagementListRequestSchema,
        afterContentId === undefined ? {} : { afterContentId },
        ContentManagementListResponseSchema,
      );
      for (const content of page.contents) {
        if (content.kind === 'ARTICLE' && content.subject === undefined) {
          byName.set(content.internalName, content.contentId);
        }
      }
      afterContentId = page.nextAfterContentId;
    } while (afterContentId !== undefined);
    return byName;
  });

const inventorySchema = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({ url: Schema.String.check(Schema.isPattern(/^https:\/\/www\.akros\.cz\/[a-z0-9-]+$/u)) }),
  ).check(Schema.isMinLength(1)),
);
const command = Command.make(
  'import-akros-blog',
  {
    company: Flag.String('company').pipe(Flag.withDefault('d01221db-f95a-41b5-98fc-12f8ca439f20')),
    downloadCovers: Flag.Boolean('download-covers').pipe(Flag.withDefault(false)),
    dryRun: Flag.Boolean('dry-run').pipe(Flag.withDefault(false)),
    email: Flag.String('email').pipe(Flag.withDefault('eshop@akros.demo')),
    inventory: Flag.String('inventory'),
    origin: Flag.String('origin').pipe(Flag.withDefault('https://ontos.web-revolution.cz')),
    tenant: Flag.String('tenant').pipe(Flag.withDefault('a9de836a-96c4-446b-9473-310186b906bb')),
  },
  (options) =>
    Effect.scoped(
      Effect.gen(function* run() {
        const fs = yield* FileSystem.FileSystem;
        const entries = yield* Schema.decodeUnknownEffect(inventorySchema)(
          yield* fs.readFileString(`${options.inventory}/posts.json`),
        );
        const tenantId = options.tenant;
        const targets = new Map<string, ContentLinkTarget>();
        const posts: { html: string; slug: string }[] = [];
        for (const { url } of entries) {
          const slug = new URL(url).pathname.slice(1);
          if (targets.has(slug)) {
            return yield* fail(`Duplicate ${slug}`);
          }
          const html = yield* fs.readFileString(`${options.inventory}/html/${slug}.html`);
          const contentRef = {
            moduleId: 'commerce.content',
            resourceId: randomUUID(),
            resourceType: 'commerce.content.content',
            tenantId,
          } as const;
          targets.set(slug, { contentRef, type: 'content', useKey: articleUseKey(slug) });
          posts.push({ html, slug });
        }
        const placeholder = {
          moduleId: 'core.media',
          resourceId: randomUUID(),
          resourceType: 'core.media.asset',
          tenantId,
        } as const;
        const convert = (post: (typeof posts)[number], asset = placeholder) =>
          convertArticle(post.html, post.slug, targets, asset);
        const covers: string[] = [];
        for (const post of posts) {
          const { document, image, warnings } = yield* convert(post);
          covers.push(image);
          if (options.dryRun) {
            yield* Console.log(`${post.slug}: ${document.blocks.length} blocks, 1 cover, ${warnings.join('; ')}`);
          }
        }
        if (options.dryRun) {
          return yield* Effect.void;
        }
        if (options.downloadCovers) {
          return yield* downloadCovers(options.inventory, covers);
        }
        const password = yield* Config.Redacted('ONTOS_STAFF_PASSWORD');
        const client = yield* connectSeedClient(
          { legalEntityId: options.company, shellUrl: options.origin, tenantId },
          options.email,
          password,
        );
        const catalog = yield* blogCatalog(client, tenantId, options.company).pipe(
          Effect.ensuring(client.signOut.pipe(Effect.ignore)),
        );
        for (const [slug, target] of catalog) {
          if (!targets.has(slug)) {
            targets.set(slug, target);
          }
        }
        const call = yield* openContent(options.origin, tenantId, options.email, password);
        const byName = yield* existingArticles(call);
        const articles: {
          contentId: string;
          post: (typeof posts)[number];
          selection: (typeof ContentSelectionListResponseSchema.Type)['selections'][number] | undefined;
        }[] = [];
        // Allocate identities first: even forward links and cycles must name real Content, never guessed ids.
        for (const post of posts) {
          const { slug } = post;
          const internalName = `AKROS blog: ${slug}`;
          const selection = (yield* determinationsOf(call, slug)).find((s) => s.language === 'cs');
          const found = Option.fromNullishOr(selection?.contentId ?? byName.get(internalName));
          const contentId = Option.isSome(found)
            ? found.value
            : (yield* call(
                actionRoute('create-content'),
                CreateContentPayloadSchema,
                { internalName, kind: 'ARTICLE' },
                CreateContentResultSchema,
              )).contentId;
          targets.set(slug, {
            contentRef: {
              moduleId: 'commerce.content',
              resourceId: contentId,
              resourceType: 'commerce.content.content',
              tenantId,
            },
            type: 'content',
            useKey: articleUseKey(slug),
          });
          articles.push({ contentId, post, selection });
          yield* Console.log(`${slug}: ${contentId}`);
        }
        return yield* Effect.forEach(
          articles,
          Effect.fn('AKROS.publish')(function* publish({ contentId, post, selection }: (typeof articles)[number]) {
            const { slug } = post;
            const detail = yield* detailOf(call, contentId);
            if (detail.kind !== 'ARTICLE' || detail.subject !== undefined) {
              return yield* fail(`${slug}: conflicting selection`);
            }
            const variant = detail.variants.find((v) => v.language === 'cs' && v.scope.kind === 'TENANT');
            const variantId =
              variant?.variantId ??
              (yield* call(
                actionRoute('create-variant'),
                CreateVariantPayloadSchema,
                { contentId, language: 'cs', scope: TENANT_SCOPE },
                CreateVariantResultSchema,
              )).variantId;
            const head = variant?.headRevisionId;
            const previous =
              head === undefined
                ? undefined
                : (yield* call(
                    '/reads/content-revision-preview',
                    ContentRevisionPreviewRequestSchema,
                    { contentId, revisionId: head, variantId },
                    ContentRevisionPreviewResponseSchema,
                  )).revision;
            const { document: source, warnings } = yield* convert(post);
            if (hasMedia(previous)) {
              return yield* fail(`${slug}: refusing to remove existing media in the text pass`);
            }
            const document = { ...source, blocks: source.blocks.filter(isBody) };
            const revisionId =
              head !== undefined && Equal.equals(previous?.document, document)
                ? head
                : (yield* call(
                    SAVE_REVISION,
                    SaveRevisionPayloadSchema,
                    {
                      contentId,
                      document,
                      variantId,
                      ...Record.getSomes({ expectedHeadRevisionId: Option.fromNullishOr(head) }),
                    },
                    SaveRevisionResultSchema,
                  )).revisionId;
            if (variant?.publication.publishedRevisionId !== revisionId || variant.publication.state !== 'PUBLISHED') {
              yield* call(
                PUBLISH_REVISION,
                PublishRevisionPayloadSchema,
                { contentId, expectedPublicationVersion: variant?.publication.version ?? 0, revisionId, variantId },
                PublishRevisionResultSchema,
              );
            }
            if (selection?.variantId !== variantId) {
              yield* call(
                actionRoute('change-selection'),
                ChangeSelectionPayloadSchema,
                {
                  choice: 'VARIANT',
                  expectedVersion: selection?.version ?? 0,
                  language: 'cs',
                  target: TENANT_SCOPE,
                  use: { useKey: articleUseKey(slug) },
                  variantId,
                },
                ChangeSelectionResultSchema,
              );
            }
            return yield* Console.log(
              `${slug}: published ${document.blocks.length} blocks, cover pending, ${warnings.join('; ')}`,
            );
          }),
          { discard: true },
        );
      }),
    ).pipe(Effect.tapError((e) => Console.error(Schema.is(DemoSeedError)(e) ? e.reason : `Import failed: ${e._tag}`))),
);
if (import.meta.main) {
  const runtime = Layer.effectDiscard(Command.run(command, { version: '1.0.0' })).pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        FetchHttpClient.layer,
        Layer.succeed(FetchHttpClient.RequestInit, { redirect: 'error' }),
      ),
    ),
  );
  const result = await Effect.runPromiseExit(Effect.scoped(Layer.build(runtime)));
  process.exitCode = Exit.isFailure(result) ? 1 : 0;
}
