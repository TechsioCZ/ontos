import type { ReactNode } from "react";
import { renderToReadableStream } from "react-dom/server.edge";
import { within } from "@testing-library/react";
import { Schema } from "effect";
import { Window } from "happy-dom";
import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";

import { publishedArticle, publishedEntry } from "../support/content-fixture";
import type { ContentJson } from "../support/content-fixture";
import { serveHttp } from "../support/http";
import { ownerDouble, stubStorefrontClient } from "../support/owner-relay";
import { nextRequest } from "../support/next-request";
import { STOREFRONT_API_PREFIX, edgeProblem, routeCalls } from "../support/storefront-api";

const outdoor = publishedArticle({ useKey: "blog-venkovni-srouby" });
const torque = publishedArticle({
  blocks: [
    {
      blockId: "perex",
      spans: [{ text: "Utahovací momenty pro závity M4 až M20.", type: "text" }],
      subjects: [],
      type: "paragraph",
    },
  ],
  contentId: "77777777-7777-4777-8777-777777777777",
  seo: { entries: [] },
  title: "Správné utahovací momenty",
  useKey: "blog-utahovaci-momenty",
});
const slovak = publishedArticle({
  language: "sk",
  title: "Ako vybrať správnu skrutku",
  useKey: "blog-venkovni-srouby",
});
const aboutUs = publishedArticle({ kind: "PAGE", title: "O nás", useKey: "page-o-nas" });

let published: (ContentJson & { readonly revisionId: string })[];
let refusal: Response | null;
/** Use keys whose text the edge refuses with the owner's 403, the way an article naming a Product does without Assortment. */
let forbidden: string[];
/** Holds back every single text, or every read outside Content, until it resolves. */
let textGate: Promise<null> | null;
let ownerGate: Promise<null> | null;
const searchParams = new URLSearchParams();

/** The Storefront API edge's Content routes over `published`; every other Shell request reaches the owner doubles. */
const contentsRoute = (request: Request): Response | undefined => {
  const url = new URL(request.url);
  const path = url.pathname.slice(STOREFRONT_API_PREFIX.length);
  if (!url.pathname.startsWith(STOREFRONT_API_PREFIX) || !path.startsWith("/contents")) {
    return undefined;
  }
  if (refusal !== null) {
    return refusal.clone();
  }
  const language = url.searchParams.get("language");
  const useKey = path === "/contents" ? url.searchParams.get("useKey") : path.slice(10);
  const matching = published.filter(
    (content) =>
      (language === null || content.language === language) &&
      (useKey === null || content.useKey === useKey),
  );
  if (path === "/contents") {
    const start = Number(url.searchParams.get("cursor"));
    const end = start + 10;
    return Response.json({
      changePosition: 42,
      complete: end >= matching.length,
      entries: [
        ...matching.slice(start, end).map((content) => ({
          ...publishedEntry(content.useKey, content.language, content.contentId),
          ...("revisionId" in content && { revisionId: content.revisionId }),
        })),
        { language: "cs", outcome: "NO_SELECTION", useKey: "blog-bez-vyberu" },
        {
          contentId: "88888888-8888-4888-8888-888888888888",
          language: "cs",
          outcome: "SELECTED_WITHDRAWN",
          useKey: "blog-stazeny",
          variantId: "99999999-9999-4999-8999-999999999999",
        },
      ],
      nextCursor: end < matching.length ? String(end) : undefined,
    });
  }
  if (useKey !== null && forbidden.includes(useKey)) {
    return edgeProblem(403, "STOREFRONT_NOT_PERMITTED");
  }
  const [content] = matching;
  return content === undefined ? edgeProblem(404, "CONTENT_NOT_FOUND") : Response.json(content);
};

