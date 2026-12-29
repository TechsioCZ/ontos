import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { Effect, Schema, Stream } from 'effect';
import { HttpClient } from 'effect/http';
import { DomUtils, ElementType, parseDocument } from 'htmlparser2';

import { AppIdSchema } from '../../shared/browser-api.ts';
import type { ResolvedModuleTarget } from '../../shared/browser-api.ts';
import { ModuleElementSchema, ModuleTag } from '../../shared/module-document.ts';
import type { ModuleElement } from '../../shared/module-document.ts';
import type { ShellInstalledCatalog } from './installed-module-catalog.ts';

class ModuleDocumentUnavailable extends Schema.TaggedError<ModuleDocumentUnavailable>()(
  'ModuleDocumentUnavailable',
  {},
) {}

/** The pinned owner returned an ordinary document instead of an optional SSR fragment. */
const OwnerPageFragmentMissingSchema = Schema.TaggedStruct('OwnerPageFragmentMissing', {});
type OwnerPageFragmentMissing = typeof OwnerPageFragmentMissingSchema.Type;

export const withOptionalOwnerPage = <A, E, R, Target>(
  render: Effect.Effect<A, E, R>,
  admittedTarget: Target,
): Effect.Effect<A | Target, E, R> =>
  render.pipe(
    Effect.catchIf(
      (error): boolean => Schema.is(OwnerPageFragmentMissingSchema)(error),
      () => Effect.succeed(admittedTarget),
    ),
  );

type Element = NonNullable<ReturnType<typeof DomUtils.findOne>>;
const toElement = (element: Element, depth: number): ModuleElement | undefined => {
  if (
    depth > 48 ||
    !Schema.is(ModuleTag)(element.name) ||
    (element.name === 'form' && !Object.hasOwn(element.attribs, 'inert'))
  ) {
    return undefined;
  }
  const children: (ModuleElement | string)[] = [];
  for (const child of element.children) {
    if (child.type === ElementType.Comment) {
      continue;
    }
    if (child.type === ElementType.Text) {
      children.push(child.data);
    } else {
      const node = child.type === ElementType.Tag ? toElement(child, depth + 1) : undefined;
      if (node === undefined) {
        return undefined;
      }
      children.push(node);
    }
  }
  return { attributes: element.attribs, children, tag: element.name };
};

export const readOwnerPage = (
  html: string,
  appId: string,
  buildMarker: string,
  expose: string,
): Effect.Effect<ModuleElement, OwnerPageFragmentMissing | Schema.SchemaError> => {
  const nodes = parseDocument(html).children;
  const pinnedRoot = DomUtils.findOne(
    ({ attribs }) => attribs['data-app-id'] === appId && attribs['data-build-marker'] === buildMarker,
    nodes,
  );
  const exactPage = DomUtils.findOne(
    ({ attribs, name }) => name === 'section' && attribs['data-modern-mf-expose'] === expose,
    pinnedRoot?.children ?? [],
  );

  // Some owners serve a whole ordinary document on the admitted route and do not yet emit a fragment.
  // Never treat an explicit wrong build or fragment as an optional omission.
  if (exactPage === null) {
    const ownerRoot = pinnedRoot ?? DomUtils.findOne(({ attribs }) => attribs['data-app-id'] === appId, nodes);
    const marker = ownerRoot?.attribs['data-build-marker'];
    const otherFragment = DomUtils.findOne(
      ({ attribs, name }) => name === 'section' && Object.hasOwn(attribs, 'data-modern-mf-expose'),
      ownerRoot?.children ?? [],
    );
    if (ownerRoot !== null && otherFragment === null && (marker === undefined || marker === buildMarker)) {
      return Effect.fail(OwnerPageFragmentMissingSchema.make({}));
    }
  }
  return Schema.decodeUnknownEffect(ModuleElementSchema, { onExcessProperty: 'error' })(
    exactPage === null ? undefined : toElement(exactPage, 0),
  );
};

