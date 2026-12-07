import { storefrontRuntime } from "@/ontos/runtime";
import { createOperation } from "@ontos/storefront-runtime";
import "server-only";
import { guard, jsonBody, problem, requestDictionary } from "@/ontos/http";
import { parseOrderStatusRequest, readOrderStatus } from "@/ontos/order-status";

const noStore = { "cache-control": "no-store" };
export const POST = async (request: Request) => {
  const t = requestDictionary(request);
  const lifetime = storefrontRuntime.runSync(createOperation({ signal: request.signal }));
  try {
    guard(request, t);
    const parsed = parseOrderStatusRequest(await jsonBody(request, t, lifetime));
    if (!parsed) {
      return Response.json(
        { message: t.server.orderStatus.invalid },
        { headers: noStore, status: 400 },
      );
    }
    const status = await readOrderStatus(parsed, { operation: lifetime });
    if (!status) {
      return Response.json(
        { message: t.server.orderStatus.notYet },
        { headers: noStore, status: 404 },
      );
    }
    return Response.json(status, { headers: noStore });
  } catch (error) {
    return problem(error, t.server.outage.orderStatus);
  } finally {
    lifetime.dispose();
  }
};
