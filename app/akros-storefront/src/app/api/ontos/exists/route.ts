import "server-only";
import { getCatalog, getCatalogPage } from "@/ontos/catalog-server";

/** The same reads the pages make (shared, 15 s): does this product or category exist and sell? */
const exists = async (path: string): Promise<boolean> => {
  const { kind, raw } =
    /^\/(?<kind>produkt|kategorie)\/(?<raw>[^/]+)\/?$/u.exec(path)?.groups ?? {};
  if (kind === undefined || raw === undefined) {
    return true;
  }
  const id = decodeURIComponent(raw);
  if (kind === "produkt") {
    const { model } = await getCatalogPage({ pageSize: 1, slug: id }, { fields: "full" });
    return model.getProductBySlug(id) !== undefined;
  }
  const catalog = await getCatalog(id);
  return catalog.getCategoryBySlug(id) !== undefined;
};

/** Proxy → here before a document render: 404 lets the proxy answer the not-found page with its real status. */
export const GET = async (request: Request) => {
  const path = new URL(request.url).searchParams.get("path") ?? "";
  const found = await exists(path).catch(() => true);
  return new Response(null, {
    headers: { "cache-control": "no-store" },
    status: found ? 204 : 404,
  });
};
