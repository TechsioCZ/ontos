#!/usr/bin/env node
/** From app: node scripts/demo/import-akros-blog.mts --inventory /path/to/inventory --dry-run
 * For system pages add --pages and use akros-pages.json as posts.json. Save each URL as html/<slug>.html,
 * except FAQ: use fixtures/akros-faq.html (the former Czech shop FAQ; the source site has none).
 * Page imports keep existing Czech selections and never replace saved page revisions.
 * Then run with --download-covers before publishing.
 * Remove --dry-run to publish on DEV with ONTOS_STAFF_PASSWORD. Inventory is posts.json + html/<slug>.html.
 * Other environments must explicitly supply all three of origin, tenant and company.
 */

import { createHash, randomUUID } from 'node:crypto';

import { NodeServices } from '@effect/platform-node';
import { Config, Console, Effect, Equal, Exit, FileSystem, Layer, Option, Record, Ref, Schedule, Schema } from 'effect';
import type { Redacted } from 'effect';
import { Base64 } from 'effect/encoding';
import { imageSize } from 'image-size';
import { MediaAssetRefSchema } from '../../packages/core-runtime/src/resources/media-asset.ts';
import { Command, Flag } from 'effect/cli';
import { Cookies, FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http';

import { SignInPayloadSchema, SwitchTenantPayloadSchema } from '../../apps/shell-super-app/shared/browser-api.ts';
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
import {
  GatewayContextRequestSchema,
  GatewayContextResponseSchema,
} from '../../packages/shared-contracts/src/gateway-context.ts';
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
  UploadArticleImagePayloadSchema,
  UploadArticleImageResultSchema,
} from '../../verticals/content/shared/action-contracts.ts';

import { convertArticle, articleUseKey } from './import-akros-article.mts';
import { downloadCovers, readCover } from './akros-blog-covers.mts';
import { blogCatalog } from './akros-blog-catalog.mts';
import { connectSeedClient, DemoSeedError } from './seed-client.mts';

const TENANT_SCOPE = { kind: 'TENANT' } as const;

const transportFailure = (e: DemoSeedError) => e.reason.endsWith('HttpClientError');
const fail = (reason: string) => new DemoSeedError({ reason });
/** A failure's tag, never its contents (which may carry a credential). */
const tagOf = (problem: { readonly _tag: string }) => problem._tag;
const failedAt = (where: string) => (problem: { readonly _tag: string }) =>
  Schema.is(DemoSeedError)(problem) ? problem : fail(`${where}: ${tagOf(problem)}`);

/** One Content route: an Action (`write`, with an Idempotency-Key) or a read. */
type ContentCall = <P extends Schema.Top, R extends Schema.Top>(
  route: string,
  input: P,
  payload: P['Encoded'],
  output: R,
  key?: string,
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

/** Signs in, enters the tenant context and opens a Content caller under the staff session's tenant scope. */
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
    const { compositionRevision } = yield* send(HttpClientRequest.get(`${shellApi}/shell/composition`)).pipe(
      Effect.flatMap(
        HttpClientResponse.schemaBodyJson(
          Schema.Struct({
            compositionRevision: GatewayContextRequestSchema.fields.compositionRevision,
            state: Schema.Literal('available'),
          }),
        ),
      ),
      Effect.mapError(failedAt('composition')),
    );
    const call: ContentCall = (route, input, payload, output, key) =>
      Effect.gen(function* callContent() {
        const assertion = yield* post('/auth/gateway-context', GatewayContextRequestSchema, {
          audience: 'content',
          compositionRevision,
        }).pipe(
          Effect.flatMap(HttpClientResponse.schemaBodyJson(GatewayContextResponseSchema)),
          Effect.mapError(failedAt('content context')),
        );
        const asserted = {
          authorization: `Bearer ${assertion.token}`,
          'x-ontos-composition-revision': assertion.compositionRevision,
        };
        // An Action is written once under its own Idempotency-Key; a read sends none.
        const headers = route.includes('/actions/')
          ? { ...asserted, 'idempotency-key': key ?? randomUUID() }
          : asserted;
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

/** Filter at the source so other languages cannot push the Czech selection off the first page. */
const selectionOf = (call: ContentCall, slug: string, pages: boolean) =>
  call(
    '/reads/content-selection-list',
    ContentSelectionListRequestSchema,
    { language: 'cs', subjectKey: '', target: TENANT_SCOPE, useKey: articleUseKey(slug, pages) },
    ContentSelectionListResponseSchema,
  ).pipe(Effect.map(({ selections }) => selections[0]));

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
        if (content.subject === undefined) {
          byName.set(content.internalName, content.contentId);
        }
      }
      afterContentId = page.nextAfterContentId;
    } while (afterContentId !== undefined);
    return byName;
  });

