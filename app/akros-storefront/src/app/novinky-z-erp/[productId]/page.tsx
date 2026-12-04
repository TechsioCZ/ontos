import { redirect } from "next/navigation";

import { marketHref } from "@/ontos/active-market";
import { readProducts } from "@/ontos/catalog-server";

interface ErpProductPageProps {
  params: Promise<{ productId: string }>;
}

/**
 * An old „Novinky z ERP“ link names a main Catalog product. Its Symmy import is the merchandise product
 * `symmy-<Catalog product id>`: the link opens that product's normal page, or the shop when it is not sold.
 */
const ErpProductPage = async ({ params }: ErpProductPageProps): Promise<never> => {
  const { productId: rawProductId } = await params;
  const productId = decodeURIComponent(rawProductId).trim();
  const page =
    productId === ""
      ? undefined
      : await readProducts(
          { page: 1, pageSize: 1, productIds: [`symmy-${productId}`] },
          "card",
        ).catch(() => {
          /* empty */
        });
  const slug = page?.products[0]?.slug;
  redirect(await marketHref(slug === undefined ? "/" : `/produkt/${encodeURIComponent(slug)}`));
};

export default ErpProductPage;
