import { Effect, Option, Schema, Record } from 'effect';
import { parse, parseFragment } from 'parse5';
import type { DefaultTreeAdapterMap } from 'parse5';

import type { ContentBlock } from '../../packages/content-contracts/src/document/block.ts';
import { ContentDocumentSchema } from '../../packages/content-contracts/src/document/document.ts';
import { spanText } from '../../packages/content-contracts/src/document/inline.ts';
import type { ContentLinkTarget, Spans } from '../../packages/content-contracts/src/document/inline.ts';
import { ExternalUrlSchema } from '../../packages/content-contracts/src/domain/external-url.ts';
import { UseKeySchema } from '../../packages/content-contracts/src/domain/use.ts';
import type { MediaAssetRef } from '../../packages/core-runtime/src/resources/media-asset.ts';

import { DemoSeedError } from './seed-client.mts';

type BeforeId<B> = B extends ContentBlock ? Omit<B, 'blockId'> : never;
type Node = DefaultTreeAdapterMap['node'];
const tag = (n: Node) => ('tagName' in n ? n.tagName : '');
const attr = (n: Node, name: string) => ('attrs' in n ? n.attrs.find((a) => a.name === name)?.value.trim() : undefined);
const children = (n: Node) =>
  'childNodes' in n ? n.childNodes.filter((c) => !['script', 'style', 'noscript', 'template'].includes(tag(c))) : [];
