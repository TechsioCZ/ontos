import { Option, Schema } from "effect";
import { storefrontRuntime } from "@/ontos/runtime";
import { createOperation } from "@ontos/storefront-runtime";
import "server-only";
import { portalRequest } from "@/ontos/account";
import type { Dictionary } from "@/i18n";
import {
  guard,
  jsonBody,
  problem,
  RequestError,
  requestDictionary,
  requestOrigin,
} from "@/ontos/http";
import { passwordChangeInput } from "@/ontos/password-change-model";

const noStore = { "cache-control": "no-store" };

/** The owner's message for a refusal, in the request's language; the owner's raw body never reaches the browser. */
const refusal = (status: number, t: Dictionary, code: string | undefined) => {
  const messages = t.server.password;
  if (code === "PORTAL_CURRENT_PASSWORD_INVALID") {
    return messages.currentInvalid;
  }
  if (status === 401) {
    return messages.signIn;
  }
  if (status === 429) {
    return messages.rateLimited;
  }
  if (status === 400) {
    return messages.invalid;
  }
  if (status === 403) {
    return messages.refused;
  }
  return messages.unavailable;
};

const parseOwnerCode = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ code: Schema.String })),
);
const ownerCode = async (response: Response): Promise<string | undefined> => {
  try {
    return Option.getOrUndefined(parseOwnerCode(await response.text()))?.code;
  } catch {
    return undefined;
  }
};

export const POST = async (request: Request) => {
  const t = requestDictionary(request);
  const responseHeaders = new Headers(noStore);
  const lifetime = storefrontRuntime.runSync(createOperation({ signal: request.signal }));
  try {
    guard(request, t);
    const origin = requestOrigin(request);
    if (request.headers.get("origin") !== origin) {
      throw new RequestError(403, t.server.request.foreignOrigin);
    }
    const input = passwordChangeInput(await jsonBody(request, t, lifetime));
    if (!input) {
      throw new RequestError(400, t.server.password.invalid);
    }
    // The owner admits the live session, verifies the current password and never echoes either password.
    const response = await portalRequest(
      "passwordChange",
      origin,
      request.headers.get("cookie"),
      input,
      undefined,
      { operation: lifetime, responseHeaders },
    );
    if (response.ok) {
      return Response.json({ outcome: "PASSWORD_CHANGED" }, { headers: responseHeaders });
    }
    const status = [400, 401, 403, 429].includes(response.status) ? response.status : 503;
    const message = refusal(status, t, await ownerCode(response));
    return Response.json({ message }, { headers: responseHeaders, status });
  } catch (error) {
    return problem(error, t.server.password.unavailable, responseHeaders);
  } finally {
    lifetime.dispose();
  }
};
