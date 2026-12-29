import type { Dictionary } from "@/i18n";

type Copy = Dictionary["account"]["orderDetail"] & { viewPdf: string };

export const orderDocumentCopy = ({ account, productActions }: Dictionary): Copy => ({
  ...account.orderDetail,
  viewPdf: `${account.orders.open} PDF / ${productActions.print}`,
});
