import { Option, Result, Schema } from 'effect';
import { useSyncExternalStore } from 'react';

/** Browser-local list of the apps one person used last, newest first. Nothing is sent to the server. */
const recentAppsKey = (principalId: string): string => `ontos.shell.recent-apps.v1:${principalId}`;
const recentAppsLimit = 8;
const changeEvent = 'ontos:shell-recent-apps-change';
const recentAppsSchema = Schema.String.pipe(Schema.Array, Schema.fromJsonString);

/** Storage can be unavailable in private or restricted browser contexts; the Shell then remembers no app. */
const readKey = (key: string): string | null => {
  try {
    return globalThis.localStorage.getItem(key);
  } catch {
    return null;
  }
};

const writeKey = (key: string, value: string): void => {
  try {
    globalThis.localStorage.setItem(key, value);
  } catch {
    // Blocked storage: keep the previous state.
  }
  globalThis.dispatchEvent(new Event(changeEvent));
};

// Same-tab writes notify through a window event; other tabs arrive through the native storage event.
const subscribe = (listener: () => void): (() => void) => {
  globalThis.addEventListener(changeEvent, listener);
  globalThis.addEventListener('storage', listener);
  return () => {
    globalThis.removeEventListener(changeEvent, listener);
    globalThis.removeEventListener('storage', listener);
  };
};

/** App keys, newest first; anything that is not a JSON array of strings counts as none. */
export const parseRecentApps = (raw: string | null): readonly string[] =>
  raw === null ? [] : Option.getOrElse(Schema.decodeOption(recentAppsSchema)(raw), (): readonly string[] => []);

const serverRecentApps = (): string | null => null;

/** The apps the person used last; none on the server and for a person the composition could not attest. */
export const useRecentApps = (principalId: string | undefined): readonly string[] => {
  // The snapshot is the raw stored string, so React compares a stable primitive.
  const raw = useSyncExternalStore(
    subscribe,
    () => (principalId === undefined ? null : readKey(recentAppsKey(principalId))),
    serverRecentApps,
  );
  return parseRecentApps(raw);
};

/** Puts the app first in the person's list. */
export const rememberApp = (principalId: string, app: string): void => {
  const key = recentAppsKey(principalId);
  const previous = parseRecentApps(readKey(key));
  if (previous[0] === app) {
    return;
  }
  const next = [app, ...previous.filter((value) => value !== app)].slice(0, recentAppsLimit);
  Schema.encodeResult(recentAppsSchema)(next).pipe(Result.map((encoded) => writeKey(key, encoded)));
};
