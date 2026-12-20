import { NodeHttpServerRequest } from "@effect/platform-node";
import { Effect, Layer, ManagedRuntime } from "effect";
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import { describe, expect, it } from "@rstest/core";
import { loopbackHttpLayer } from "../support/loopback-http";
import { browserAt, serveHttp } from "../support/http";
import { settleBrowser } from "../support/browser";
import {
  getSuggestedAddress,
  isSmartAddressCountry,
  parseAddressSuggestions,
  suggestAddresses,
} from "@/lib/smart-address";

const suggestion = {
  address: {
    city: "Praha",
    countryCode: "CZ",
    houseNumber: "846",
    orientationNumber: "1",
    postalCode: "110 00",
    street: "Václavské náměstí",
  },
  displayLabel: "Václavské náměstí 1, Praha",
  id: "a",
};
describe("Smart Suggest public v1 integration", () => {
  it("maps separated Czech house numbers and preserves absent fields", () => {
    expect(getSuggestedAddress(suggestion)).toEqual({
      city: "Praha",
      country: "CZ",
      postalCode: "110 00",
      street: "Václavské náměstí 846/1",
    });
    expect(getSuggestedAddress({ ...suggestion, address: { city: "Brno" } })).toEqual({
      city: "Brno",
    });
    expect(
      getSuggestedAddress({ ...suggestion, address: { ...suggestion.address, line1: "Ulice 25" } })
        .street,
    ).toBe("Ulice 25");
  });
  it("rejects malformed responses, unsafe field types, duplicate IDs and other countries", () => {
    expect(() => parseAddressSuggestions({ html: "offline" })).toThrow(Error);
    expect(
      parseAddressSuggestions({
        suggestions: [
          suggestion,
          suggestion,
          { ...suggestion, address: { countryCode: "DE" }, id: "de" },
          { ...suggestion, address: { city: {} }, id: "bad" },
        ],
      }),
    ).toEqual([suggestion]);
  });
  it("offers suggestions only for address countries the provider covers", () => {
    expect(isSmartAddressCountry("CZ")).toBe(true);
    expect(isSmartAddressCountry("SK")).toBe(false);
    expect(isSmartAddressCountry("constructor")).toBe(false);
    expect(parseAddressSuggestions({ suggestions: [suggestion] }, "SK")).toEqual([]);
  });
  it("uses a relative endpoint with same-origin credentials for protected previews", async () => {
    const received =
      Promise.withResolvers<ReturnType<typeof NodeHttpServerRequest.toIncomingMessage>>();
    const redirectedArrival = Promise.withResolvers<string | undefined>();
    const abortArrival = Promise.withResolvers<null>();
    const releaseAbort = Promise.withResolvers<null>();
    const redirectedHandler = Effect.gen(function* redirectedRequest() {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const incoming = NodeHttpServerRequest.toIncomingMessage(request);
      redirectedArrival.resolve(incoming.headers.cookie);
      return HttpServerResponse.jsonUnsafe(
        { suggestions: [suggestion] },
        {
          headers: {
            "Access-Control-Allow-Credentials": "true",
            "Access-Control-Allow-Origin": incoming.headers.origin ?? "",
          },
        },
      );
    });
    const redirected = ManagedRuntime.make(
      Layer.provideMerge(HttpServer.serve(redirectedHandler), loopbackHttpLayer),
    );
    const redirectedOrigin = await redirected.runPromise(
      HttpServer.addressFormattedWith(Effect.succeed),
    );
    const handler = Effect.gen(function* addressRequest() {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const incoming = NodeHttpServerRequest.toIncomingMessage(request);
      const url = new URL(request.url, "http://localhost");
      if (url.pathname === "/session") {
        return HttpServerResponse.empty({
          headers: {
            "Set-Cookie": `smart-address-preview=authorized; HttpOnly; Path=/api/address-suggestions${
              request.method === "DELETE" ? "; Max-Age=0" : ""
            }`,
          },
        });
      }
      if (url.pathname !== "/api/address-suggestions") {
        return HttpServerResponse.text("Unknown endpoint", { status: 404 });
      }
      if (url.searchParams.get("q") === "redirect") {
        return HttpServerResponse.redirect(`${redirectedOrigin}/api/address-suggestions`);
      }
      if (url.searchParams.get("q") === "abort") {
        abortArrival.resolve(null);
        yield* Effect.promise(() => releaseAbort.promise);
        return HttpServerResponse.empty();
      }
      received.resolve(incoming);
      return HttpServerResponse.jsonUnsafe({ suggestions: [suggestion] });
    });
    const network = ManagedRuntime.make(
      Layer.provideMerge(HttpServer.serve(handler), loopbackHttpLayer),
    );
    const origin = await network.runPromise(HttpServer.addressFormattedWith(Effect.succeed));
    const previousUrl = window.location.href;
    browserAt(origin);
    try {
      await fetch("/session");
      const controller = new AbortController();
      expect(controller.signal).toBeInstanceOf(AbortSignal);
      expect(await suggestAddresses(" Praha 1 ", controller.signal)).toEqual([suggestion]);
      const request = await received.promise;
      const parsedUrl = new URL(request.url ?? "", origin);
      expect(request.headers.host).toBe(new URL(origin).host);
      expect(parsedUrl.pathname).toBe("/api/address-suggestions");
      expect(Object.fromEntries(parsedUrl.searchParams)).toEqual({
        countryCode: "CZ",
        countryCodes: "CZ",
        kind: "address",
        language: "cs",
        limit: "20",
        q: "Praha 1",
      });
      expect(request.headers.cookie).toContain("smart-address-preview=authorized");

      expect(await suggestAddresses("redirect", controller.signal)).toEqual([suggestion]);
      expect(await redirectedArrival.promise).toBeUndefined();

      const pending = suggestAddresses("abort", controller.signal);
      await abortArrival.promise;
      controller.abort();
      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    } finally {
      await fetch("/session", { method: "DELETE" });
      releaseAbort.resolve(null);
      await settleBrowser();
      await Promise.all([network.dispose(), redirected.dispose()]);
      browserAt(previousUrl);
    }
  });
  it("surfaces outage and malformed data instead of inventing address suggestions", async () => {
    const network = await serveHttp(() =>
      network.requests.length === 1
        ? new Response("offline", { status: 503 })
        : new Response("not JSON"),
    );
    const previousUrl = window.location.href;
    browserAt(network.origin);
    try {
      await expect(suggestAddresses("Praha", new AbortController().signal)).rejects.toBeInstanceOf(
        Error,
      );
      await expect(suggestAddresses("Praha", new AbortController().signal)).rejects.toBeInstanceOf(
        SyntaxError,
      );
      await network.idle();
      expect(network.requests).toHaveLength(2);
    } finally {
      await network.idle();
      await network.close();
      browserAt(previousUrl);
    }
  });
});
