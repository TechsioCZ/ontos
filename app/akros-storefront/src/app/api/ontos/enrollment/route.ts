import { Option, Schema } from "effect";
import { createOperation } from "@ontos/storefront-runtime";
import "server-only";
import { accountMessage, portalRequest } from "@/ontos/account";
import type { PortalRoute } from "@/ontos/account";
import { storefrontRuntime } from "@/ontos/runtime";
import type { Dictionary } from "@/i18n";
import {
  guard,
  jsonBody,
  problem,
  RequestError,
  requestDictionary,
  requestOrigin,
} from "@/ontos/http";

const noStore = { "cache-control": "no-store" };
const enrollmentRoutes = {
  read: "enrollment",
  restart: "enrollmentRestart",
  resume: "enrollmentResume",
} as const satisfies Record<string, PortalRoute>;
const isAdmitted = Schema.is(Schema.Struct({ state: Schema.Literal("authenticated") }));
const decodeProgress = Schema.decodeUnknownOption(
  Schema.Struct({
    revision: Schema.Number.check(Schema.makeFilter(Number.isInteger, { expected: "an integer" })),
    state: Schema.Literals([
      "IN_PROGRESS",
      "VERIFICATION_REQUIRED",
      "COMPLETE",
      "RECONCILIATION_REQUIRED",
      "TERMINATED",
      "FAILED",
    ]),
  }),
);
const enrollmentMessage = (t: Dictionary, status: number) => {
  if (status === 404) {
    return t.server.account.enrollmentNotFound;
  }
  if (status === 401) {
    return t.server.account.enrollmentSignIn;
  }
  return accountMessage(t, status);
};

const progress = async (request: Request, operation: "read" | "resume" | "restart") => {
  const t = requestDictionary(request);
  const responseHeaders = new Headers(noStore);
  const lifetime = storefrontRuntime.runSync(createOperation({ signal: request.signal }));
  try {
    const url = new URL(request.url);
    if (url.search) {
      throw new RequestError(400, t.server.request.noAccountIdentifier);
    }
    if (operation !== "read") {
      guard(request, t);
      if (request.headers.get("origin") !== requestOrigin(request)) {
        throw new RequestError(403, t.server.request.foreignOrigin);
      }
      const body = await jsonBody(request, t, lifetime);
      if (Object.keys(body).length !== 0) {
        throw new RequestError(400, t.server.request.noAccountIdentifier);
      }
    }
    const cookie = request.headers.get("cookie");
    // A created provider session is not customer admission. Recheck the real account each time.
    const admitted = await portalRequest(
      "account",
      requestOrigin(request),
      cookie,
      undefined,
      undefined,
      { operation: lifetime, responseHeaders },
    );
    if (admitted.ok) {
      const account: unknown = await admitted.json();
      if (account === null) {
        return Response.json(
          { message: accountMessage(t, 503) },
          { headers: responseHeaders, status: 503 },
        );
      }
      if (isAdmitted(account)) {
        return Response.json({ state: "ADMITTED" }, { headers: responseHeaders });
      }
    } else if (admitted.status !== 401 && admitted.status !== 403) {
      return Response.json(
        { message: accountMessage(t, admitted.status) },
        { headers: responseHeaders, status: admitted.status },
      );
    }
    const response = await portalRequest(
      enrollmentRoutes[operation],
      requestOrigin(request),
      cookie,
      operation === "read" ? undefined : {},
      undefined,
      { operation: lifetime, responseHeaders },
    );
    if (!response.ok) {
      return Response.json(
        { message: enrollmentMessage(t, response.status) },
        { headers: responseHeaders, status: response.status },
      );
    }
    const result = decodeProgress(await response.json());
    if (Option.isNone(result)) {
      return Response.json(
        { message: accountMessage(t, 503) },
        { headers: responseHeaders, status: 503 },
      );
    }
    // Never forward Attempt/Party/provider identifiers or private owner failure evidence.
    // The ordered entries retain the public response's state/revision wire order.
    return Response.json(
      Object.fromEntries([
        ["state", result.value.state],
        ["revision", result.value.revision],
      ]),
      { headers: responseHeaders },
    );
  } catch (error) {
    return problem(error, accountMessage(t, 503), responseHeaders);
  } finally {
    lifetime.dispose();
  }
};

export const GET = async (request: Request) => await progress(request, "read");
export const POST = async (request: Request) => await progress(request, "resume");

export const PUT = async (request: Request) => await progress(request, "restart");
