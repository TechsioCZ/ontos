import "server-only";
import { createCatalog } from "@/ontos/catalog-model";
import { getNavigationModel, readProducts } from "@/ontos/catalog-server";

/**
 * The same reads the pages make (shared public data): does this product or category exist and sell, and under which slug does
 * the request language show it? Undefined: not found. A path that names no product or category answers `true`.
 */
const shownSlug = async (path: string): Promise<string | true | undefined> => {
  const { kind, raw } =
    /^\/(?<kind>produkt|kategorie)\/(?<raw>[^/]+)\/?$/u.exec(path)?.groups ?? {};
  if (kind === undefined || raw === undefined) {
    return true;
  }
  const id = decodeURIComponent(raw);
  if (kind === "produkt") {
    const page = await readProducts({ pageSize: 1, slug: id }, "full", false, { shared: true });
    const model = createCatalog(page, { categories: [] });
    return model.getProductBySlug(id)?.slug;
  }
  // Navigation has every localized slug of a category with products; only one without any is read by itself.
  const catalog = await getNavigationModel(id);
  return catalog.getCategoryBySlug(id)?.slug;
};

/**
 * Proxy → here before a document render (internal Czech page path): 404 lets the proxy answer the not-found page with
 * its real status; a product or category answers its shown slug, so the proxy moves another language's slug to it in
 * the same redirect as the page words.
 */
const headers = { "cache-control": "no-store" };

export const GET = async (request: Request) => {
  const path = new URL(request.url).searchParams.get("path") ?? "";
  const found = await shownSlug(path).catch((): true => true);
  if (found === undefined) {
    return new Response(null, { headers, status: 404 });
  }
  return found === true
    ? new Response(null, { headers, status: 204 })
    : Response.json({ slug: found }, { headers });
};
