import { storefrontRuntime } from "@/ontos/runtime";
import { createOperation } from "@ontos/storefront-runtime";
import "server-only";
import { getBrand } from "@/brand";
import { portalRequest } from "@/ontos/account";
import { customerConsentInput, isCustomerNewsletterConsent } from "@/ontos/consent-model";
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
const ownerResponse = async (
  response: Response,
  t: Dictionary,
  responseHeaders: Headers,
  choice?: NonNullable<ReturnType<typeof customerConsentInput>>,
) => {
  if (!response.ok) {
    const status = [400, 401, 403, 409].includes(response.status) ? response.status : 503;
    const { changed, signIn, unconfirmed } = t.server.consent;
    let message = unconfirmed;
    if (status === 401) {
      message = signIn;
    } else if (status === 409) {
      message = changed;
    }
    return Response.json({ message }, { headers: responseHeaders, status });
  }
  const owner: unknown = await response.json();
  if (!isCustomerNewsletterConsent(owner)) {
    throw new Error("Consent owner returned an invalid projection");
  }
  if (
    choice &&
    (owner.decision !== choice.decision ||
      owner.revision !== choice.expectedRevision + 1 ||
      owner.notice.noticeVersionId !== choice.noticeVersionId)
  ) {
    return Response.json(
      { message: t.server.consent.unconfirmed },
      { headers: responseHeaders, status: 503 },
    );
  }
  // OntOS's demo notice is AKROS-worded; a brand with its own consent text shows that text instead.
  const { consentWording } = getBrand();
  const consent =
    consentWording === undefined
      ? owner
      : { ...owner, notice: { ...owner.notice, wording: consentWording } };
  return Response.json({ consent }, { headers: responseHeaders });
};
export const GET = async (request: Request) => {
  const t = requestDictionary(request);
  const responseHeaders = new Headers(noStore);
  const lifetime = storefrontRuntime.runSync(createOperation({ signal: request.signal }));
  try {
    return await ownerResponse(
      await portalRequest(
        "consent",
        requestOrigin(request),
        request.headers.get("cookie"),
        undefined,
        undefined,
        { operation: lifetime, responseHeaders },
      ),
      t,
      responseHeaders,
    );
  } catch (error) {
    return problem(error, t.server.consent.loadFailed, responseHeaders);
  } finally {
    lifetime.dispose();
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
    const input = customerConsentInput(await jsonBody(request, t, lifetime));
    if (!input) {
      throw new RequestError(400, t.server.consent.invalid);
    }
    return await ownerResponse(
      await portalRequest(
        "consentChange",
        origin,
        request.headers.get("cookie"),
        input,
        undefined,
        { operation: lifetime, responseHeaders },
      ),
      t,
      responseHeaders,
      input,
    );
  } catch (error) {
    return problem(error, t.server.consent.saveFailed, responseHeaders);
  } finally {
    lifetime.dispose();
  }
};