const kindOf = (slug: string, pages: boolean) => {
  if (!pages) {
    return 'ARTICLE' as const;
  }
  if (['obchodni-podminky', 'formular-pro-odstoupeni', 'gdpr'].includes(slug)) {
    return 'LEGAL_PAGE' as const;
  }
  return ['kontakty', 'doprava-a-platba', 'reklamace', 'moznosti-vyroby'].includes(slug)
    ? ('SERVICE_PAGE' as const)
    : ('PAGE' as const);
};

export const resolveImportTarget = (
  call: ContentCall,
  slug: string,
  pages: boolean,
  byName: ReadonlyMap<string, string>,
) =>
  Effect.gen(function* resolveTarget() {
    const internalName = `AKROS ${pages ? 'page' : 'blog'}: ${slug}`;
    const selection = yield* selectionOf(call, slug, pages);
    if (
      pages &&
      selection &&
      (selection.choice !== 'VARIANT' || selection.contentId === undefined || selection.variantId === undefined)
    ) {
      return yield* fail(`${slug}: refusing to replace Czech page selection ${selection.choice}`);
    }
    const found = Option.fromNullishOr(selection?.contentId ?? byName.get(internalName));
    const contentId = Option.isSome(found)
      ? found.value
      : (yield* call(
          actionRoute('create-content'),
          CreateContentPayloadSchema,
          { internalName, kind: kindOf(slug, pages) },
          CreateContentResultSchema,
        )).contentId;
    const detail = yield* detailOf(call, contentId);
    if (detail.kind !== kindOf(slug, pages) || detail.subject !== undefined) {
      return yield* fail(`${slug}: conflicting selection`);
    }
    const variant = detail.variants.find((v) => v.language === 'cs' && v.scope.kind === 'TENANT');
    // A selected page still supplies its real id for incoming links, but is never queued for writes.
    if (pages && selection) {
      if (variant?.variantId !== selection.variantId) {
        return yield* fail(`${slug}: conflicting page variant`);
      }
      return { contentId, keep: true, selection, variant };
    }
    if (pages && variant?.headRevisionId !== undefined) {
      return yield* fail(`${slug}: unselected page ${contentId} already has a revision; review in Content`);
    }
    return { contentId, keep: false, selection, variant };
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
    pages: Flag.Boolean('pages').pipe(Flag.withDefault(false)),
    tenant: Flag.String('tenant').pipe(Flag.withDefault('a9de836a-96c4-446b-9473-310186b906bb')),
  },
  (options) =>
    Effect.scoped(
      Effect.gen(function* run() {
        const { pages } = options;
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
          targets.set(slug, { contentRef, type: 'content', useKey: articleUseKey(slug, pages) });
          posts.push({ html, slug });
        }
        const placeholder = {
          moduleId: 'core.media',
          resourceId: randomUUID(),
          resourceType: 'core.media.asset',
          tenantId,
        } as const;

        const covers: string[] = [];
        for (const post of posts) {
          const { document, warnings } = yield* convertArticle(
            post.html,
            post.slug,
            targets,
            (url) => {
              covers.push(url);
              return placeholder;
            },
            pages,
          );
          if (options.dryRun) {
            yield* Console.log(
              `${post.slug}: ${document.blocks.length} blocks, ${document.coverImage ? 1 : 0} cover, ${document.blocks.filter((b) => b.type === 'mediaPlacement').length} inline, ${warnings.join('; ')}`,
            );
          }
        }
        if (options.dryRun) {
          return yield* Effect.void;
        }
        if (options.downloadCovers) {
          return yield* downloadCovers(options.inventory, covers);
        }
        const receipts = `${options.inventory}/uploads`;
        yield* fs.makeDirectory(receipts, { recursive: true });
        const password = yield* Config.Redacted('ONTOS_STAFF_PASSWORD');
        if (!pages) {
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
        }
        const call = yield* openContent(options.origin, tenantId, options.email, password);
        const verifyPublication = Effect.fn('AKROS.verifyPublication')(function* verify(
          slug: string,
          contentId: string,
          variantId: string,
          revisionId: string,
        ) {
          const confirmed = (yield* detailOf(call, contentId)).variants.find((v) => v.variantId === variantId);
          const active = yield* selectionOf(call, slug, pages);
          if (
            confirmed?.publication.state !== 'PUBLISHED' ||
            confirmed.publication.publishedRevisionId !== revisionId ||
            active?.variantId !== variantId ||
            active.contentId !== contentId
          ) {
            return yield* fail(`${slug}: publication verification failed`);
          }
          return yield* Effect.void;
        });

        const withImages = Effect.fn('AKROS.withImages')(function* withImages(
          post: (typeof posts)[number],
          contentId: string,
          variantId: string,
        ) {
          const { slug } = post;
          const assets = new Map<string, typeof MediaAssetRefSchema.Type>();
          const urls = new Set<string>();
          yield* convertArticle(
            post.html,
            slug,
            targets,
            (url) => {
              urls.add(url);
              return placeholder;
            },
            pages,
          );
          for (const url of urls) {
            const { bytes, filename } = yield* readCover(options.inventory, url);
            const key = createHash('sha256')
              .update(`${options.origin}:${tenantId}:${contentId}:${variantId}:`)
              .update(bytes)
              .digest('hex');
            const receipt = `${receipts}/${key}`;
            const codec = Schema.fromJsonString(MediaAssetRefSchema);
            if (yield* fs.exists(receipt)) {
              assets.set(url, yield* Schema.decodeUnknownEffect(codec)(yield* fs.readFileString(receipt)));
              continue;
            }
            const { height, width } = yield* Effect.try({
              catch: () => fail(`${url}: invalid dimensions`),
              try: () => imageSize(bytes),
            });
            const { mediaAssetRef } = yield* call(
              actionRoute('upload-article-image'),
              UploadArticleImagePayloadSchema,
              {
                contentId,
                image: { filename, full: { contentBase64: Base64.encode(bytes), height, width } },
                variantId,
              },
              UploadArticleImageResultSchema,
              key,
            );
            yield* fs.writeFileString(`${receipt}.part`, yield* Schema.encodeEffect(codec)(mediaAssetRef));
            yield* fs.rename(`${receipt}.part`, receipt);
            assets.set(url, mediaAssetRef);
          }
          return yield* convertArticle(
            post.html,
            slug,
            targets,
            (url) => Option.getOrThrow(Option.fromNullishOr(assets.get(url))),
            pages,
          );
        });
        const byName = yield* existingArticles(call);
        const articles: {
          contentId: string;
          post: (typeof posts)[number];
          selection: (typeof ContentSelectionListResponseSchema.Type)['selections'][number] | undefined;
          variant: (typeof ContentManagementDetailResponseSchema.Type)['variants'][number] | undefined;
        }[] = [];
        // Allocate identities first: even forward links and cycles must name real Content, never guessed ids.
        for (const post of posts) {
          const { slug } = post;
          const { contentId, keep, selection, variant } = yield* resolveImportTarget(call, slug, pages, byName);
          targets.set(slug, {
            contentRef: {
              moduleId: 'commerce.content',
              resourceId: contentId,
              resourceType: 'commerce.content.content',
              tenantId,
            },
            type: 'content',
            useKey: articleUseKey(slug, pages),
          });
          if (keep) {
            yield* Console.log(`${slug}: kept existing page ${contentId}`);
            continue;
          }
          articles.push({ contentId, post, selection, variant });
          yield* Console.log(`${slug}: ${contentId}`);
        }
        return yield* Effect.forEach(
          articles,
          Effect.fn('AKROS.publish')(function* publish({
            contentId,
            post,
            selection,
            variant,
          }: (typeof articles)[number]) {
            const { slug } = post;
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
            const { document, warnings } = yield* withImages(post, contentId, variantId);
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
                  use: { useKey: articleUseKey(slug, pages) },
                  variantId,
                },
                ChangeSelectionResultSchema,
              );
            }
            yield* verifyPublication(slug, contentId, variantId, revisionId);
            return yield* Console.log(
              `${slug}: published revision ${revisionId}, ${document.blocks.length} blocks, ${document.coverImage ? 1 : 0} cover, ${document.blocks.filter((b) => b.type === 'mediaPlacement').length} inline, ${warnings.join('; ')}`,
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