const setup = async () => {
  const markets = ownerDouble(() => Response.json({ associations: [], markets: [] }));
  const network = await serveHttp(async (request) => {
    const content = contentsRoute(request);
    if (content !== undefined) {
      await (new URL(request.url).pathname.endsWith("/contents") ? null : textGate);
      return content;
    }
    await (new URL(request.url).pathname.startsWith(STOREFRONT_API_PREFIX) ? ownerGate : null);
    return await markets(request);
  });
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  stubStorefrontClient();
  rstest.stubEnv("STOREFRONT_BRAND", "akros");
  const request = nextRequest(`${network.origin}/cs/blog`, {
    headers: { host: "shop.test", "x-akros-market-locale": "cs", "x-forwarded-host": "other.test" },
  });
  const [listPage, articlePage, cart, providers, routerContext, hooksContext, router, adapters] =
    await Promise.all([
      import("@/app/blog/page"),
      import("@/app/blog/[slug]/page"),
      import("@/features/cart/cart-provider"),
      import("../support/storefront"),
      import("next/dist/shared/lib/app-router-context.shared-runtime"),
      import("next/dist/shared/lib/hooks-client-context.shared-runtime"),
      import("next/router"),
      import("next/dist/shared/lib/router/adapters"),
    ]);
  const { CartProvider } = cart;
  const { StorefrontProviders } = providers;
  const { AppRouterContext } = routerContext;
  const { PathnameContext, SearchParamsContext } = hooksContext;
  const appRouter = adapters.adaptForAppRouterInstance(router.default);
  const browser = new Window();
  const RenderedElement = Schema.declare((value): value is HTMLElement =>
    Schema.is(Schema.instanceOf(browser.HTMLElement))(value),
  );
  const renderPage = async (page: ReactNode) => {
    const stream = await request.run(() =>
      renderToReadableStream(
        <AppRouterContext.Provider value={appRouter}>
          <PathnameContext.Provider value="/blog">
            <SearchParamsContext.Provider value={searchParams}>
              <StorefrontProviders>
                <CartProvider storage={null}>{page}</CartProvider>
              </StorefrontProviders>
            </SearchParamsContext.Provider>
          </PathnameContext.Provider>
        </AppRouterContext.Provider>,
      ),
    );
    await stream.allReady;
    const html = await new Response(stream).text();
    const body: unknown = new browser.DOMParser().parseFromString(html, "text/html").body;
    await network.idle();
    const container = Schema.decodeUnknownSync(RenderedElement)(body);
    return { container, screen: within(container) };
  };
  return { articlePage, browser, listPage, network, renderPage, request };
};

let runtime: Awaited<ReturnType<typeof setup>>;

beforeEach(async () => {
  rstest.resetModules();
  published = [outdoor, torque, slovak, aboutUs];
  refusal = null;
  forbidden = [];
  textGate = null;
  ownerGate = null;
  runtime = await setup();
});
afterEach(async () => {
  try {
    await runtime.request.close();
  } finally {
    await runtime.network.close();
    await runtime.browser.happyDOM.close();
    rstest.unstubAllEnvs();
  }
});

const contentCalls = async () => {
  const calls = await routeCalls(runtime.network.requests, (call) =>
    call.path.startsWith("/contents"),
  );
  return calls.map((call) => call.route);
};

const articleLinks = (container: HTMLElement) =>
  [...container.querySelectorAll("main article article a")].map((link) =>
    link.getAttribute("href"),
  );

