import { createOperation } from "@ontos/storefront-runtime";
import { Option, Schema } from "effect";
import { applyCompanyInvitation } from "@/ontos/company-account";
import { companyInvitationCommandInput } from "@/ontos/company-account-model";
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

const refusal = (status: number, code: string | undefined, t: Dictionary) => {
  const messages = t.server.company;
  if (status === 401) {
    return { message: messages.signIn, status: 401 };
  }
  if (status === 400) {
    return { message: messages.invalid, status: 400 };
  }
  if (status === 403) {
    return { message: messages.invitationRefused, status: 403 };
  }
  if (status === 404) {
    return { message: messages.invitationNotFound, status: 404 };
  }
  if (status === 409 || status === 422) {
    return {
      message: code === "ACTION_INVALID_INPUT" ? messages.invitationInvalid : messages.conflict,
      status,
    };
  }
  if (status === 429) {
    return { message: messages.rateLimited, status: 429 };
  }
  return null;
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
    const commandBody: Schema.JsonObject = Object.fromEntries(
      Object.entries(body).filter(([key]) => key !== "counterpartyId"),
    );
    const command = companyInvitationCommandInput(commandBody);
    if (command === null) {
      throw new RequestError(400, t.server.company.invalid);
    }
    if (command.operation === "create" && Number.isNaN(Date.parse(command.expiresAt))) {
      throw new RequestError(400, t.server.company.invitationInvalid);
    }
    const result = await applyCompanyInvitation(
      origin,
      request.headers.get("cookie"),
      counterpartyId,
      command,
      { operation, responseHeaders },
    );
    return Response.json(result, { headers: responseHeaders });
  } catch (error) {
    if (OntosError.is(error)) {
      const answer = refusal(error.status, error.code, t);
      if (answer !== null) {
        return Response.json(
          { message: answer.message },
          { headers: responseHeaders, status: answer.status },
        );
      }
    }
    return problem(error, t.server.company.invitationFailed, responseHeaders);
  } finally {
    operation.dispose();
  }
};
