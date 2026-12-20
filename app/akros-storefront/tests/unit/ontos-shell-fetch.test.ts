import { NodeHttpServerRequest } from "@effect/platform-node";
import { Effect, Layer, ManagedRuntime } from "effect";
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import { setImmediate } from "node:timers/promises";
import { describe, expect, it } from "@rstest/core";
import { shellFetch } from "@/ontos/shell-fetch";
import { browserAt, serveHttp } from "../support/http";
import { loopbackHttpLayer } from "../support/loopback-http";

describe("Shell transport", () => {
  it("sends the Shell request through fetch with its init unchanged", async () => {
    const network = await serveHttp(() =>
      Response.json({ ok: true }, { headers: { "x-shell-response": "read" } }),
    );
    browserAt(network.origin);
    try {
      const init = { body: "{}", headers: { "x-api-key": "scoped" }, method: "POST" };
      const response = await shellFetch(`${network.origin}/read`, init);
      expect(response.status).toBe(200);
      expect(response.headers.get("x-shell-response")).toBe("read");
      expect(await response.json()).toEqual({ ok: true });
      await network.idle();
      expect(network.requests).toHaveLength(1);
      const [request] = network.requests;
      expect(request.url).toBe(`${network.origin}/read`);
      expect(request.method).toBe("POST");
      expect(request.headers.get("x-api-key")).toBe("scoped");
      expect(await request.json()).toEqual({});
      expect(init).toEqual({ body: "{}", headers: { "x-api-key": "scoped" }, method: "POST" });
    } finally {
      await network.close();
    }
  });

  it("surfaces a failed Shell request instead of retrying it", async () => {
    const requests: string[] = [];
    const arrived = Promise.withResolvers<null>();
    const handler = Effect.gen(function* failRequest() {
      const request = yield* HttpServerRequest.HttpServerRequest;
      requests.push(`${request.method} ${request.url}`);
      NodeHttpServerRequest.toServerResponse(request).destroy();
      arrived.resolve(null);
      return HttpServerResponse.empty();
    });
    const runtime = ManagedRuntime.make(
      Layer.provideMerge(HttpServer.serve(handler), loopbackHttpLayer),
    );
    try {
      const origin = await runtime.runPromise(HttpServer.addressFormattedWith(Effect.succeed));
      browserAt(origin);
      await expect(shellFetch(`${origin}/read`, {})).rejects.toMatchObject({
        name: "NetworkError",
      });
      await arrived.promise;
      await setImmediate();
      await setImmediate();
      expect(requests).toEqual(["GET /read"]);
    } finally {
      await runtime.dispose();
    }
  });
});
