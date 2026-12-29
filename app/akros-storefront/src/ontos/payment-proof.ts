import "server-only";
import type { Operation } from "@ontos/storefront-runtime";
import { Schema } from "effect";
import { portalCookie, readAccount } from "@/ontos/account";
import { requestOrigin } from "@/ontos/http";
import type { PaymentStartProof } from "@/ontos/mock-payment";

export const PaymentIdentitySchema = Schema.Struct({
  clientRequestId: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^sf-[a-f0-9-]{36}$/u))),
  orderId: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9-]{8,120}$/u)),
});

/** Never take account or market identity from the posted body. */
export const paymentProof = async (
  request: Request,
  clientRequestId: string | undefined,
  operation: Operation,
  responseHeaders: Headers,
): Promise<PaymentStartProof | null> => {
  if (clientRequestId !== undefined) {
    return { clientRequestId };
  }
  const cookie = request.headers.get("cookie");
  const origin = requestOrigin(request);
  const account = await readAccount(origin, cookie, { operation, responseHeaders });
  return account === null
    ? null
    : {
        customerAccountId: account.id,
        shopper: { cookie: portalCookie(cookie), origin },
      };
};
