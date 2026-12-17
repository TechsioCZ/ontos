import { storefrontRuntime } from "@/ontos/runtime";
import { createOperation } from "@ontos/storefront-runtime";
import "server-only";
import { guard, jsonBody, problem, requestDictionary } from "@/ontos/http";
import { parsePlacementRequest, settleSubmission } from "@/ontos/order-placement";

/**
 * Settles a sent but unconfirmed order by its secret submission id: `placed` with the order to confirm (and its payment
 * page when it is unpaid online), or `not-placed` (OntOS placed nothing and never will for this id). Anything else,
 * an outage or a refusal, is a problem: never `not-placed`.
 */
export const POST = async (request: Request) => {
  const t = requestDictionary(request);
  const responseHeaders = new Headers({ "cache-control": "no-store" });
  const lifetime = storefrontRuntime.runSync(createOperation({ signal: request.signal }));
  try {
    guard(request, t);
    const parsed = parsePlacementRequest(await jsonBody(request, t, lifetime));
    if (!parsed) {
      return Response.json(
        { message: t.server.orderStatus.invalid },
        { headers: responseHeaders, status: 400 },
      );
    }
    const placement = await settleSubmission(
      request,
      parsed.clientRequestId,
      lifetime,
      responseHeaders,
    );
    return Response.json(placement, { headers: responseHeaders });
  } catch (error) {
    return problem(error, t.server.outage.orderStatus, responseHeaders);
  } finally {
    lifetime.dispose();
  }
};
