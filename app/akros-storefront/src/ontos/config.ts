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

export const getConfig = () => {
  const legalEntityId = configured(
    "ONTOS_STOREFRONT_LEGAL_ENTITY_ID",
    DEFAULT_LEGAL_ENTITY_ID,
    UUID,
  );
  const environment = process.env.ULTRAMODERN_DEPLOYMENT_ENVIRONMENT;
  return {
    /** The Storefront client this instance is registered as (client_credentials at the Shell). */
    clientId: process.env.ONTOS_STOREFRONT_CLIENT_ID,
    clientSecret: process.env.ONTOS_STOREFRONT_CLIENT_SECRET,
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
     * The demo card gateway (`ONTOS_DEMO_CARD_GATEWAY=true`, the DEV demo only): its pages, its routes and the pay
     * button exist only then. The merchandise owner reads the same switch and offers card payment only then.
     */
    demoCardGateway: process.env.ONTOS_DEMO_CARD_GATEWAY === "true",
    shellUrl: (process.env.ONTOS_SHELL_URL ?? "http://localhost:3020").replace(/(?<!\/)\/+$/u, ""),
    /** Storefront Application id of this instance (`ONTOS_STOREFRONT_APP_ID`): its market associations. */
    appId: configured("ONTOS_STOREFRONT_APP_ID", DEFAULT_APP_ID, APP_ID),
    /** Selling Legal Entity (`ONTOS_STOREFRONT_LEGAL_ENTITY_ID`): every read/action carries it. */
    legalEntityId,
  };
};
