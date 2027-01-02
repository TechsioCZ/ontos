import "server-only";
import { workUnitAsyncStorage } from "next/dist/server/app-render/work-unit-async-storage.external";

/** The browser's device mark in the shop, set by the page a staff member enters by; no other shopper gets one. */
export const STAFF_DEVICE_COOKIE = "ontos-device";
const deviceCookie = /(?:^|;)\s*ontos-device=(?<device>[\da-f-]{36})(?:;|$)/u;
/** The portal session of a staff member acting as a customer, as the Commerce Portal realm names its token. */
const staffSession = /(?:^|;)\s*(?:__Secure-)?commerce-portal\.session_token=staff-/u;

/** The device mark a browser already carries. */
export const staffDeviceOf = (cookie: string | null): string | undefined =>
  deviceCookie.exec(cookie ?? "")?.groups?.device;

/** Whether these cookies hold the session of a staff member acting as a customer. */
export const holdsStaffSession = (cookie: string | null): boolean =>
  staffSession.test(cookie ?? "");

/**
 * The address, browser and device of the request being served, for the record the portal realm keeps of a staff member
 * acting as a customer. Sent for such a session and its sign-in alone: nothing of it is taken from any other shopper.
 * Next's own request store is read, as the trace does, so no page becomes dynamic for it.
 */
export const staffClientHeaders = () => {
  const unit = workUnitAsyncStorage.getStore();
  if (unit?.type !== "request") {
    return {};
  }
  const { headers } = unit;
  const address =
    headers.get("x-real-ip") ?? headers.get("x-forwarded-for")?.split(",").at(-1)?.trim();
  const agent = headers.get("user-agent");
  const device = staffDeviceOf(headers.get("cookie"));
  return {
    ...(address !== undefined && address !== "" && { "ontos-shopper-address": address }),
    ...(agent !== null && { "ontos-shopper-agent": agent.slice(0, 512) }),
    ...(device !== undefined && { "ontos-shopper-device": device }),
  };
};
