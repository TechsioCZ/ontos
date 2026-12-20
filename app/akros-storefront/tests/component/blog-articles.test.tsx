// @vitest-environment node
import type { ReactNode } from "react";
import { renderToReadableStream } from "react-dom/server.edge";
import { within } from "@testing-library/react";
import { Schema } from "effect";
import { Window } from "happy-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

let published: ContentJson[];
let refusal: Response | null;
/** Use keys whose text the edge refuses with the owner's 403, the way an article naming a Product does without Assortment. */
let forbidden: string[];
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
        ...matching
          .slice(start, end)
          .map((content) => publishedEntry(content.useKey, content.language, content.contentId)),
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
  const network = await serveHttp(
    async (request) => contentsRoute(request) ?? (await markets(request)),
  );
  vi.stubEnv("ONTOS_SHELL_URL", network.origin);
  stubStorefrontClient();
  vi.stubEnv("STOREFRONT_BRAND", "akros");
  const request = nextRequest(`${network.origin}/cs/blog`, {
    headers: { host: "shop.test", "x-akros-market-locale": "cs" },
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
  vi.resetModules();
  published = [outdoor, torque, slovak, aboutUs];
  refusal = null;
  forbidden = [];
  runtime = await setup();
});
afterEach(async () => {
  try {
    await runtime.request.close();
  } finally {
    await runtime.network.close();
    await runtime.browser.happyDOM.close();
    vi.unstubAllEnvs();
  }
});

const contentCalls = async () => {
  const calls = await routeCalls(runtime.network.requests, (call) =>
    call.path.startsWith("/contents"),
  );
  return calls.map((call) => call.route);
};

