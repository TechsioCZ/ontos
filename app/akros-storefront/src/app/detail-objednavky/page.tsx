import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AccountShell } from "@/components/account-shell";
import { AccountOrderDetail } from "@/features/account/account-order-detail";
import { requireCustomerAccount } from "@/ontos/account";
import { getDictionary } from "@/ontos/active-market";
import { readCustomerOrders } from "@/ontos/customer-orders";
import { readCartProducts } from "@/ontos/catalog-server";
import { createCatalog } from "@/ontos/catalog-model";
import { getConfig } from "@/ontos/config";
import { buildVariantCutHref } from "@/lib/product-variant-links";

export const dynamic = "force-dynamic";

export const generateMetadata = async (): Promise<Metadata> => {
  const { account } = await getDictionary();
  return { title: account.shell.orderDetail };
};
const OrderDetailPage = async ({ searchParams }: { searchParams: Promise<{ order?: string }> }) => {
  const { order: id } = await searchParams;
  if (id === undefined || id.length === 0) {
    await requireCustomerAccount();
    notFound();
  }
  const [{ orders }, dictionary] = await Promise.all([
    readCustomerOrders(requireCustomerAccount(), id),
    getDictionary(),
  ]);
  const order = orders.at(0);
  if (order === undefined) {
    notFound();
  }
  const cutLines = order.lines.flatMap((line) =>
    line.cut === undefined || line.variantId === undefined || line.variantId === ""
      ? []
      : [{ ...line, cut: line.cut, variantId: line.variantId }],
  );
  const snapshot =
    cutLines.length > 0 && getConfig().cutToLengthEnabled
      ? await readCartProducts(cutLines).catch(() => null)
      : null;
  const catalog = snapshot === null ? undefined : createCatalog(snapshot, { categories: [] });
  const cutReorders = cutLines.flatMap((line) => {
    const product = catalog?.getProductById(line.productId);
    const variant = product?.detail.variants.find((candidate) => candidate.id === line.variantId);
    if (product === undefined || variant?.unit !== "m" || variant.cutting?.enabled !== true) {
      return [];
    }
    const variantName = line.variantName?.trim() ?? "";
    return [
      {
        cut: line.cut,
        href: buildVariantCutHref(product.slug, variant.id, {
          length: line.cut.cutLengthMm,
          pieces: line.cut.pieceCount,
        }),
        title: variantName === "" ? line.productName : variantName,
      },
    ];
  });
  return (
    <AccountShell active="orders" title={dictionary.account.orderDetail.title(order.number)}>
      <AccountOrderDetail
        cutReorders={[...new Map(cutReorders.map((entry) => [entry.href, entry])).values()]}
        order={order}
      />
    </AccountShell>
  );
};

export default OrderDetailPage;
