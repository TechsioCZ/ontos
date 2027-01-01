import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";
import { headers } from "next/headers";

export type Channel = "B2C" | "B2B";
const scope = new AsyncLocalStorage<Channel>();
/** A Host header's name alone: lower case, without its port or trailing dot. */
export const hostname = (host: string) =>
  host.trim().toLowerCase().replace(/:\d+$/u, "").replace(/\.$/u, "");

/** Only the Host routed to this service selects a channel, never a forwarded or custom header. */
export const channelFor = (host: string): Channel => {
  const name = hostname(host);
  return name !== "" &&
    process.env.AKROS_B2B_HOSTS?.split(",").some((entry) => hostname(entry) === name) === true
    ? "B2B"
    : "B2C";
};

/** Proxy and detached cache renewals carry the original channel, not a request or its cookies. */
export const inChannel = <A>(channel: Channel, work: () => A): A => scope.run(channel, work);
/** Whether this work runs for a channel alone, apart from the request that may have started it. */
export const isDetached = (): boolean => scope.getStore() !== undefined;
export const requestChannel = async (): Promise<Channel> => {
  const channel = scope.getStore();
  if (channel !== undefined) {
    return channel;
  }
  if (process.env.AKROS_B2B_HOSTS === undefined) {
    return "B2C";
  }
  const incoming = await headers();
  return channelFor(incoming.get("host") ?? "");
};
