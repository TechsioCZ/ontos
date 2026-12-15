import { Effect, Schema, Stream } from 'effect';
import { HttpClient } from 'effect/http';
import { DomUtils, ElementType, parseDocument } from 'htmlparser2';

import type { ResolvedModuleTarget } from '../../shared/browser-api.ts';
import { ModuleElementSchema, ModuleTag } from '../../shared/module-document.ts';
import type { ModuleElement } from '../../shared/module-document.ts';
import type { ShellInstalledCatalog } from './installed-module-catalog.ts';

class ModuleDocumentUnavailable extends Schema.TaggedError<ModuleDocumentUnavailable>()(
  'ModuleDocumentUnavailable',
  {},
) {}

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

export const readOwnerPage = (html: string, appId: string, buildMarker: string, expose: string) => {
  const root = DomUtils.findOne(
    ({ attribs }) => attribs['data-app-id'] === appId && attribs['data-build-marker'] === buildMarker,
    parseDocument(html).children,
  );
  const page = DomUtils.findOne(
    ({ attribs, name }) => name === 'section' && attribs['data-modern-mf-expose'] === expose,
    root?.children ?? [],
  );
  return Schema.decodeUnknownEffect(ModuleElementSchema, { onExcessProperty: 'error' })(
    page === null ? undefined : toElement(page, 0),
  );
};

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
  const path = page.routePath
    .split('/')
    .map((part) => (part.startsWith(':') ? encodeURIComponent(target.routeParameters[part.slice(1)] ?? '') : part))
    .join('/');
  const url = new URL(`/${language}${path}`, owner.backend.baseUrl);
  url.searchParams.set('__mf_expose', page.expose);
  const response = yield* HttpClient.get(url, { headers: { accept: 'text/html', 'accept-language': language } });
  if (response.status !== 200 || response.headers['content-type']?.startsWith('text/html') !== true) {
    return yield* new ModuleDocumentUnavailable();
  }
  const decoder = new TextDecoder();
  const html = yield* Stream.runFoldEffect(
    response.stream,
    () => '',
    (body, bytes) => {
      const next = body + decoder.decode(bytes, { stream: true });
      return next.length > 512_000 ? Effect.fail(new ModuleDocumentUnavailable()) : Effect.succeed(next);
    },
  );
  return yield* readOwnerPage(html + decoder.decode(), target.appId, owner.deployment.buildMarker, page.expose);
}, Effect.timeout('1 second'));
