import "next/dist/client/app-bootstrap";
import { spawn } from "node:child_process";
import { fileURLToPath, URL as NodeURL } from "node:url";
import { createContext, useContext, useState } from "react";
import type { ReactNode } from "react";
import AppRouter from "next/dist/client/components/app-router";
import { createMutableActionQueue } from "next/dist/client/components/app-router-instance";
import { createInitialRouterState } from "next/dist/client/components/router-reducer/create-initial-router-state";

const Content = createContext<ReactNode>(null);
const CurrentContent = () => useContext(Content);
const RoutingError = () => <p role="alert">Router error</p>;
let queue: ReturnType<typeof createMutableActionQueue> | undefined;

const initializeActionQueue = () => {
  const data = { p: false, r: <CurrentContent />, v: null };
  const navigatedAt = Date.now();
  const { location } = window;
  const state = createInitialRouterState({
    initialRSCPayload: {
      c: [window.location.pathname + window.location.search],
      G: [RoutingError, undefined],
      i: false,
      m: new Set<string>(),
      q: window.location.search,
      S: false,
      t: {
        h: { p: false, r: null, v: null },
        t: {
          c: new Map([["children", { d: { p: false, r: null, v: null }, s: "__PAGE__" }]]),
          d: data,
          s: "",
        },
      },
    },
    location,
    navigatedAt,
  });
  if (!queue) {
    queue = createMutableActionQueue(state);
  } else if (queue.pending === null) {
    queue.state = state;
  }
  return queue;
};

/** The real Next AppRouter, hydrated from a complete initial transport payload. */
export const NextRouter = ({ children }: { children: ReactNode }) => {
  const [actionQueue, setActionQueue] = useState<ReturnType<typeof initializeActionQueue> | null>(
    null,
  );
  if (actionQueue === null) {
    setActionQueue(initializeActionQueue());
    return null;
  }
  return (
    <Content.Provider value={children}>
      <AppRouter actionQueue={actionQueue} globalErrorState={[RoutingError, undefined]} />
    </Content.Provider>
  );
};

/** Native React Flight encoding, sent as an actual HTTP response to Next's native router. */
export const flightResponse = async (text: string, search = ""): Promise<Response> => {
  const { promise, reject, resolve } = Promise.withResolvers<string>();
  const child = spawn(
    process.execPath,
    ["--conditions=react-server", fileURLToPath(new NodeURL("./flight.mjs", import.meta.url))],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  let output = "";
  let errors = "";
  child.stdout.setEncoding("utf-8");
  child.stderr.setEncoding("utf-8");
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk) => {
    errors += chunk;
  });
  child.on("error", reject);
  child.on("close", (code) => (code === 0 ? resolve(output) : reject(new Error(errors))));
  child.stdin.end(JSON.stringify({ search, text }));
  const body = await promise;
  return new Response(body, { headers: { "content-type": "text/x-component" } });
};