// The renderer build ID belongs to the browser manifest. The deployment contract
// identifies the backend, which can have a different marker even at the same SHA.
const rendererManifest = Schema.fromJsonString(
  Schema.Struct({
    metaData: Schema.Struct({
      ultramodernRenderer: Schema.Struct({
        identities: Schema.Struct({
          index: Schema.Struct({
            appId: AppIdSchema,
            buildId: Schema.NonEmptyString.pipe(Schema.brand('RendererBuildId')),
            renderer: Schema.Literal('react'),
          }),
        }),
      }),
    }),
  }),
);

export const readRendererBuild = Effect.fn('Shell.readRendererBuild')(function* readRendererBuild(
  bytes: Uint8Array,
  appId: string,
  digest: string,
) {
  if (bytesToHex(sha256(bytes)) !== digest) {
    return yield* new ModuleDocumentUnavailable();
  }
  const manifest = yield* Schema.decodeEffect(rendererManifest)(new TextDecoder().decode(bytes));
  const identity = manifest.metaData.ultramodernRenderer.identities.index;
  if (identity.appId !== appId) {
    return yield* new ModuleDocumentUnavailable();
  }
  return identity.buildId;
});

const readArtifact = Effect.fn('Shell.readArtifact')(function* readArtifact(url: URL, language?: string) {
  const response = yield* HttpClient.get(url, {
    headers:
      language === undefined ? { accept: 'application/json' } : { accept: 'text/html', 'accept-language': language },
  });
  if (
    response.status !== 200 ||
    (language !== undefined && response.headers['content-type']?.startsWith('text/html') !== true)
  ) {
    return yield* new ModuleDocumentUnavailable();
  }
  return yield* response.stream.pipe(
    Stream.mapError(() => new ModuleDocumentUnavailable()),
    Stream.limitBytes(512_000, () => Stream.fail(new ModuleDocumentUnavailable())),
    Stream.mkUint8Array,
  );
}, Effect.timeout('1 second'));

// Called after the governed read. Neither the destination nor its path is supplied
// by the caller. Never pass Shell cookies or follow redirects to another release.
export const loadOwnerPage = Effect.fn('Shell.loadOwnerPage')(function* loadOwnerPage(
  catalog: ShellInstalledCatalog,
  target: ResolvedModuleTarget,
  language: 'cs' | 'en',
) {
  const owner = catalog.composition.modules.find(({ moduleId }) => moduleId === target.moduleId);
  const page = catalog
    .getByModuleId(target.moduleId)
    ?.manifest.publicSurface.shellContributions.pages.find(
      (item) =>
        String(item.entrypoint.entrypointKey) === target.entrypointKey && item.expose === target.federation.expose,
    );
  if (owner === undefined || page === undefined || owner.deployment.appId !== target.appId) {
    return yield* new ModuleDocumentUnavailable();
  }
  // Only the pinned owner can declare this. Do not fetch a whole document to discover it contains no fragment.
  // Named views mount the approved component with Shell route parameters; the primary route's SSR fragment is not their markup.
  if (
    target.redirectTo !== undefined ||
    page.rendering === 'browser' ||
    page.views?.some(({ key }) => key === target.routeParameters['view']) === true
  ) {
    return target;
  }
  const path = (page.rendererPath ?? page.routePath)
    .split('/')
    .map((part) => (part.startsWith(':') ? encodeURIComponent(target.routeParameters[part.slice(1)] ?? '') : part))
    .join('/');
  const url = new URL(`/${language}${path}`, owner.backend.baseUrl);
  url.searchParams.set('__mf_expose', page.expose);
  const [html, buildId] = yield* Effect.all(
    [
      readArtifact(url, language),
      readArtifact(new URL('/mf-manifest.json', owner.backend.baseUrl)).pipe(
        Effect.flatMap((bytes) => readRendererBuild(bytes, target.appId, target.federation.manifest.sha256)),
      ),
    ],
    { concurrency: 2 },
  );
  const initialPage = yield* readOwnerPage(new TextDecoder().decode(html), target.appId, buildId, page.expose);
  return { ...target, initialPage };
});
