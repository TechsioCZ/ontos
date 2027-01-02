import { Schema } from "effect";
import { staffSessionHeaders } from "@/lib/staff-session";

export interface PasswordChangeRequest {
  readonly currentPassword: string;
  readonly newPassword: string;
}

export type ChangePassword = (request: PasswordChangeRequest) => Promise<void>;

/** A refusal the server explains in the customer's language; any other failure shows the generic message. */
export class PasswordChangeRefusedError extends Error {
  override readonly name = "PasswordChangeRefusedError";
}

const isRefusalResponse = Schema.is(Schema.Struct({ message: Schema.String }));

/** Submits the signed-in customer's change; the storefront route verifies the current password in OntOS. */
export const requestPasswordChange = async (request: PasswordChangeRequest): Promise<void> => {
  const response = await fetch("/api/ontos/account/password", {
    body: JSON.stringify(request),
    headers: { "content-type": "application/json", ...staffSessionHeaders() },
    method: "POST",
  });
  if (!response.ok) {
    const result: unknown = await response.json().catch(() => ({}));
    throw new PasswordChangeRefusedError(isRefusalResponse(result) ? result.message : "");
  }
};
