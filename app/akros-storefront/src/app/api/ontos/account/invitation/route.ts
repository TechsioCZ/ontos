import {
  StorefrontInvitationAcceptanceRequestSchema,
  StorefrontInvitationAcceptanceResponseSchema,
} from "@app/commerce-storefront-api-contracts/invitation-acceptance";
import { Option, Schema } from "effect";
import { portalCookie } from "@/ontos/account";
import { portalRoute } from "@/ontos/gateway";
import { guard, jsonBody, requestOrigin, RequestError } from "@/ontos/http";

const decode = Schema.decodeUnknownOption(
  Schema.Struct({
    ...StorefrontInvitationAcceptanceRequestSchema.fields,
    invitationId: Schema.String.check(Schema.isUUID()),
    requestId: Schema.String.check(Schema.isUUID()),
  }),
);
const accepted = Schema.decodeUnknownOption(StorefrontInvitationAcceptanceResponseSchema);
const isRequestError = Schema.is(Schema.instanceOf(RequestError));
const empty = (status: number) =>
  new Response(null, { headers: { "cache-control": "no-store" }, status });

export const POST = async (request: Request) => {
  try {
    guard(request);
    const origin = requestOrigin(request);
    if (request.headers.get("origin") !== origin) {
      return empty(403);
    }
    const cookie = portalCookie(request.headers.get("cookie"));
    if (!cookie) {
      return empty(401);
    }
    const input = decode(await jsonBody(request));
    if (Option.isNone(input)) {
      return empty(400);
    }
    const { claimProof, invitationId, proofReference, requestId } = input.value;
    const response = await portalRoute(
      {
        body: { claimProof, proofReference },
        cookie,
        idempotencyKey: requestId,
        method: "PUT",
        origin,
        path: `/invitations/${invitationId}/acceptance`,
      },
      { signal: request.signal },
    );
    if (!response.ok) {
      return empty(
        [400, 401, 403, 404, 409, 410, 429].includes(response.status) ? response.status : 503,
      );
    }
    const result = accepted(await response.json());
    return empty(Option.isSome(result) && result.value.invitationId === invitationId ? 204 : 503);
  } catch (error) {
    // Neither the proof nor an upstream error that could quote it belongs in logs or a browser response.
    return empty(isRequestError(error) ? error.status : 503);
  }
};