const props = (slug: string) => ({
  params: Promise.resolve({ slug }),
  searchParams: Promise.resolve({}),
});
describe("blog articles from OntOS Content", () => {
  it("keeps public company page selections and canonical URLs on the requested domain", async () => {
    rstest.stubEnv("AKROS_B2B_HOSTS", "shop.test");
    rstest.stubEnv("AKROS_B2B_CLIENT_ID", "company-test-client");
    rstest.stubEnv("AKROS_B2B_CLIENT_SECRET", "company-test-secret");
    const { generateMetadata } = await import("@/app/[slug]/page");
    const metadata = await runtime.request.run(async () => await generateMetadata(props("o-nas")));
    const selection = runtime.network.requests.find((request) =>
      new URL(request.url).pathname.endsWith("/contents/page-o-nas"),
    );
    expect(selection?.headers.get("ontos-channel")).toBe("B2B");
    expect(metadata.alternates?.canonical).toBe("https://shop.test/cs/o-nas");
  });
  it("renders only published pages at root and excludes article selections from the page sitemap", async () => {
    const { default: Page } = await import("@/app/[slug]/page");
    const { publishedPages } = await import("@/ontos/articles");
    published.push(publishedArticle({ useKey: "page-wrong-kind" }));
    const { screen } = await runtime.renderPage(<Page {...props("o-nas")} />);
    expect(screen.getByRole("heading", { level: 1, name: "O nás" })).toBeTruthy();
    expect(await runtime.request.run(async () => await publishedPages("cs"))).toEqual([
      { contentId: aboutUs.contentId, slug: "o-nas" },
    ]);
    published = [];
    const { clearSharedReads } = await import("@/ontos/shared-read");
    clearSharedReads();
    await expect(runtime.request.run(async () => await Page(props("o-nas")))).rejects.toMatchObject(
      { digest: "NEXT_HTTP_ERROR_FALLBACK;404" },
    );
  });
  it("lists the articles published for this market's language and links each to its page", async () => {
    const BlogPage = runtime.listPage.default;
    const { container } = await runtime.renderPage(<BlogPage searchParams={Promise.resolve({})} />);
    const links = articleLinks(container);
    expect(links).toEqual(["/cs/blog/venkovni-srouby", "/cs/blog/utahovaci-momenty"]);
    // One discovery read in Czech, then each listed article at the Content its entry names.
    const calls = await contentCalls();
    expect(calls.toSorted()).toEqual([
      "GET /contents",
      "GET /contents/blog-utahovaci-momenty",
      "GET /contents/blog-venkovni-srouby",
    ]);
  });

  it.each([1, 2, 3])(
    "shows page %i of 59 articles in discovery order, reading only visible bodies",
    async (page) => {
      const BlogPage = runtime.listPage.default;
      published = Array.from({ length: 59 }, (_, index) =>
        publishedArticle({ title: `Článek ${index}`, useKey: `blog-clanek-${index}` }),
      );
      const { container } = await runtime.renderPage(
        <BlogPage searchParams={Promise.resolve({ page: String(page) })} />,
      );
      const links = articleLinks(container);
      expect(links).toEqual(
        published
          .slice((page - 1) * 24, page * 24)
          .map((content) => `/cs/blog/${content.useKey.slice(5)}`),
      );
      const adjacent = page === 3 ? 2 : page + 1;
      expect(container.querySelector(`a[href="/cs/blog?page=${adjacent}"]`)).toBeTruthy();
      const calls = await contentCalls();
      expect(calls.filter((call) => call.startsWith("GET /contents/"))).toHaveLength(links.length);
    },
  );

  it("reads again only the article published since the last list", async () => {
    const { clearSharedReads } = await import("@/ontos/shared-read");
    const BlogPage = runtime.listPage.default;
    const list = async () =>
      await runtime.renderPage(<BlogPage searchParams={Promise.resolve({})} />);
    await list();
    const revised = { ...torque, revisionId: aboutUs.contentId, title: "Nové momenty" };
    published = [outdoor, revised];
    clearSharedReads();
    const before = await contentCalls();
    const { screen } = await list();
    expect(screen.getByRole("link", { name: "Nové momenty" })).toBeTruthy();
    const calls = await contentCalls();
    expect(calls.slice(before.length)).toEqual([
      "GET /contents",
      "GET /contents/blog-utahovaci-momenty",
    ]);
  });

  it("finishes the texts of a search that was answered without them, from one list", async () => {
    const { publishedTitles } = await import("@/ontos/articles");
    const slow = Promise.withResolvers<null>();
    textGate = slow.promise;
    const search = nextRequest(`${runtime.network.origin}/api/ontos/search`, {
      headers: { "x-akros-market-locale": "cs" },
    });
    const titles = search.run(async () => await publishedTitles("cs"));
    await rstest.waitFor(async () => expect(await contentCalls()).toHaveLength(4));
    await search.close();
    slow.resolve(null);
    const expected = [
      { kind: "article", path: "/blog/venkovni-srouby" },
      { kind: "article", path: "/blog/utahovaci-momenty" },
      { kind: "page", path: "/o-nas" },
    ];
    expect(await titles).toMatchObject(expected);
    expect(await runtime.request.run(async () => await publishedTitles("cs"))).toMatchObject(
      expected,
    );
    const calls = await contentCalls();
    expect(calls.toSorted()).toEqual([
      "GET /contents",
      "GET /contents/blog-utahovaci-momenty",
      "GET /contents/blog-venkovni-srouby",
      "GET /contents/page-o-nas",
    ]);
  });

  it.each(["blog-text-100", "a-2-248"])(
    "serves the selected page at its localized canonical address for %s",
    async (slug) => {
      const { default: Page, generateMetadata } = await import("@/app/[slug]/page");
      published = [
        publishedArticle({ kind: "PAGE", title: "Vybraná stránka", useKey: `page-${slug}` }),
      ];
      const { screen } = await runtime.renderPage(<Page {...props(slug)} />);
      expect(screen.getByRole("heading", { name: "Vybraná stránka" })).toBeTruthy();
      const metadata = await runtime.request.run(async () => await generateMetadata(props(slug)));
      expect(metadata.alternates?.canonical).toBe(`https://shop.test/cs/${slug}`);
    },
  );
  it("answers the shipping page before its tariffs are read", async () => {
    const { default: Page } = await import("@/app/[slug]/page");
    published = [
      publishedArticle({ kind: "PAGE", title: "Doprava", useKey: "page-doprava-a-platba" }),
    ];
    const slow = Promise.withResolvers<null>();
    ownerGate = slow.promise;
    try {
      expect(
        await runtime.request.run(async () => await Page(props("doprava-a-platba"))),
      ).toBeTruthy();
    } finally {
      slow.resolve(null);
      await runtime.network.idle();
    }
  });

  it("lists no articles when none are published", async () => {
    published = [aboutUs];
    const BlogPage = runtime.listPage.default;
    const { screen } = await runtime.renderPage(<BlogPage searchParams={Promise.resolve({})} />);

    expect(screen.getByText("Zatím zde nejsou žádné články.")).toBeTruthy();
  });

  it("offers retry when either the blog or an article is unavailable", async () => {
    refusal = edgeProblem(503, "STOREFRONT_UNAVAILABLE");
    const BlogPage = runtime.listPage.default;
    const ArticlePage = runtime.articlePage.default;
    const list = await runtime.renderPage(<BlogPage searchParams={Promise.resolve({})} />);
    const article = await runtime.renderPage(
      <ArticlePage params={Promise.resolve({ slug: "venkovni-srouby" })} />,
    );
    for (const { screen } of [list, article]) {
      expect(screen.getByRole("heading", { name: "Katalog je dočasně nedostupný" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Zkusit znovu" })).toBeTruthy();
    }
  });

  it("lists the other articles when Content refuses to answer one of them", async () => {
    forbidden = [outdoor.useKey];
    const BlogPage = runtime.listPage.default;
    const { container } = await runtime.renderPage(<BlogPage searchParams={Promise.resolve({})} />);
    expect(articleLinks(container)).toEqual(["/cs/blog/utahovaci-momenty"]);
  });

  it("renders one article with its perex, structured body and SEO metadata", async () => {
    const { default: ArticlePage, generateMetadata } = runtime.articlePage;
    const params = Promise.resolve({ slug: "venkovni-srouby" });
    const page = await runtime.renderPage(<ArticlePage params={params} />);
    const screen = within(within(page.screen.getByRole("main")).getByRole("article"));
    expect(screen.getByRole("heading", { level: 1, name: outdoor.title })).toBeTruthy();
    expect(screen.getByText("Jak vybrat šroub, který venku vydrží.")).toBeTruthy();
    expect(screen.getByRole("heading", { level: 2, name: "Materiály" })).toBeTruthy();
    expect(screen.getByText("nerez A4", { selector: "strong" })).toBeTruthy();
    const external = screen.getByRole("link", { name: "webu AKROS" });
    expect(screen.getByRole("link", { name: /Zpět na blog/u }).getAttribute("href")).toBe(
      "/cs/blog",
    );
    expect(external.getAttribute("href")).toBe("https://www.akros.cz/");
    expect(external.getAttribute("rel")).toBe("noopener noreferrer");
    const metadata = await runtime.request.run(async () => await generateMetadata({ params }));
    expect(metadata).toMatchObject({
      alternates: { canonical: "https://shop.test/cs/blog/venkovni-srouby" },
      title: "Šrouby pro venkovní použití | AKROS",
    });
    // No other live market: the article is its only read, without a lookup of its languages.
    expect(await contentCalls()).toEqual(["GET /contents/blog-venkovni-srouby"]);
  });

  it("answers 404 for a withdrawn or an unknown article", async () => {
    const ArticlePage = runtime.articlePage.default;
    const missing = { digest: "NEXT_HTTP_ERROR_FALLBACK;404" };
    await Promise.all(
      ["stazeny", "Not A Slug"].map(async (slug) => {
        await expect(
          runtime.request.run(async () => await ArticlePage({ params: Promise.resolve({ slug }) })),
        ).rejects.toMatchObject(missing);
      }),
    );
  });
});

const words = (text: string) => [{ text, type: "text" }];
const reference = (resourceType: string, moduleId = "commerce.content") => ({
  moduleId,
  resourceId: outdoor.contentId,
  resourceType: `${moduleId}.${resourceType}`,
  tenantId: outdoor.variantId,
});
const renderBlocks = async (...blocks: readonly object[]) => {
  const { clearSharedReads } = await import("@/ontos/shared-read");
  clearSharedReads();
  published = [
    publishedArticle({
      attribution: { factualUpdatedOn: "2026-05-12", subjects: [] },
      blocks: blocks.map((block, index) => ({ blockId: `part-${index}`, subjects: [], ...block })),
      useKey: outdoor.useKey,
    }),
  ];
  const Page = runtime.articlePage.default;
  const { screen } = await runtime.renderPage(
    <Page params={Promise.resolve({ slug: "venkovni-srouby" })} />,
  );
  return within(screen.getByRole("main")).getByRole("article");
};

it("keeps emphasis, escaped text and refused link wording in the lead, and heading levels in order", async () => {
  const article = await renderBlocks(
    {
      spans: [
        { emphasis: "emphasis", text: "<script>", type: "text" },
        { link: { target: { type: "external", usable: false }, text: "odkaz" }, type: "link" },
      ],
      type: "paragraph",
    },
    ...[2, 3, 4].map((level) => ({ level, text: `Nadpis ${level}`, type: "heading" })),
  );
  expect(article.querySelector("em")?.textContent).toBe("<script>");
  expect(article.textContent).toContain("odkaz");
  expect(within(article).queryByRole("link", { name: "odkaz" })).toBeNull();
  expect([...article.querySelectorAll("h2,h3,h4")].map((node) => node.tagName)).toEqual([
    "H2",
    "H3",
    "H4",
  ]);
});

it("keeps instructions in order, sparse measurements aligned, and the FAQ readable", async () => {
  const article = await renderBlocks(
    {
      steps: [{ spans: words("Vrtat") }, { spans: words("Upevnit") }],
      type: "procedure",
    },
    {
      caption: words("Rozměry"),
      columns: [
        { header: "A", key: "a", subjects: [] },
        { header: "B", key: "b", subjects: [], unit: "mm" },
      ],
      rows: [
        { cells: { b: words("25") }, label: "Délka", rowId: "length", subjects: [], unit: "mm" },
      ],
      type: "comparisonTable",
    },
    {
      answer: words("Opatrně."),
      otherPhrasings: ["Jak na to?"],
      question: "Jak?",
      type: "questionAnswer",
    },
  );
  const body = within(article);
  expect([...article.querySelectorAll("ol li")].map((step) => step.textContent)).toEqual([
    "Vrtat",
    "Upevnit",
  ]);
  const table = within(body.getByRole("table", { name: "Rozměry" }));
  expect(table.getByRole("rowheader", { name: "Délka (mm)" })).toBeTruthy();
  expect(table.getAllByRole("cell").map((cell) => cell.textContent)).toEqual(["", "25"]);
  expect(body.getByRole("heading", { level: 3, name: "Jak?" })).toBeTruthy();
  expect(body.getByText("Jak na to?")).toBeTruthy();
  expect(body.getByText("Opatrně.")).toBeTruthy();
});

it("retains test context and links the allowed source", async () => {
  const article = await renderBlocks({
    conditions: "Sucho",
    findings: words("Vyhovuje"),
    method: "Tah",
    source: {
      link: {
        target: { type: "external", url: "https://www.akros.cz/", usable: true },
        text: "Protokol",
      },
      text: "Laboratoř",
    },
    testedOn: "2026-01-02",
    type: "testResult",
  });
  const result = within(article);
  expect(result.getByText("Metoda: Tah")).toBeTruthy();
  expect(result.getByText("Podmínky: Sucho")).toBeTruthy();
  expect(result.getByText("Vyhovuje")).toBeTruthy();
  expect(result.getByRole("link", { name: "Protokol" }).getAttribute("href")).toBe(
    "https://www.akros.cz/",
  );
});

it("renders governed images in the list, detail, social preview and body", async () => {
  const coverImage = { alt: "Kryt", height: 200, path: "/obrazky/clanky/cover/full", width: 400 };
  const ogImage = { ...coverImage, path: "/obrazky/clanky/share/full" };
  published = [publishedArticle({ coverImage, ogImage, useKey: outdoor.useKey })];
  const Blog = runtime.listPage.default;
  const { default: Page, generateMetadata } = runtime.articlePage;
  const params = Promise.resolve({ slug: "venkovni-srouby" });
  const list = await runtime.renderPage(<Blog searchParams={Promise.resolve({})} />);
  const detail = await runtime.renderPage(<Page params={params} />);
  const card = list.screen.getByRole("img", { name: "Kryt" });
  const intro = detail.screen.getByRole("img", { name: "Kryt" });
  for (const image of [card, intro]) {
    expect(image.getAttribute("srcset")).toContain(
      `/_next/image?url=${encodeURIComponent(coverImage.path)}`,
    );
  }
  expect(card.getAttribute("sizes")).toBe("100px");
  expect(intro.getAttribute("sizes")).toContain("250px");
  const metadata = await runtime.request.run(async () => await generateMetadata({ params }));
  expect(metadata.openGraph?.images).toMatchObject([{ url: `https://shop.test${ogImage.path}` }]);
  const article = await renderBlocks({
    alt: "Kryt",
    assetRef: reference("asset", "core.media"),
    image: coverImage,
    type: "mediaPlacement",
  });
  expect(
    article
      .querySelector('figure img[width="400"][height="200"][loading="lazy"]')
      ?.getAttribute("srcset"),
  ).toContain(`/_next/image?url=${encodeURIComponent(coverImage.path)}`);
});

it("keeps company page images available without going through the gated optimizer", async () => {
  rstest.stubEnv("AKROS_B2B_HOSTS", "shop.test");
  rstest.stubEnv("AKROS_B2B_CLIENT_ID", "company-test-client");
  rstest.stubEnv("AKROS_B2B_CLIENT_SECRET", "company-test-secret");
  const coverImage = {
    alt: "Pobočka",
    height: 200,
    path: "/obrazky/clanky/page-o-nas/cs/a/b/c/full",
    width: 400,
  };
  published = [
    publishedArticle({ coverImage, kind: "PAGE", title: "O nás", useKey: "page-o-nas" }),
  ];
  const { default: Page } = await import("@/app/[slug]/page");
  const { screen } = await runtime.renderPage(<Page {...props("o-nas")} />);
  const photo = screen.getByRole("img", { name: "Pobočka" });
  expect(photo.getAttribute("src")).toBe(coverImage.path);
  expect(photo.hasAttribute("srcset")).toBe(false);
});

it("renders a caption without treating an asset identity as a file grant", async () => {
  const article = await renderBlocks({
    alt: "Šroub",
    assetRef: reference("asset", "core.media"),
    caption: words("Obrázek 1"),
    summary: words("Detail"),
    transcript: words("Přepis"),
    type: "mediaPlacement",
  });
  const figure = within(article).getByRole("figure");
  expect(figure.querySelector("figcaption")?.textContent).toBe("Obrázek 1");
  const media = within(figure);
  expect(media.getByText("Médium není dostupné. Šroub")).toBeTruthy();
  expect(media.getByText("Detail")).toBeTruthy();
  expect(media.getByText("Přepis")).toBeTruthy();
  expect(media.queryByRole("img")).toBeNull();
});

it("expands the public reference and explains an unavailable slot", async () => {
  const ref = {
    blockVariantRef: reference("content-variant"),
    contentRef: reference("content"),
    type: "blockReference",
  };
  const article = await renderBlocks(
    {
      ...ref,
      content: {
        blocks: [{ blockId: "step", spans: words("Utáhnout"), subjects: [], type: "paragraph" }],
        revisionRef: reference("content-revision"),
        status: "PUBLISHED",
        title: "Montáž",
        titleSubjects: [],
      },
    },
    { ...ref, content: { reason: "WITHDRAWN", status: "UNAVAILABLE" } },
  );
  const body = within(article);
  expect(body.getByRole("heading", { name: "Montáž" })).toBeTruthy();
  expect(body.getByText("Utáhnout")).toBeTruthy();
  expect(body.getByText("Tato část článku není dostupná.")).toBeTruthy();
});

it("places a published category reference only in the current company's live tree", async () => {
  const { categoryReferenceId } =
    await import("@app/merchandise-storefront-contracts/category-reference");
  const { getConfig } = await import("@/ontos/config");
  const { fixtureCategories } = await import("../support/catalog-fixture");
  const catalog = await import("@/ontos/catalog-server");
  const tree = rstest
    .spyOn(catalog, "getCategoryTree")
    .mockResolvedValue([{ ...fixtureCategories[0], id: "290", slug: "din-933" }]);
  const category = (company: string, text: string) => ({
    link: {
      target: {
        productCategoryRef: {
          moduleId: "commerce.catalog",
          resourceId: categoryReferenceId(company, "290"),
          resourceType: "commerce.catalog.product-category",
          tenantId: "a9de836a-96c4-446b-9473-310186b906bb",
        },
        type: "productCategory",
        verification: "NOT_VERIFIED_BY_CONTENT",
      },
      text,
    },
    type: "link",
  });
  try {
    const article = await renderBlocks({
      spans: [
        category(getConfig().legalEntityId, "Šrouby"),
        category("d4f137d5-d089-4345-b7de-72a2d8a3ed10", "Jiná firma"),
      ],
      type: "paragraph",
    });
    const body = within(article);
    expect(body.getByRole("link", { name: "Šrouby" }).getAttribute("href")).toBe(
      "/cs/kategorie/din-933",
    );
    expect(article.textContent).toContain("Jiná firma");
    expect(body.queryByRole("link", { name: "Jiná firma" })).toBeNull();
  } finally {
    tree.mockRestore();
  }
});
