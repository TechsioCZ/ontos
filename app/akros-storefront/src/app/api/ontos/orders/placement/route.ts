import { storefrontRuntime } from "@/ontos/runtime";
import { createOperation } from "@ontos/storefront-runtime";
import "server-only";
import { marketReadsFor } from "@/ontos/active-market";
import { guard, jsonBody, problem, requestDictionary } from "@/ontos/http";
import { parsePlacementRequest, readPlacedOrder } from "@/ontos/order-placement";

const noStore = { "cache-control": "no-store" };

/**
 * Verifies a sent but unconfirmed order by its secret submission id: `placed` with the order to confirm, or
 * `not-placed` (OntOS knows no such order: nothing was ordered). An owner outage is a problem, never `not-placed`.
 */
export const POST = async (request: Request) => {
  const t = requestDictionary(request);
  const lifetime = storefrontRuntime.runSync(createOperation({ signal: request.signal }));
  try {
    guard(request, t);
    const parsed = parsePlacementRequest(await jsonBody(request, t, lifetime));
    if (!parsed) {
      return Response.json(
        { message: t.server.orderStatus.invalid },
        { headers: noStore, status: 400 },
      );
    }
    const order = await readPlacedOrder(parsed.clientRequestId, marketReadsFor(lifetime), {
      operation: lifetime,
    });
    return Response.json(order === null ? { state: "not-placed" } : { ...order, state: "placed" }, {
      headers: noStore,
    });
  } catch (error) {
    return problem(error, t.server.outage.orderStatus, noStore);
  } finally {
    lifetime.dispose();
  }
};
