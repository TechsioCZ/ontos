import { createOperation } from "@ontos/storefront-runtime";
import { changeCustomerRetailConsent, readCustomerRetailConsents } from "@/ontos/retail-consents";
import { retailConsentChangeInput } from "@/ontos/retail-consent-model";
import { OntosError } from "@/ontos/gateway";
import { MARKET_LOCALE_HEADER } from "@/ontos/market-locale";
import {
  guard,
  jsonBody,
  problem,
  requestDictionary,
  requestOrigin,
  RequestError,
} from "@/ontos/http";
import { storefrontRuntime } from "@/ontos/runtime";
import type { Dictionary } from "@/i18n";

const noStore = { "cache-control": "no-store" };

const refusal = (status: number, t: Dictionary) => {
  const messages = t.server.consents;
  if (status === 401) {
    return { message: messages.signIn, status: 401 };
  }
  if (status === 400) {
    return { message: messages.invalid, status: 400 };
  }
  if (status === 403) {
    return { message: messages.refused, status: 403 };
  }
  if (status === 404 || status === 409 || status === 412) {
    return { message: messages.changed, status: 409 };
  }
  if (status === 422) {
    return { message: messages.changed, status: 422 };
  }
  if (status === 429) {
    return { message: messages.rateLimited, status: 429 };
  }
  return null;
};

export const GET = async (request: Request) => {
  const t = requestDictionary(request);
  const responseHeaders = new Headers(noStore);
  const operation = storefrontRuntime.runSync(createOperation({ signal: request.signal }));
  try {
    const header = request.headers.get(MARKET_LOCALE_HEADER)?.trim();
    const language = header === undefined || header === "" ? undefined : header;
    const consents = await readCustomerRetailConsents(language, { operation, responseHeaders });
    return Response.json({ consents: [...consents] }, { headers: responseHeaders });
  } catch (error) {
    if (OntosError.is(error)) {
      const answer = refusal(error.status, t);
      if (answer !== null) {
        return Response.json(
          { message: answer.message },
          { headers: responseHeaders, status: answer.status },
        );
      }
    }
    return problem(error, t.server.consents.loadFailed, responseHeaders);
  } finally {
    operation.dispose();
  }
};

export const POST = async (request: Request) => {
  const t = requestDictionary(request);
  const responseHeaders = new Headers(noStore);
  const operation = storefrontRuntime.runSync(createOperation({ signal: request.signal }));
  try {
    guard(request, t);
    const origin = requestOrigin(request);
    if (request.headers.get("origin") !== origin) {
      throw new RequestError(403, t.server.request.foreignOrigin);
    }
    const change = retailConsentChangeInput(await jsonBody(request, t, operation));
    if (change === null) {
      throw new RequestError(400, t.server.consents.invalid);
    }
    await changeCustomerRetailConsent(origin, request.headers.get("cookie"), change, {
      operation,
      responseHeaders,
    });
    return Response.json({ outcome: "SAVED" }, { headers: responseHeaders });
  } catch (error) {
    if (OntosError.is(error)) {
      const answer = refusal(error.status, t);
      if (answer !== null) {
        return Response.json(
          { message: answer.message },
          { headers: responseHeaders, status: answer.status },
        );
      }
    }
    return problem(error, t.server.consents.saveFailed, responseHeaders);
  } finally {
    operation.dispose();
  }
};
