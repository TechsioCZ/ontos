import { afterEach, describe, expect, it, rstest } from "@rstest/core";
import { NextRequest } from "next/server";
import { PHASE_DEVELOPMENT_SERVER } from "next/constants";
import storefrontConfig from "../../next.config";
import { guard, RequestError, requestOrigin } from "@/ontos/http";

const nextConfig = storefrontConfig(PHASE_DEVELOPMENT_SERVER);
const origin = "http://127.0.0.1:4925";
const request = (submittedOrigin: string) =>
  new NextRequest(`${origin}/api/ontos/account`, {
    body: "{}",
    headers: { "content-type": "application/json", origin: submittedOrigin },
    method: "POST",
  });

// The standalone server builds request.url from its listening address, not the public hostname.
const proxied = (submittedOrigin: string) =>
  new NextRequest("https://0.0.0.0:3070/api/ontos/account", {
    body: "{}",
    headers: {
      "content-type": "application/json",
      host: "ontos-stage-akros.web-revolution.cz",
      origin: submittedOrigin,
      "x-forwarded-proto": "https",
    },
    method: "POST",
  });

afterEach(() => {
  rstest.unstubAllEnvs();
});

describe("Next request origin preservation", () => {
  it("preserves the loopback IP used by the browser without relaxing the origin guard", () => {
    expect(nextConfig.skipProxyUrlNormalize).toBe(true);
    // Next's build defines this flag from skipProxyUrlNormalize for route handlers.
    rstest.stubEnv("__NEXT_NO_MIDDLEWARE_URL_NORMALIZE", String(nextConfig.skipProxyUrlNormalize));
    const submitted = request(origin);
    expect(new URL(submitted.url).origin).toBe(origin);
    expect(() => guard(submitted)).not.toThrow();
  });

  it.each(["http://localhost:4925", "http://127.0.0.1:4926", "https://foreign.example.test"])(
    "continues to reject the different origin %s",
    (submittedOrigin) => {
      rstest.stubEnv(
        "__NEXT_NO_MIDDLEWARE_URL_NORMALIZE",
        String(nextConfig.skipProxyUrlNormalize),
      );
      expect(() => guard(request(submittedOrigin))).toThrow(RequestError);
    },
  );
});

describe("origin behind the Zerops router", () => {
  const publicOrigin = "https://ontos-stage-akros.web-revolution.cz";
  it("takes the origin from the forwarded protocol and the Host header", () => {
    expect(requestOrigin(proxied(publicOrigin))).toBe(publicOrigin);
    expect(() => guard(proxied(publicOrigin))).not.toThrow();
  });

  it("still rejects a foreign origin", () => {
    expect(() => guard(proxied("https://foreign.example.test"))).toThrow(RequestError);
  });
});
