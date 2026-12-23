import "server-only";
import { createOperation } from "@ontos/storefront-runtime";
import { storefrontRuntime } from "@/ontos/runtime";
import { getCheckoutRecommendations } from "@/ontos/catalog-server";
import { problem, requestDictionary } from "@/ontos/http";

export const GET = async (request: Request) => {
  const operation = storefrontRuntime.runSync(createOperation({ signal: request.signal }));
  try {
    const cards = await getCheckoutRecommendations({ operation });
    return Response.json(cards, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return problem(error, requestDictionary(request).server.outage.catalog);
  } finally {
    operation.dispose();
  }
};
