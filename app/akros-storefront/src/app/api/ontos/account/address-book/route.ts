import { createOperation } from "@ontos/storefront-runtime";
import { getActiveMarket, marketReadsFor } from "@/ontos/active-market";
import {
  changeCustomerAddressBook,
  changeCustomerAddressDefault,
  readCustomerAddressBook,
} from "@/ontos/address-book";
import { addressBookCommandInput } from "@/ontos/address-book-model";
import { OntosError } from "@/ontos/gateway";
import {
  guard,
  jsonBody,
  problem,
  RequestError,
  requestDictionary,
  requestOrigin,
} from "@/ontos/http";
import { storefrontRuntime } from "@/ontos/runtime";
import type { Dictionary } from "@/i18n";

const noStore = { "cache-control": "no-store" };

const refusal = (status: number, t: Dictionary) => {
  const messages = t.server.addresses;
  if (status === 401) {
    return { message: messages.signIn, status: 401 };
  }
  if (status === 400) {
    return { message: messages.invalid, status: 400 };
  }
  if (status === 403) {
    return { message: messages.refused, status: 403 };
  }
  if (status === 409 || status === 422) {
    return { message: messages.conflict, status };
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
    const book = await readCustomerAddressBook(
      requestOrigin(request),
      request.headers.get("cookie"),
      { operation, responseHeaders },
    );
    return Response.json({ book }, { headers: responseHeaders });
  } catch (error) {
    if (OntosError.is(error) && error.status === 401) {
      return Response.json(
        { message: t.server.addresses.signIn },
        { headers: responseHeaders, status: 401 },
      );
    }
    return problem(error, t.server.addresses.loadFailed, responseHeaders);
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
    const command = addressBookCommandInput(await jsonBody(request, t, operation));
    if (command === null) {
      throw new RequestError(400, t.server.addresses.invalid);
    }
    if (command.operation === "add" || command.operation === "update") {
      const { countries } = await getActiveMarket(marketReadsFor(operation));
      if (!countries.includes(command.postalAddress.countryCode)) {
        throw new RequestError(400, t.server.addresses.countryInvalid);
      }
    }
    const options = { operation, responseHeaders };
    await (command.operation === "add" ||
    command.operation === "update" ||
    command.operation === "remove"
      ? changeCustomerAddressBook(origin, request.headers.get("cookie"), command, options)
      : changeCustomerAddressDefault(origin, request.headers.get("cookie"), command, options));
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
    return problem(error, t.server.addresses.saveFailed, responseHeaders);
  } finally {
    operation.dispose();
  }
};
