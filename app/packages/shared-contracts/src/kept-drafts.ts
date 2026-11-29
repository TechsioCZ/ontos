/**
 * Unsaved drafts kept across one page reload of this tab: "Načíst novou verzi a obnovit úpravy". A deploy replaced the
 * release the open document was built from and the operation gateway could not move the tab to the new one
 * (operation-gateway.ts), so only a reload loads it. Every edit form on screen names its draft with a key; the reload
 * writes the drafts the forms report as unsaved to this tab's session storage, and the new document hands each form
 * its own draft back once. Pending owner writes use explicit checkpoints instead: those survive ordinary reloads
 * without expiring, until the form confirms completion.
 *
 * The registry and the drafts read back live on the document, so the separately bundled remotes of one tab share them.
 */

import { DateTime, Duration, Option, Schema } from 'effect';

/**
 * Set on `globalThis` right before the reload that keeps the drafts. The unsaved-changes guard of `@app/admin-ui`
 * reads the same symbol and then does not make the browser ask "leave page?": a listener added here at click time
 * runs after the guards' listeners, so it cannot stop their question.
 */
const leavingKey = Symbol.for('ontos.kept-drafts.leaving');
const storagePrefix = 'ontos:kept-drafts:';
const decodeCheckpoints = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject));
const encodeCheckpoints = Schema.encodeOption(Schema.fromJsonString(Schema.ObjectKeyword));
/** A kept entry older than this belongs to an earlier visit of the page, not to the reload that wrote it. */
const keptForMillis = Duration.toMillis(Duration.minutes(10));
const now = () => DateTime.toEpochMillis(DateTime.nowUnsafe());
const decodeEntry = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ at: Schema.Number, drafts: Schema.JsonObject })),
);
// Form snapshots can contain optional fields; the JSON writer omits them before the new document decodes its entry.
const encodeEntry = Schema.encodeOption(
  Schema.fromJsonString(Schema.Struct({ at: Schema.Number, drafts: Schema.ObjectKeyword })),
);

type Snapshot = () => object | undefined;
/** Capture before starting an async save; navigation must not move that save's checkpoint. */
export interface KeptDraftRef {
  readonly key: string;
  readonly owner: symbol;
  readonly pathname: string;
}
interface DraftSession {
  readonly checkpoints: Map<string, Schema.Json> | undefined;
  readonly drafts: Map<string, Schema.Json>;
  readonly forms: Map<string, Snapshot>;
  readonly owners: Map<string, symbol>;
}

const sessionStore = (): Storage | undefined => {
  try {
    return 'sessionStorage' in globalThis ? globalThis.sessionStorage : undefined;
  } catch {
    return undefined;
  }
};

/** One entry per page: a reload comes back to the same path. */
const currentPath = () => ('location' in globalThis ? globalThis.location.pathname : '');
const storageKey = (path: string) => `${storagePrefix}${path}`;
const checkpointKey = (path: string) => `${storagePrefix}pending:${path}`;

/** Pending owner writes are not one-shot drafts: keep them until their form confirms completion. */
const restoreCheckpoints = (path: string): Map<string, Schema.Json> | undefined => {
  const storage = 'location' in globalThis ? sessionStore() : undefined;
  if (storage === undefined) {
    return undefined;
  }
  try {
    const stored = storage.getItem(checkpointKey(path));
    if (stored === null) {
      return new Map();
    }
    const decoded = decodeCheckpoints(stored);
    return Option.isSome(decoded) ? new Map(Object.entries(decoded.value)) : undefined;
  } catch {
    return undefined;
  }
};

/** The drafts the reload into this document kept, read from session storage once per document and removed there. */
const restorePage = (path: string) => {
  const drafts = new Map<string, Schema.Json>();
  const storage = 'location' in globalThis ? sessionStore() : undefined;
  if (storage !== undefined) {
    try {
      const stored = storage.getItem(storageKey(path));
      storage.removeItem(storageKey(path));
      const entry = decodeEntry(stored);
      if (Option.isSome(entry) && now() - entry.value.at < keptForMillis) {
        for (const [key, draft] of Object.entries(entry.value.drafts)) {
          drafts.set(key, draft);
        }
      }
    } catch {
      // Unreadable storage keeps nothing: the forms open with the server version.
    }
  }
  return drafts;
};
// The document owns the session, including across separately bundled remotes. Never keep forms across SSR requests.
const session = (path = currentPath()): DraftSession => {
  const document: (Document & { readonly ontosKeptDrafts?: Map<string, DraftSession> }) | undefined =
    globalThis.document;
  const pages = document?.ontosKeptDrafts;
  const existing = pages?.get(path);
  if (existing !== undefined) {
    return existing;
  }
  const checkpoints = restoreCheckpoints(path);
  const drafts = restorePage(path);
  if (checkpoints !== undefined) {
    for (const [key, draft] of checkpoints) {
      drafts.set(key, draft);
    }
  }
  const value = { checkpoints, drafts, forms: new Map<string, Snapshot>(), owners: new Map<string, symbol>() };
  if (document !== undefined) {
    if (pages === undefined) {
      Object.defineProperty(document, 'ontosKeptDrafts', { value: new Map([[path, value]]) });
    } else {
      pages.set(path, value);
    }
  }
  return value;
};

