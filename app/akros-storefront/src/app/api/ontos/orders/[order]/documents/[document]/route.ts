import "server-only";
import { Console } from "effect";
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
const attachment = (filename: string) =>
  `attachment; filename="${filename.replaceAll(/[^\u0020-\u007E]|["\\]/gu, "_")}"; filename*=UTF-8''${encodeURIComponent(filename)}`;

/** The signed-in customer's own order's proof; none for a guest or another customer's order. */
const ownOrderProof = async (orderId: string, options: { signal: AbortSignal }) => {
  const account = await readRequestAccount(options);
  if (account === null) {
    return null;
  }
  const { orders } = await readCustomerOrders(account, orderId, 0, options);
  return orders.find(({ id }) => id === orderId)?.clientRequestId ?? null;
};

/**
 * The PDF of one ERP document of an order, for the order's own shopper only. The proof is the order's secret submission
 * id: from `?proof=` (the guest's confirmation page and the order e-mails), or for a signed-in customer from the order
 * the portal session proves is theirs. Another order, a wrong proof or a document without a PDF is 404.
 */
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
    const proof =
      new URL(request.url).searchParams.get("proof") ?? (await ownOrderProof(orderId, options));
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
        "content-disposition": attachment(file.filename),
        "content-type": "application/pdf",
        "x-content-type-options": "nosniff",
      },
    });
  } catch (error) {
    storefrontRuntime.runSync(Console.error("[ontos] order document unavailable", error));
    return new Response(null, { headers: { ...noStore, "retry-after": "5" }, status: 503 });
  }
};
