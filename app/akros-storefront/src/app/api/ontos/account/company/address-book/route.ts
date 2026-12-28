import { createOperation } from "@ontos/storefront-runtime";
import { Option, Schema } from "effect";
import { getActiveMarket, marketReadsFor } from "@/ontos/active-market";
import { addressBookCommandInput } from "@/ontos/address-book-model";
import {
  changeCompanyAddressBook,
  changeCompanyAddressDefault,
  listCompanyAddressBook,
} from "@/ontos/company-account";
import { OntosError } from "@/ontos/gateway";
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
const decodeUuid = Schema.decodeUnknownOption(Schema.String.check(Schema.isUUID()));
const uuidOf = (value: Schema.Json | undefined): string | null =>
  Option.getOrNull(decodeUuid(value));

const refusal = (status: number, t: Dictionary) => {
  const messages = t.server.company;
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
    const counterpartyId = uuidOf(new URL(request.url).searchParams.get("counterpartyId"));
    if (counterpartyId === null) {
      throw new RequestError(400, t.server.company.invalid);
    }
    const book = await listCompanyAddressBook(
      requestOrigin(request),
      request.headers.get("cookie"),
      counterpartyId,
      { operation, responseHeaders },
    );
    return Response.json({ book }, { headers: responseHeaders });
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
    return problem(error, t.server.company.loadFailed, responseHeaders);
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
    const body = await jsonBody(request, t, operation);
    const { counterpartyId: rawCounterpartyId } = body;
    const counterpartyId = uuidOf(rawCounterpartyId);
    if (counterpartyId === null) {
      throw new RequestError(400, t.server.company.invalid);
    }
    const commandBody = Object.fromEntries(
      Object.entries(body).filter(([key]) => key !== "counterpartyId"),
    );
    const command = addressBookCommandInput(commandBody);
    if (command === null) {
      throw new RequestError(400, t.server.company.invalid);
    }
    if (command.operation === "add" || command.operation === "update") {
      const { countries } = await getActiveMarket(marketReadsFor(operation));
      if (!countries.includes(command.postalAddress.countryCode)) {
        throw new RequestError(400, t.server.company.invalid);
      }
    }
    const options = { operation, responseHeaders };
    await (command.operation === "add" ||
    command.operation === "update" ||
    command.operation === "remove"
      ? changeCompanyAddressBook(
          origin,
          request.headers.get("cookie"),
          counterpartyId,
          command,
          options,
        )
      : changeCompanyAddressDefault(
          origin,
          request.headers.get("cookie"),
          counterpartyId,
          command,
          options,
        ));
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
    return problem(error, t.server.company.saveFailed, responseHeaders);
  } finally {
    operation.dispose();
  }
};
