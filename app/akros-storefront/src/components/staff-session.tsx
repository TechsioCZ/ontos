import "server-only";
import { cookies } from "next/headers";
import { readAccountState, requestPortal, staffSessionCookieName } from "@/ontos/account";
import type { AccountState } from "@/ontos/account";
import { StaffSessionBanner } from "./staff-session-banner";

/**
 * The warning that a staff member acts as the customer, above every page. Only a browser that opened such a session
 * asks who acts; when the owner cannot answer, the warning still shows, without the names.
 */
export const StaffSession = async () => {
  const store = await cookies();
  if (!store.has(staffSessionCookieName)) {
    return null;
  }
  const { cookie, origin } = await requestPortal();
  let current: AccountState | null = null;
  try {
    current = await readAccountState(origin, cookie);
  } catch {
    // Unknown is not nobody: the warning below still shows.
  }
  if (current?.state === "anonymous") {
    return null;
  }
  if (current?.state !== "authenticated") {
    return <StaffSessionBanner />;
  }
  return current.impersonation === undefined ? null : (
    <StaffSessionBanner acting={{ ...current.impersonation, customerName: current.account.name }} />
  );
};