const find = (n: Node, name: string): Node[] => children(n).flatMap((c) => (tag(c) === name ? [c] : find(c, name)));
const isPortrait = (n: Node) => (attr(n, 'src') ?? '').endsWith('/Jan%20Mat%C4%9Bjka%20thumb.jpg');
const headingLevel = (name: string) => {
  if (name === 'h3') {
    return 3;
  }
  return name === 'h1' || name === 'h2' ? 2 : 4;
};
const clean = (s: string) => s.replaceAll('\u200B', '').replaceAll(/\s+/gu, ' ');
const text = (n: Node): string => {
  if ('value' in n) {
    return n.value;
  }
  return tag(n) === 'br' ? ' ' : children(n).map(text).join('');
};
const label = (n: Node) => clean(text(n)).trim();
export const articleUseKey = (slug: string, pages = false) => UseKeySchema.make(`${pages ? 'page' : 'blog'}-${slug}`);
/** What the picture's own link opens: a scanned certificate or a PDF. */
const imageCaption = (certificate: ContentLinkTarget | null, download: ContentLinkTarget | null, alt = '') => {
  const target = certificate ?? download;
  const words = certificate ? 'Zobrazit certifikát' : `Stáhnout PDF: ${alt}`;
  return target ? Option.some([{ link: { target, text: words }, type: 'link' as const }]) : Option.none();
};
export const convertArticle = Effect.fn('AKROS.convertArticle')(function* convert(
  html: string,
  slug: string,
  targets: ReadonlyMap<string, ContentLinkTarget>,
  assetFor: (url: string) => MediaAssetRef,
  systemPage = false,
) {
  const pages = systemPage === true;
  const page = parse(html);
  const [main] = find(page, 'main');
  const byClass = (node: Node, name: string): Node | undefined =>
    attr(node, 'class') === name
      ? node
      : children(node)
          .map((child) => byClass(child, name))
          .find((child) => child !== undefined);
  const pageBody = (root: Node) => {
    if (slug === 'kontakty') {
      return byClass(root, 'text row');
    }
    if (slug === 'reklamace') {
      return find(root, 'p').find((node) => attr(node, 'class') === 'description');
    }
    if (slug === 'obchodni-podminky-rozcestnik') {
      return byClass(root, 'listing-articles row');
    }
    return find(root, 'article')[0];
  };
  const article = main && (pages ? pageBody(main) : find(main, 'article')[0]);
  const heading = main && find(main, 'h1')[0];
  if (!article || !heading) {
    return yield* new DemoSeedError({ reason: `${slug}: missing main article or title` });
  }
  const meta = (key: string) =>
    attr(find(page, 'meta').find((n) => attr(n, 'name') === key || attr(n, 'property') === key) ?? page, 'content');
  const url = `https://www.akros.cz/${slug}`;
  const warnings = new Set<string>();
  const resolve = (href: string) => {
    const link = URL.parse(href, url);
    if (link && ['http:', 'https:'].includes(link.protocol) && ['www.akros.cz', 'akros.cz'].includes(link.hostname)) {
      const target = targets.get(link.pathname.slice(1).replace(/\/$/u, ''));
      if (target) {
        return target;
      }
    }
    if (link) {
      const external = Schema.decodeUnknownOption(ExternalUrlSchema)(link.href);
      if (Option.isSome(external)) {
        return { type: 'external' as const, url: external.value };
      }
    }
    warnings.add(`plain text: ${href}`);
    return null;
  };
  const spans = (root: Node) => {
    const parts: Spans[number][] = [];
    const walk = (n: Node, emphasis?: 'strong' | 'emphasis') => {
      const name = tag(n);
      if (name === 'br') {
        parts.push({ text: '\n', type: 'text' });
        return;
      }
      if ('value' in n) {
        const value = clean(text(n));
        if (value) {
          parts.push({ text: value, type: 'text', ...Record.getSomes({ emphasis: Option.fromNullishOr(emphasis) }) });
        }
        return;
      }
      const href = attr(n, 'href');
      if (name === 'a' && href !== undefined && href !== '' && label(n)) {
        const target = resolve(href);
        if (target) {
          parts.push({ link: { target, text: label(n) }, type: 'link' });
          return;
        }
      }
      if (['p', 'h3'].includes(name) && parts.length) {
        parts.push({ text: ' ', type: 'text' });
      }
      const italic = name === 'em' || name === 'i' ? 'emphasis' : emphasis;
      for (const child of children(n)) {
        walk(child, name === 'strong' || name === 'b' ? 'strong' : italic);
      }
    };
    walk(root);
    // HTML formatting whitespace at a block boundary is not part of its first or last run.
    const [first] = parts;
    if (first?.type === 'text') {
      const value = first.text.trimStart();
      if (value === '') {
        parts.shift();
      } else {
        parts[0] = { ...first, text: value };
      }
    }
    const last = parts.at(-1);
    if (last?.type === 'text') {
      const value = last.text.trimEnd();
      if (value === '') {
        parts.pop();
      } else {
        parts[parts.length - 1] = { ...last, text: value };
      }
    }
    return parts;
  };
  const blocks: ContentBlock[] = [];
  const add = (block: BeforeId<ContentBlock>) => blocks.push({ ...block, blockId: `b${blocks.length + 1}` });
  const hero = pages ? undefined : find(article, 'img')[0];
  const image = meta('og:image');
  const blogCover = () => {
    if (
      !hero ||
      image === undefined ||
      !image.startsWith('https://www.akros.cz/data/text_page/1024_1024/') ||
      image.includes('watermark')
    ) {
      return Option.none();
    }
    return Option.some({ alt: (attr(hero, 'alt') ?? '') || label(heading), assetRef: assetFor(image) });
  };
  const coverImage = blogCover();
  if (!pages && Option.isNone(coverImage)) {
    return yield* new DemoSeedError({ reason: `${slug}: missing non-watermarked cover` });
  }
  const banners = new Set([
    'Akros-banner-blog-3mista.jpg',
    'FVE-_banner-horizontalni_blog-konstrukce-ceny.jpg',
    'FVE-_banner-horizontalni_blog-spojovaci-ceny.jpg',
  ]);
  const place = (node: Node) => {
    const src = attr(node, 'src');
    if (src === undefined || src === '' || node === hero || (!pages && isPortrait(node))) {
      return;
    }
    const source = URL.parse(src, url);
    if (
      !source ||
      source.origin !== 'https://www.akros.cz' ||
      !source.pathname.startsWith('/data/') ||
      banners.has(source.pathname.split('/').at(-1) ?? '')
    ) {
      return;
    }
    const alt = attr(node, 'alt');
    const parent = 'parentNode' in node ? node.parentNode : null;
    const href = pages && parent !== null && tag(parent) === 'a' ? attr(parent, 'href') : undefined;
    const linkIn = (folder: string) => (href?.startsWith(`/data/upload/${folder}/`) === true ? resolve(href) : null);
    add({
      ...Record.getSomes({
        caption: imageCaption(linkIn('images'), linkIn('files'), alt),
      }),
      assetRef: assetFor(source.href),
      type: 'mediaPlacement',
      ...(alt !== undefined && alt !== '' ? { alt } : { decorative: true as const }),
    });
  };
  let summary = '';
  let author = false;
  const bio: string[] = [];
  let conversionIssue: string | undefined;
  const table = (n: Node) => {
    const rows = find(n, 'tr').map((row) => children(row).filter((c) => ['td', 'th'].includes(tag(c))));
    const [first] = rows;
    if (first === undefined || first.length === 0 || rows.some((row) => row.length !== first.length)) {
      conversionIssue = 'irregular table';
      return;
    }
    const columns = first.map((_, i) => ({ key: `c${i}` }));
    add({
      type: 'comparisonTable',
      ...Record.getSomes({
        firstRowIsHeader: first.every((c) => tag(c) === 'th') ? Option.some(true as const) : Option.none(),
      }),
      columns,
      rows: rows.map((row, i) => ({
        cells: Object.fromEntries(row.flatMap((cell, j) => (label(cell) ? [[`c${j}`, spans(cell)] as const] : []))),
        rowId: `r${i}`,
      })),
    });
  };
  const splitParagraph = (n: Node, visit: (child: Node) => void) => {
    let run: DefaultTreeAdapterMap['childNode'][] = [];
    const flush = () => {
      if (run.length && 'tagName' in n) {
        visit({ ...n, childNodes: run });
      }
      run = [];
    };
    for (const child of children(n)) {
      if (tag(child) === 'img' || find(child, 'img').length) {
        flush();
        visit(child);
      } else {
        run.push(child);
      }
    }
    flush();
  };
  const blockTags = new Set(['p', 'div', 'h2', 'h3', 'table', 'ul', 'ol', 'section', 'header', 'article']);
  const paragraph = (n: Node) =>
    tag(n) === 'p' ||
    (pages &&
      ['div', 'td', 'a', 'span', 'strong', 'address'].includes(tag(n)) &&
      label(n) !== '' &&
      !children(n).some((child) => blockTags.has(tag(child))) &&
      !find(n, 'img').length);
  const dataTable = (n: Node) => tag(n) === 'table' && !(pages && (slug === 'kontakty' || find(n, 'img').length));
  // Page-only elements: accordion labels become headings; the contact map becomes a plain link, so no third-party
  // scripts are embedded and visitors are not tracked.
  const pageControl = (n: Node, name: string) => {
    if (name === 'button' && attr(n, 'class') === 'accordion-header' && label(n) !== '') {
      add({ level: 3, text: label(n), type: 'heading' });
      return true;
    }
    if (slug !== 'kontakty' || name !== 'iframe') {
      return ['iframe', 'form', 'button'].includes(name);
    }
    const point = /^https:\/\/www\.google\.com\/maps\/embed\?pb=.*?!2d(?<lng>[\d.]+)!3d(?<lat>[\d.]+)!/u.exec(
      attr(n, 'src') ?? '',
    );
    const target = point?.groups
      ? resolve(`https://www.google.com/maps/search/?api=1&query=${point.groups['lat']},${point.groups['lng']}`)
      : null;
    if (target) {
      add({ spans: [{ link: { target, text: 'Zobrazit na mapě' }, type: 'link' }], type: 'paragraph' });
    }
    return true;
  };
  const list = (n: Node, name: string) => {
    const runs = find(n, 'li').map(spans);
    // Procedures always start at 1. The terms and GDPR resume numbering across separate lists.
    const start = attr(n, 'start');
    const lettered = /list-style-type:\s*lower-alpha\b/iu.test(attr(n, 'style') ?? '');
    if (pages && name === 'ol' && (start !== undefined || lettered)) {
      const first = Number(start ?? '1');
      for (const [index, run] of runs.entries()) {
        if (spanText(run).trim()) {
          const ordinal = first + index;
          const marker = lettered ? 'abcdefghijklmnopqrstuvwxyz'[ordinal - 1] : String(ordinal);
          if (!Number.isSafeInteger(ordinal) || marker === undefined) {
            conversionIssue = 'unsupported list numbering';
            return;
          }
          add({ spans: [{ text: `${marker}. `, type: 'text' }, ...run], type: 'paragraph' });
        }
      }
      return;
    }
    const items = runs.filter((s) => spanText(s).trim());
    if (items.length) {
      add(
        name === 'ul' ? { items, type: 'bulletList' } : { steps: items.map((s) => ({ spans: s })), type: 'procedure' },
      );
    }
  };
  const visit = (n: Node) => {
    const name = tag(n);
    if (!pages && name === 'h3' && find(n, 'img').some(isPortrait)) {
      author = true;
      return;
    }
    if (author) {
      if (label(n)) {
        bio.push(label(n));
      }
      return;
    }
    if (pages && pageControl(n, name)) {
      return;
    }
    if (paragraph(n)) {
      if (find(n, 'img').length) {
        splitParagraph(n, visit);
        return;
      }
      const words = spans(n);
      const value = spanText(words).trim();
      if (value) {
        summary ||= value;
        add({ spans: words, type: 'paragraph' });
      }
    } else if (/^h[1-6]$/u.test(name)) {
      // Content headings are text-only. Keep linked titles navigable as one inline block.
      const title = spans(n);
      if (title.some((part) => part.type === 'link')) {
        add({ spans: title, type: 'paragraph' });
      } else if (label(n)) {
        add({ level: headingLevel(name), text: label(n), type: 'heading' });
      }
    } else if (name === 'ul' || name === 'ol') {
      list(n, name);
    } else if (dataTable(n)) {
      table(n);
    } else {
      if (name === 'img') {
        place(n);
      }
      for (const child of children(n)) {
        visit(child);
      }
    }
  };
  const addPageIntro = () => {
    const intro = pages ? byClass(main, 'description margin-1-0 no-margin-top') : undefined;
    if (intro && label(intro) && label(intro) !== label(heading)) {
      add({ spans: spans(intro), type: 'paragraph' });
    }
  };
  addPageIntro();
  visit(article);
  if (conversionIssue !== undefined) {
    return yield* new DemoSeedError({ reason: `${slug}: ${conversionIssue}` });
  }
  const descriptionText = (raw: string | undefined) =>
    pages && raw !== undefined && raw.startsWith('<p>') ? label(parseFragment(raw)) : raw;
  const description = descriptionText(meta('description'));
  const [seoTitle] = find(page, 'title');
  const document = yield* Schema.decodeUnknownEffect(ContentDocumentSchema)({
    blocks,
    ...Record.getSomes({ coverImage, ogImage: coverImage }),
    title: label(heading),
    ...Record.getSomes({
      attribution: author ? Option.some({ author: bio[1], authorExperience: bio.slice(2).join(' ') }) : Option.none(),
    }),
    seo: {
      entries: [
        { field: 'title', text: seoTitle ? label(seoTitle) : label(heading) },
        ...(description !== undefined && description !== '' ? [{ field: 'description', text: description }] : []),
        ...(!pages && summary ? [{ field: 'summary', text: summary }] : []),
      ],
    },
  }).pipe(Effect.mapError((e) => new DemoSeedError({ reason: `${slug}: ${e.message}` })));
  return { document, image, warnings: [...warnings] };
});
