import "server-only";
import { getConfig } from "@/ontos/config";
import { requestDictionary } from "@/ontos/http";
import { shellFetch } from "@/ontos/shell-fetch";

const isError = (value: unknown): value is Error =>
  value !== null && value !== undefined && Error.prototype.isPrototypeOf(value);

const events = ["ORDER_CREATED", "CONFIRMED", "SHIPPED", "DELIVERED", "CANCELLED"];
const statuses = ["SENDING", "SENT", "RETRY", "FAILED", "UNKNOWN", "SKIPPED"];
type Receipt = { event: string; eventLabel: string | null; status: string; sentAt: string | null };
function toReceipt(value: unknown): Receipt | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const v = value as Record<string, unknown>;
  if (typeof v.event !== "string" || !events.includes(v.event)) {
    return null;
  }
  if (typeof v.status !== "string" || !statuses.includes(v.status)) {
    return null;
  }
  return {
    event: v.event,
    eventLabel: typeof v.eventLabel === "string" && v.eventLabel.length <= 80 ? v.eventLabel : null,
    status: v.status,
    sentAt: typeof v.sentAt === "string" ? v.sentAt : null,
  };
}
export async function GET(request: Request) {
  const t = requestDictionary(request).server.orderEmails;
  const query = new URL(request.url).searchParams;
  const orderNumber = query.get("orderNumber") ?? "";
  // Only the buyer sees receipts: the dispatcher matches the order number AND the e-mail it was placed with.
  const email = (query.get("email") ?? "").trim();
  if (!/^[A-Z0-9][A-Z0-9-]{2,39}$/.test(orderNumber)) {
    return Response.json({ message: t.invalidNumber }, { status: 400 });
  }
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return Response.json({ message: t.missingEmail }, { status: 400 });
  }
  try {
    const params = new URLSearchParams({
      // The Shell's receipt source for storefront orders; any other value is rejected as invalid_query.
      source: "akros-order",
      subjectNumber: orderNumber,
      recipient: email,
    });
    const upstream = await shellFetch(
      `${getConfig().shellUrl}/shell-super-app-api/email/deliveries?${params.toString()}`,
      {
        cache: "no-store",
        signal: AbortSignal.timeout(3000),
      },
    );
    if (!upstream.ok) {
      throw new Error(`dispatcher HTTP ${upstream.status}`);
    }
    const body = (await upstream.json()) as { deliveries?: unknown };
    const deliveries = Array.isArray(body.deliveries)
      ? body.deliveries.map(toReceipt).filter((r): r is Receipt => r !== null)
      : [];
    return Response.json({ deliveries }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    console.error("[AKROS] order e-mail status", isError(error) ? error.message : "failed");
    return Response.json({ message: t.unavailable }, { status: 503 });
  }
}
