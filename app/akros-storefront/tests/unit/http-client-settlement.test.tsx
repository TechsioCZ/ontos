import { cleanup, render } from "@testing-library/react";
import { useEffect, useState } from "react";
import { expect, it } from "@rstest/core";
import { browserAt, serveHttp } from "../support/http";

const readNextPhase = (phase: string) => fetch(`/${phase}`).then((response) => response.json());

const ClientOperation = ({
  advance,
  onComplete,
}: {
  advance: (phase: string) => Promise<{ next: string }>;
  onComplete: () => void;
}) => {
  const [phase, setPhase] = useState("initial");
  useEffect(() => {
    if (phase === "complete") {
      onComplete();
      return;
    }
    void advance(phase).then((body) => setPhase(body.next));
  }, [advance, phase, onComplete]);
  return null;
};

it("settles pre-connection fetches, body consumption and React follow-ups without waiting for UI timers", async () => {
  const first = Promise.withResolvers<Response>();
  const arrived: PromiseWithResolvers<void> = Promise.withResolvers();
  const network = await serveHttp((request) => {
    if (new URL(request.url).pathname === "/initial") {
      arrived.resolve();
      return first.promise;
    }
    return Response.json({ next: "complete" });
  });
  browserAt(network.origin);
  const uiTimer = window.setInterval(() => {}, 60_000);
  try {
    let completed = false;
    render(
      <ClientOperation
        advance={readNextPhase}
        onComplete={() => {
          completed = true;
        }}
      />,
    );
    // Start settlement before any request has reached the server.
    const settled = network.idle();
    await arrived.promise;
    first.resolve(Response.json({ next: "follow-up" }));
    await settled;
    expect(completed).toBe(true);
    expect(network.requests.map((request) => new URL(request.url).pathname)).toEqual([
      "/initial",
      "/follow-up",
    ]);
  } finally {
    window.clearInterval(uiTimer);
    first.resolve(Response.json({ next: "complete" }));
    cleanup();
    await network.idle();
    await network.close();
  }
});
