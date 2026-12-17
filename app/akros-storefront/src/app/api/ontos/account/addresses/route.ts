import { createOperation } from "@ontos/storefront-runtime";
import { getActiveMarket, marketReadsFor } from "@/ontos/active-market";
import { addCheckoutAddress } from "@/ontos/address-book";
import {
  guard,
  jsonBody,
  problem,
  RequestError,
  requestDictionary,
  requestOrigin,
} from "@/ontos/http";
import { storefrontRuntime } from "@/ontos/runtime";

export const POST = async (request: Request) => {
  const t = requestDictionary(request);
  const headers = new Headers({ "cache-control": "no-store" });
  const operation = storefrontRuntime.runSync(createOperation({ signal: request.signal }));
  try {
    guard(request, t);
    const origin = requestOrigin(request);
    if (request.headers.get("origin") !== origin) {
      throw new RequestError(403, t.server.request.foreignOrigin);
    }
    const { countries } = await getActiveMarket(marketReadsFor(operation));
    const result = await addCheckoutAddress(
      {
        body: await jsonBody(request, t, operation),
        cookie: request.headers.get("cookie"),
        countries,
        origin,
      },
      { operation, responseHeaders: headers },
    );
    if (result === 200) {
      return new Response(null, { headers, status: 204 });
    }
    const status = [400, 401, 403, 409, 422, 429].includes(result) ? result : 503;
    return Response.json({ message: t.checkout.address.bookSaveFailed }, { headers, status });
  } catch (error) {
    return problem(error, t.checkout.address.bookSaveFailed, headers);
  } finally {
    operation.dispose();
  }
};
