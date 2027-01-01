import "server-only";

// Storefront identity in OntOS, read from the server environment at request time so one build serves every
// storefront instance (see FOR-KAI-UWE "Brand configuration"). Unset keeps the original demo AKROS storefront.
const AKROS_PLAYGROUND_LEGAL_ENTITY_ID = "c0c78a3e-6e2a-57e0-9d0d-86253499fee7";
const DEFAULT_APP_ID = "akros-storefront";
const DEFAULT_LEGAL_ENTITY_ID = "71000000-0000-4000-8000-000000000024";
const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/iu;
const APP_ID = /^[a-z][\da-z-]*$/u;

const configured = (name: string, fallback: string, valid: RegExp): string => {
  const candidate = process.env[name]?.trim();
  const value = candidate === undefined || candidate === "" ? fallback : candidate;
  if (!valid.test(value)) {
    throw new Error(`${name} is not valid: ${JSON.stringify(value)}`);
  }
  return value;
};

export interface ComgateConfig {
  readonly merchant: string;
  readonly secret: string;
  readonly test: boolean;
}

const comgateConfig = (): ComgateConfig | undefined => {
  const merchant = process.env.AKROS_COMGATE_MERCHANT?.trim() ?? "";
  const secret = process.env.AKROS_COMGATE_SECRET?.trim() ?? "";
  const test = process.env.AKROS_COMGATE_TEST?.trim() ?? "";
  if (merchant === "" && secret === "") {
    return undefined;
  }
  if (merchant === "" || secret === "" || (test !== "true" && test !== "false")) {
    throw new Error(
      "AKROS_COMGATE_MERCHANT, AKROS_COMGATE_SECRET and AKROS_COMGATE_TEST (true|false) must all be set",
    );
  }
  return { merchant, secret, test: test === "true" };
};

const originOf = (value: string | undefined): string | undefined => {
  const url = URL.parse(value?.trim() ?? "");
  return url?.protocol === "https:" || url?.protocol === "http:" ? url.origin : undefined;
};

export type OnlinePaymentGateway = "comgate" | "mock";

export const getConfig = (channel: "B2C" | "B2B" = "B2C") => {
  const legalEntityId = configured(
    "ONTOS_STOREFRONT_LEGAL_ENTITY_ID",
    DEFAULT_LEGAL_ENTITY_ID,
    UUID,
  );
  const environment = process.env.ULTRAMODERN_DEPLOYMENT_ENVIRONMENT;
  return {
    /**
     * The Comgate merchant of this storefront (`AKROS_COMGATE_MERCHANT`, `AKROS_COMGATE_SECRET`, `AKROS_COMGATE_TEST`
     * `true`|`false`). Unset, the online card payment is not offered; half set is a configuration error.
     */
    comgate: comgateConfig(),
    /** The Storefront client this instance is registered as (client_credentials at the Shell). */
    clientId:
      channel === "B2B" ? process.env.AKROS_B2B_CLIENT_ID : process.env.ONTOS_STOREFRONT_CLIENT_ID,
    clientSecret:
      channel === "B2B"
        ? process.env.AKROS_B2B_CLIENT_SECRET
        : process.env.ONTOS_STOREFRONT_CLIENT_SECRET,
    cutPilotEnabled:
      legalEntityId === DEFAULT_LEGAL_ENTITY_ID &&
      environment === "development" &&
      process.env.ONTOS_AKROS_CUT_PILOT === "true",
    cutToLengthEnabled:
      process.env.ONTOS_AKROS_CUT_TO_LENGTH === "true" &&
      (legalEntityId === AKROS_PLAYGROUND_LEGAL_ENTITY_ID ||
        (legalEntityId === DEFAULT_LEGAL_ENTITY_ID && environment === "development") ||
        legalEntityId === process.env.ONTOS_AKROS_CUT_TO_LENGTH_LEGAL_ENTITY_ID?.trim()),
    /**
     * The demo card gateway (`ONTOS_DEMO_CARD_GATEWAY=true`, the DEV demo only): its pages and routes exist only then
     * and it is offered only when Comgate is not configured. AKROS may configure Comgate via AKROS_COMGATE_*; then
     * the demo switch does not decide the offer.
     */
    demoCardGateway: process.env.ONTOS_DEMO_CARD_GATEWAY === "true",
    shellUrl: (process.env.ONTOS_SHELL_URL ?? "http://localhost:3020").replace(/(?<!\/)\/+$/u, ""),
    /** Storefront Application id of this instance (`ONTOS_STOREFRONT_APP_ID`): its market associations. */
    appId:
      channel === "B2B"
        ? configured("AKROS_B2B_APP_ID", "akros-b2b", APP_ID)
        : configured("ONTOS_STOREFRONT_APP_ID", DEFAULT_APP_ID, APP_ID),
    /** Selling Legal Entity (`ONTOS_STOREFRONT_LEGAL_ENTITY_ID`): every read/action carries it. */
    legalEntityId,
    /** The public origin of this environment's own shop (`AKROS_RETAIL_ORIGIN`), when the deployment states it. */
    shopOrigin: originOf(process.env.AKROS_RETAIL_ORIGIN),
  };
};

/**
 * The online card gateway this storefront offers: Comgate when its merchant is configured, else the demo mock gateway
 * where ONTOS_DEMO_CARD_GATEWAY=true. Without either the online payment method is not offered at all.
 */
export const onlinePaymentGateway = (config = getConfig()): OnlinePaymentGateway | null => {
  if (config.comgate !== undefined) {
    return "comgate";
  }
  return config.demoCardGateway ? "mock" : null;
};
