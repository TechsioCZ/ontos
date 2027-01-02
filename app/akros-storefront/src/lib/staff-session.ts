/**
 * Which staff session this browser holds. The shop's session cookie is shared by all its tabs, so every staff session
 * marks the browser with a new id: a page shown for another session, or for none, recognises it and sends nothing more.
 * The id admits nobody anywhere; the portal session stays in its own HttpOnly cookie.
 */
export const staffSessionCookieName = "akros-staff-session";
/** The staff session the sending page was rendered for. */
export const STAFF_SESSION_HEADER = "x-akros-staff-session";

/** The staff session's id in a cookie header (or `document.cookie`); empty when there is none. */
export const staffSessionId = (cookie: string | null): string =>
  (cookie ?? "")
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${staffSessionCookieName}=`))
    ?.slice(staffSessionCookieName.length + 1) ?? "";

/** Browser only: names the staff session this page shows, so the server refuses it once the browser holds another. */
export const staffSessionHeaders = (): Record<string, string> => {
  const shown =
    globalThis.document?.querySelector<HTMLElement>("[data-staff-session]")?.dataset.staffSession;
  return shown === undefined || shown === "" ? {} : { [STAFF_SESSION_HEADER]: shown };
};

/** The page must already name the staff session (including none) before a read starts early. */
export const sameStaffSession = () =>
  document.querySelector<HTMLElement>("[data-staff-session]")?.dataset.staffSession ===
  staffSessionId(document.cookie);
