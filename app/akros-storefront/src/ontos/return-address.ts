/**
 * The page a visitor came from when they went to the login form, kept in its URL as `returnTo` and opened after they
 * signed in. Always an internal href of this shop (`/produkt/x?variant=y#z`, no market prefix). Shared by the proxy,
 * server and browser; the value comes from the address bar, so every reader goes through `returnAddress`.
 */
import { Predicate } from "effect";
import { stripLocale } from "./market-locale";

const RETURN_PARAM = "returnTo";
const SHOP = "https://storefront.invalid";
const UNSAFE = /[\p{Cc}\\]/u;

/** Pages that only lead to a session: nobody returns to them. */
const SIGN_IN_PAGES = [
  "/prihlaseni",
  "/registrace",
  "/dokonceni-registrace",
  "/overeni-emailu",
  "/odhlaseni",
  "/zapomenute-heslo",
  "/obnova-hesla",
] as const;
const isSignInPage = (path: string) =>
  SIGN_IN_PAGES.some((page) => path === page || path.startsWith(`${page}/`));

/** `URL.parse` is missing in Safari 17 and other browsers before mid-2024, and the header calls this on every page. */
const shopUrl = (value: string): URL | undefined => {
  try {
    return new URL(value, SHOP);
  } catch {
    return undefined;
  }
};

const decoded = (path: string): string | undefined => {
  try {
    return decodeURIComponent(path);
  } catch {
    return undefined;
  }
};

/**
 * The address as an internal href when it is a path of this shop, else undefined: another site (`https://…`, `//host`,
 * `/\host`), control characters and the sign-in pages themselves are never returned to. `toStorePath` reads a public
 * path as the internal one (ŠroubShop's has page words of its own).
 */
export const returnAddress = (
  value: string | readonly string[] | null | undefined,
  toStorePath: (pathname: string) => string = stripLocale,
): string | undefined => {
  if (!Predicate.isString(value) || !/^\/(?!\/)/u.test(value) || UNSAFE.test(value)) {
    return undefined;
  }
  const url = shopUrl(value);
  if (url?.origin !== SHOP) {
    return undefined;
  }
  // Checked as resolved and decoded: `/x/..//host` and `/%2Fhost` name a host only then.
  const path = toStorePath(url.pathname);
  const plain = decoded(path);
  if (plain === undefined || plain.startsWith("//") || UNSAFE.test(plain) || isSignInPage(plain)) {
    return undefined;
  }
  // Next's own marker of a soft navigation is not part of the page's address.
  if (url.searchParams.has("_rsc")) {
    url.searchParams.delete("_rsc");
  }
  return `${path}${url.search}${url.hash}`;
};

/** The link to a sign-in page (`/prihlaseni`) that remembers the address. */
export const withReturn = (href: string, address?: string): string =>
  address === undefined ? href : `${href}?${RETURN_PARAM}=${encodeURIComponent(address)}`;

/** What a login link on this page (its internal path, query and fragment) remembers: the page, or what a sign-in page already does. */
export const returnFrom = (path: string, search: string, hash = ""): string | undefined =>
  isSignInPage(path)
    ? returnAddress(new URLSearchParams(search).get(RETURN_PARAM))
    : returnAddress(`${path}${search}${hash}`);