const availableDraft = (key: string): Schema.Json | undefined => {
  const { checkpoints, drafts, forms } = session();
  if (drafts.has(key)) {
    return drafts.get(key);
  }
  return forms.has(key) ? undefined : checkpoints?.get(key);
};

/**
 * Keeps `snapshot` as the draft named `key` for a reload that keeps drafts, for as long as the form is on screen.
 * `snapshot` answers the form's unsaved draft, or `undefined` when nothing typed would be lost. Returns how to stop.
 * The form on screen owns its draft from now on: a draft the last reload kept under `key` is not handed out again.
 */
export const keepDraftOnReload = (key: string, snapshot: Snapshot): (() => void) => {
  const { drafts, forms } = session();
  drafts.delete(key);
  forms.set(key, snapshot);
  return () => {
    if (forms.get(key) === snapshot) {
      forms.delete(key);
    }
  };
};

/** A new submission supersedes older callbacks, including a replay in a remounted form on the same page. */
export const claimKeptDraft = ({ key, pathname }: Pick<KeptDraftRef, 'key' | 'pathname'>): KeptDraftRef => {
  const owner = Symbol(key);
  session(pathname).owners.set(key, owner);
  return { key, owner, pathname };
};

/**
 * Checkpoint an exact pending intent before starting its owner write. Unlike ordinary unsaved drafts, it survives
 * repeated normal reloads without expiring or being consumed by restoration. The explicit form serializer runs now,
 * not in a later React effect. The reference must retain the save's originating pathname, including in async callbacks.
 * Omit the serializer only after completion. False means the caller must not start another write.
 */
export const persistKeptDraft = ({ key, owner, pathname }: KeptDraftRef, snapshot?: Snapshot): boolean => {
  if (!('location' in globalThis)) {
    return false;
  }
  const storage = sessionStore();
  const { checkpoints, drafts, owners } = session(pathname);
  if (storage === undefined || checkpoints === undefined || owners.get(key) !== owner) {
    return false;
  }
  try {
    const draft = snapshot?.();
    const next = new Map<string, Schema.Json | object>(checkpoints);
    if (draft === undefined) {
      next.delete(key);
    } else {
      next.set(key, draft);
    }
    const encoded = encodeCheckpoints(Object.fromEntries(next));
    if (Option.isNone(encoded)) {
      return false;
    }
    const decoded = decodeCheckpoints(encoded.value);
    if (Option.isNone(decoded)) {
      return false;
    }
    if (owners.get(key) !== owner) {
      return false;
    }
    storage.setItem(checkpointKey(pathname), encoded.value);
    checkpoints.clear();
    for (const [name, checkpoint] of Object.entries(decoded.value)) {
      checkpoints.set(name, checkpoint);
    }
    if (draft === undefined) {
      drafts.delete(key);
      owners.delete(key);
    }
    return true;
  } catch {
    return false;
  }
};

/** Whether the reload into this document kept a draft named `key` that no form has taken yet. */
export const hasKeptDraft = (key: string): boolean => availableDraft(key) !== undefined;

/**
 * The draft named `key` that the reload into this document kept, until a form on screen registers its own draft
 * under `key` (`keepDraftOnReload`): a render React throws away hands it out again, a form opened later does not.
 * It is what the form registered under `key` reported before the reload (JSON data); a form merges it over the
 * version it reads now, as a new release may have added fields.
 */
export const keptDraft = <A>(key: string): A | undefined =>
  // SAFETY: The form owns its storage key and reads the snapshot it registered under that key before reload.
  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- The entry was written under this key by the same form before the reload.
  availableDraft(key) as A | undefined;

/**
 * "Načíst novou verzi a obnovit úpravy": writes every unsaved draft the forms on screen report to this tab's session
 * storage and reloads the page, which loads the release the Shell serves now. Drafts that cannot be written leave the
 * browser's own question about unsaved changes in place.
 */
export const reloadKeepingDrafts = (): void => {
  const drafts = Object.fromEntries(
    [...session().forms].flatMap(([key, snapshot]) => {
      const draft = snapshot();
      return draft === undefined ? [] : [[key, draft] as const];
    }),
  );
  const storage = sessionStore();
  try {
    const encoded = encodeEntry({ at: now(), drafts });
    if (storage !== undefined && Option.isSome(encoded)) {
      storage.setItem(storageKey(currentPath()), encoded.value);
      // The reload the user chose keeps the drafts, so the forms' "leave page?" question is not asked.
      Reflect.set(globalThis, leavingKey, true);
    }
  } catch {
    // Full or blocked storage: the browser asks before the reload drops what is typed.
  }
  globalThis.location.reload();
};