const props = (slug: string) => ({
  params: Promise.resolve({ slug }),
  searchParams: Promise.resolve({}),
});
describe("blog articles from OntOS Content", () => {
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
    await expect(runtime.request.run(async () => await Page(props("o-nas")))).rejects.toMatchObject(
      { digest: "NEXT_HTTP_ERROR_FALLBACK;404" },
    );
  });
  it("lists the articles published for this market's language and links each to its page", async () => {
    const BlogPage = runtime.listPage.default;
    const { container, screen } = await runtime.renderPage(
      <BlogPage searchParams={Promise.resolve({})} />,
    );
    const titles = within(screen.getByRole("main"))
      .getAllByRole("heading", { level: 2 })
      .map((node) => node.textContent);
    expect(titles).toEqual([outdoor.title, torque.title]);
    expect(screen.getByText("Utahovací momenty pro závity M4 až M20.")).toBeTruthy();
    const links = [...container.querySelectorAll(".sf-blog-card a")].map((link) =>
      link.getAttribute("href"),
    );
    expect(links).toEqual(["/cs/blog/venkovni-srouby", "/cs/blog/utahovaci-momenty"]);
    // One discovery read in Czech, then each listed article at the Content its entry names.
    const calls = await contentCalls();
    expect(calls[0]).toBe("GET /contents");
    expect(calls.slice(1).toSorted()).toEqual([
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
      const { container, screen } = await runtime.renderPage(
        <BlogPage searchParams={Promise.resolve({ page: String(page) })} />,
      );
      const titles = within(screen.getByRole("main"))
        .getAllByRole("heading", { level: 2 })
        .map((node) => node.textContent);
      expect(titles).toEqual(
        published.slice((page - 1) * 24, page * 24).map((content) => content.title),
      );
      const adjacent = page === 3 ? 2 : page + 1;
      expect(container.querySelector(`a[href="/cs/blog?page=${adjacent}"]`)).toBeTruthy();
      const calls = await contentCalls();
      expect(calls.filter((call) => call.startsWith("GET /contents/"))).toHaveLength(titles.length);
    },
  );

  it("says plainly that nothing is published yet", async () => {
    published = [aboutUs];
    const BlogPage = runtime.listPage.default;
    const { screen } = await runtime.renderPage(<BlogPage searchParams={Promise.resolve({})} />);
    expect(screen.getByText("Zatím zde nejsou žádné články.")).toBeTruthy();
    expect(within(screen.getByRole("main")).queryByRole("heading", { level: 2 })).toBeNull();
  });

  it("shows the standard outage message with a retry when Content cannot be read, never an empty blog", async () => {
    refusal = edgeProblem(503, "STOREFRONT_UNAVAILABLE");
    const BlogPage = runtime.listPage.default;
    const { container, screen } = await runtime.renderPage(
      <BlogPage searchParams={Promise.resolve({})} />,
    );
    expect(container.querySelector(".sf-blog-outage")).not.toBeNull();
    expect(screen.getByText("Katalog je dočasně nedostupný")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Zkusit znovu" })).toBeTruthy();
    expect(screen.queryByText("Zatím zde nejsou žádné články.")).toBeNull();
  });

  it("lists the other articles when Content refuses to answer one of them", async () => {
    forbidden = [outdoor.useKey];
    const BlogPage = runtime.listPage.default;
    const { container, screen } = await runtime.renderPage(
      <BlogPage searchParams={Promise.resolve({})} />,
    );
    expect(container.querySelector(".sf-blog-outage")).toBeNull();
    expect(
      within(screen.getByRole("main"))
        .getAllByRole("heading", { level: 2 })
        .map((node) => node.textContent),
    ).toEqual([torque.title]);
  });

  it("shows the same outage message on an article page when Content cannot be read", async () => {
    refusal = edgeProblem(503, "STOREFRONT_UNAVAILABLE");
    const { default: ArticlePage } = runtime.articlePage;
    const { container, screen } = await runtime.renderPage(
      <ArticlePage params={Promise.resolve({ slug: "venkovni-srouby" })} />,
    );
    expect(container.querySelector(".sf-blog-outage")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Zkusit znovu" })).toBeTruthy();
    expect(screen.queryByRole("heading", { level: 1 })?.textContent).toBe("Blog");
  });

  it("renders one article with its perex, structured body and SEO metadata", async () => {
    const { default: ArticlePage, generateMetadata } = runtime.articlePage;
    const params = Promise.resolve({ slug: "venkovni-srouby" });
    const { container } = await runtime.renderPage(<ArticlePage params={params} />);
    const article = container.querySelector<HTMLElement>(".sf-article");
    if (article === null) {
      throw new Error("The article is not rendered");
    }
    const screen = within(article);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(outdoor.title);
    expect(container.querySelector(".sf-article__perex")?.textContent).toBe(
      "Jak vybrat šroub, který venku vydrží.",
    );
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Materiály");
    expect(container.querySelector(".sf-article strong")?.textContent).toBe("nerez A4");
    const external = screen.getByRole("link", { name: "webu AKROS" });
    expect(external.getAttribute("href")).toBe("https://www.akros.cz/");
    expect(external.getAttribute("rel")).toBe("noopener noreferrer nofollow");
    expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toContain(
      "Nerez A4 k moři a bazénu",
    );
    const metadata = await runtime.request.run(async () => await generateMetadata({ params }));
    expect(metadata).toMatchObject({
      alternates: { canonical: "https://shop.test/cs/blog/venkovni-srouby" },
      description: "Průvodce výběrem venkovních šroubů.",
      title: "Šrouby pro venkovní použití | AKROS",
    });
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
  published = [
    publishedArticle({
      attribution: { factualUpdatedOn: "2026-05-12", subjects: [] },
      blocks: blocks.map((block, index) => ({ blockId: `part-${index}`, subjects: [], ...block })),
      useKey: outdoor.useKey,
    }),
  ];
  const Page = runtime.articlePage.default;
  const { container } = await runtime.renderPage(
    <Page params={Promise.resolve({ slug: "venkovni-srouby" })} />,
  );
  const article = container.querySelector(".sf-article");
  if (!article) {
    throw new Error("Article unavailable");
  }
  return article;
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
  expect(article.querySelector(".sf-article__perex em")?.textContent).toBe("<script>");
  expect(article.querySelector(".sf-article__perex")?.textContent).toBe("<script>odkaz");
  expect(article.querySelector(".sf-article__perex :is(a,script)")).toBeNull();
  expect(article.querySelector("time")?.textContent).toBe("12. 5. 2026");
  expect([...article.querySelectorAll("h2,h3,h4")].map((node) => node.tagName)).toEqual([
    "H2",
    "H3",
    "H4",
  ]);
});

it("numbers procedure steps in authored order", async () => {
  const article = await renderBlocks({
    steps: [{ spans: words("Vrtat") }, { spans: words("Upevnit") }],
    type: "procedure",
  });
  expect([...article.querySelectorAll("ol li")].map((node) => node.textContent)).toEqual([
    "Vrtat",
    "Upevnit",
  ]);
});

it("aligns sparse comparison values by column key and keeps both units", async () => {
  const article = await renderBlocks({
    caption: words("Rozměry"),
    columns: [
      { header: "A", key: "a", subjects: [] },
      { header: "B", key: "b", subjects: [], unit: "mm" },
    ],
    rows: [
      { cells: { b: words("25") }, label: "Délka", rowId: "length", subjects: [], unit: "mm" },
    ],
    type: "comparisonTable",
  });
  expect(article.querySelector("caption")?.textContent).toBe("Rozměry");
  expect(article.querySelector("th:last-child")?.textContent).toBe("B (mm)");
  expect([...article.querySelectorAll("tbody tr > *")].map((node) => node.textContent)).toEqual([
    "Délka (mm)",
    "",
    "25",
  ]);
});

it("shows alternate questions alongside their answer", async () => {
  const article = await renderBlocks({
    answer: words("Opatrně."),
    otherPhrasings: ["Jak na to?"],
    question: "Jak?",
    type: "questionAnswer",
  });
  expect(article.querySelector("section")?.textContent).toBe("Jak?Jak na to?Opatrně.");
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
  expect(article.querySelector("aside")?.textContent).toMatch(
    /2026-01-02.*Tah.*Sucho.*Vyhovuje.*Laboratoř.*Protokol/u,
  );
  expect(article.querySelector("aside a")?.getAttribute("href")).toBe("https://www.akros.cz/");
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
  expect(list.container.querySelector('.sf-blog-card img[alt="Kryt"]')?.getAttribute("src")).toBe(
    coverImage.path,
  );
  expect(detail.container.querySelector('.sf-article img[alt="Kryt"]')?.getAttribute("src")).toBe(
    coverImage.path,
  );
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
      ?.getAttribute("src"),
  ).toBe(coverImage.path);
});

it("publishes the media wording without treating an asset identity as a file grant", async () => {
  const article = await renderBlocks({
    alt: "Šroub",
    assetRef: reference("asset", "core.media"),
    caption: words("Obrázek 1"),
    summary: words("Detail"),
    transcript: words("Přepis"),
    type: "mediaPlacement",
  });
  expect(article.querySelector("figure")?.textContent).toContain("ŠroubDetailPřepisObrázek 1");
  expect(article.querySelector("figcaption")?.textContent).toBe("Obrázek 1");
  expect(article.querySelector("figure img")).toBeNull();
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
  expect(article.querySelector("section")?.textContent).toBe("MontážUtáhnout");
  expect(article.textContent).toContain("Tato část článku není dostupná.");
});

it("places a published category reference only in the current company's live tree", async () => {
  const { categoryReferenceId } =
    await import("@app/merchandise-storefront-contracts/category-reference");
  const { getConfig } = await import("@/ontos/config");
  const { fixtureCategories } = await import("../support/catalog-fixture");
  const catalog = await import("@/ontos/catalog-server");
  const tree = vi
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
    expect(article.querySelector('a[href="/cs/kategorie/din-933"]')?.textContent).toBe("Šrouby");
    expect(article.textContent).toContain("Jiná firma");
  } finally {
    tree.mockRestore();
  }
});
