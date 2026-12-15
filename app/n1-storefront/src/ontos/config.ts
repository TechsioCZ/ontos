import { Effect, Schema } from "effect";

export class StorefrontConfigurationUnavailable extends Schema.TaggedError<StorefrontConfigurationUnavailable>()(
  "StorefrontConfigurationUnavailable",
  { field: Schema.String },
) {}

export interface StorefrontConfiguration {
  readonly appId: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly legalEntityId: string;
  readonly shellUrl: string;
  readonly storefrontApiUrl?: string;
  readonly tenantId: string;
}

const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/iu;
const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);
/**
 * Plain-http Shell services outside loopback: only the Zerops project-internal `app` service on its pinned port, the
 * address the AKROS and shop storefronts already use. A parsed URL matches only when its protocol is plain http and
 * its hostname and port equal one entry exactly, so a look-alike host, another port or a missing (default) port never
 * matches. URL parsing lower-cases the host, so `http://APP:3000` is the same service.
 */
const INTERNAL_HTTP_SERVICES = [{ hostname: "app", port: "3000" }] as const;
const PLAIN_HTTP_PROTOCOL = "http:";
const [INTERNAL_SHELL_SERVICE] = INTERNAL_HTTP_SERVICES;
/** The internal origin N1 reaches the Shell on, built from the allowed parts rather than written as a URL literal. */
export const internalShellOrigin = `${PLAIN_HTTP_PROTOCOL}//${INTERNAL_SHELL_SERVICE.hostname}:${INTERNAL_SHELL_SERVICE.port}`;
const isInternalHttpService = (url: URL): boolean =>
  url.protocol === PLAIN_HTTP_PROTOCOL &&
  INTERNAL_HTTP_SERVICES.some(
    (service) => url.hostname === service.hostname && url.port === service.port,
  );

/** A required, non-empty setting. */
const required = (env: Readonly<Record<string, string | undefined>>, field: string) => {
  const value = env[field]?.trim();
  return value === undefined || value.length === 0
    ? Effect.fail(new StorefrontConfigurationUnavailable({ field }))
    : Effect.succeed(value);
};

const configuredOrigin = (value: string, field: string) =>
  Effect.gen(function* readConfiguredOrigin() {
    const url = yield* Effect.try({
      catch: () => new StorefrontConfigurationUnavailable({ field }),
      try: () => new URL(value),
    });
    const plainHttpAllowed = LOOPBACK_HOSTNAMES.has(url.hostname) || isInternalHttpService(url);
    if (
      (url.protocol !== "https:" && !(url.protocol === "http:" && plainHttpAllowed)) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== "/"
    ) {
      return yield* new StorefrontConfigurationUnavailable({ field });
    }
    return url.origin;
  });

/** N1 has no implicit AKROS identity, credential, seller or market. */
export const readConfiguration = (env: Readonly<Record<string, string | undefined>>) =>
  Effect.gen(function* readConfigurationProgram() {
    const clientId = yield* required(env, "ONTOS_STOREFRONT_CLIENT_ID");
    const clientSecret = yield* required(env, "ONTOS_STOREFRONT_CLIENT_SECRET");
    const legalEntityId = env.ONTOS_STOREFRONT_LEGAL_ENTITY_ID?.trim();
    const tenantId = env.ONTOS_STOREFRONT_TENANT_ID?.trim();
    if (clientId === undefined || clientId.length === 0) {
      return yield* new StorefrontConfigurationUnavailable({ field: "ONTOS_STOREFRONT_CLIENT_ID" });
    }
    if (clientSecret === undefined || clientSecret.length === 0) {
      return yield* new StorefrontConfigurationUnavailable({
        field: "ONTOS_STOREFRONT_CLIENT_SECRET",
      });
    }
    if (legalEntityId === undefined || !uuid.test(legalEntityId)) {
      return yield* new StorefrontConfigurationUnavailable({
        field: "ONTOS_STOREFRONT_LEGAL_ENTITY_ID",
      });
    }
    if (tenantId === undefined || !uuid.test(tenantId)) {
      return yield* new StorefrontConfigurationUnavailable({ field: "ONTOS_STOREFRONT_TENANT_ID" });
    }
    const shellUrl = yield* configuredOrigin(
      env.ONTOS_SHELL_URL ?? "http://localhost:3020",
      "ONTOS_SHELL_URL",
    );
    const config: StorefrontConfiguration = {
      appId: "n1-storefront",
      /** The registered Storefront Client this storefront takes its access token for (ADR-0039). */
      clientId,
      clientSecret,
      legalEntityId,
      shellUrl,
      tenantId,
    };
    if (env.ONTOS_STOREFRONT_API_URL === undefined) {
      return config;
    }
    const storefrontApiUrl = yield* configuredOrigin(
      env.ONTOS_STOREFRONT_API_URL,
      "ONTOS_STOREFRONT_API_URL",
    );
    return { ...config, storefrontApiUrl };
  });
