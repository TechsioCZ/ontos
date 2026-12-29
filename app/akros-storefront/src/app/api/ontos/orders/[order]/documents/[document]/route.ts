import "server-only";
import { Console } from "effect";
import { getBrandId } from "@/brand/market-policy";
import { readRequestAccount } from "@/ontos/account";
import { readCustomerOrders } from "@/ontos/customer-orders";
import {
  parseOrderDocumentKey,
  parseOrderDocumentRequest,
  readOrderDocument,
} from "@/ontos/order-documents";
import { storefrontRuntime } from "@/ontos/runtime";

const noStore = { "cache-control": "private, no-store" };
const notFound = () => new Response(null, { headers: noStore, status: 404 });

/** RFC 6266: an ASCII fallback and the exact UTF-8 name. */
const disposition = (filename: string, inline: boolean) =>
  `${inline ? "inline" : "attachment"}; filename="${filename.replaceAll(/[^\u0020-\u007E]|["\\]/gu, "_")}"; filename*=UTF-8''${encodeURIComponent(filename)}`;

/** The signed-in customer's own order's proof; none for a guest or another customer's order. */
const ownOrderProof = async (
  orderId: string,
  document: { kind: string; number: string },
  options: { signal: AbortSignal },
) => {
  const account = await readRequestAccount(options);
  if (account === null) {
    return null;
  }
  const { orders } = await readCustomerOrders(account, orderId, 0, options);
  const order = orders.find(({ id }) => id === orderId);
  const listed = order?.erpState?.documents?.some(
    ({ file, kind, number }) =>
      kind === document.kind && number === document.number && file !== undefined,
  );
  return listed === true ? order?.clientRequestId : undefined;
};

/** AKROS invoices are account-only. ŠroubShop also delivers guest download links in its own e-mails. */
export const GET = async (
  request: Request,
  { params }: { params: Promise<{ document: string; order: string }> },
) => {
  const { document: key, order } = await params;
  const orderId = decodeURIComponent(order);
  const document = parseOrderDocumentKey(decodeURIComponent(key));
  if (document === null) {
    return notFound();
  }
  const options = { signal: request.signal };
  try {
    const query = new URL(request.url).searchParams;
    const inline = query.get("view") === "inline";
    const guestProof = getBrandId() === "sroubshop" && !inline ? query.get("proof") : null;
    const proof = guestProof ?? (await ownOrderProof(orderId, document, options));
    const parsed = parseOrderDocumentRequest({
      ...document,
      clientRequestId: proof ?? undefined,
      orderId,
    });
    if (parsed === null) {
      return notFound();
    }
    const file = await readOrderDocument(parsed, options);
    if (file === undefined) {
      return notFound();
    }
    return new Response(file.bytes, {
      headers: {
        ...noStore,
        "content-disposition": disposition(file.filename, inline),
        "content-security-policy": "frame-ancestors 'none'",
        "content-type": "application/pdf",
        "cross-origin-resource-policy": "same-origin",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
      },
    });
  } catch (error) {
    storefrontRuntime.runSync(Console.error("[ontos] order document unavailable", error));
    return new Response(null, { headers: { ...noStore, "retry-after": "5" }, status: 503 });
  }
};
