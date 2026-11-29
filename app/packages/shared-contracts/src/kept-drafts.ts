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

import { DateTime, Duration, MutableRef, Option, Schema } from 'effect';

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

const withoutReloadDraft = (stored: string, key: string) => {
  const entry = decodeEntry(stored);
  if (Option.isNone(entry)) {
    return Option.none<string>();
  }
  const drafts = new Map(Object.entries(entry.value.drafts));
  drafts.delete(key);
  return encodeEntry({ at: entry.value.at, drafts: Object.fromEntries(drafts) });
};

type Snapshot = () => object | undefined;
/** False refuses the reload; undefined means this form has nothing unsaved. */
type ReloadSnapshot = () => ReturnType<Snapshot> | false;
/** The exact page and checkpoint observed by one mounted form. */
export interface KeptDraftCursor {
  readonly key: string;
  readonly pathname: string;
  readonly version: MutableRef.MutableRef<symbol>;
}
/** One submission's immutable ownership; a later claim cannot grant its old callbacks new rights. */
export interface KeptDraftRef {
  readonly cursor: KeptDraftCursor;
  readonly owner: symbol;
}
interface DraftSession {
  readonly checkpoints: Map<string, Schema.Json> | undefined;
  readonly drafts: Map<string, Schema.Json>;
  readonly forms: Map<string, ReloadSnapshot>;
  readonly owners: Map<string, symbol>;
  readonly versions: Map<string, symbol>;
}
type DraftDocument = Document & { readonly ontosKeptDrafts?: Map<string, DraftSession> };
const leavingDocument = () => {
  const scope: typeof globalThis & { readonly [leavingKey]?: boolean } = globalThis;
  return scope[leavingKey] === true;
};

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
  const document: DraftDocument | undefined = globalThis.document;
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
  const value = {
    checkpoints,
    drafts,
    forms: new Map<string, ReloadSnapshot>(),
    owners: new Map<string, symbol>(),
    versions: new Map<string, symbol>(),
  };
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
  if (forms.has(key)) {
    return undefined;
  }
  if (checkpoints?.has(key) === true) {
    return checkpoints.get(key);
  }
  return drafts.get(key);
};

/**
 * Keeps `snapshot` as the draft named `key` for a reload that keeps drafts, for as long as the form is on screen.
 * `snapshot` answers the form's unsaved draft, undefined when nothing would be lost, or false to refuse an unsafe
 * reload without dropping the typed input. Returns how to stop.
 * The form on screen owns its draft from now on: a draft the last reload kept under `key` is not handed out again.
 */
export const keepDraftOnReload = (key: string, snapshot: ReloadSnapshot): (() => void) => {
  const { drafts, forms } = session();
  drafts.delete(key);
  forms.set(key, snapshot);
  return () => {
    if (forms.get(key) === snapshot) {
      forms.delete(key);
    }
  };
};

/** Observe once alongside the form's initial pending draft, before another save can change its recovery identity. */
export const observeKeptDraft = ({
  key,
  pathname,
}: Pick<KeptDraftCursor, 'key' | 'pathname'>): KeptDraftCursor | undefined => {
  const { checkpoints, forms, versions } = session(pathname);
  const version = versions.get(key) ?? Symbol(key);
  versions.set(key, version);
  // A second mounted form did not receive the active form's pending draft, so it cannot claim that identity.
  if (forms.has(key) && checkpoints?.has(key) === true) {
    return undefined;
  }
  return { key, pathname, version: MutableRef.make(version) };
};

/** Pure validation for every output path, including reload serializers. It never transfers submission ownership. */
export const isKeptDraftCurrent = (cursor: KeptDraftCursor | undefined): boolean =>
  cursor !== undefined && MutableRef.get(cursor.version) === session(cursor.pathname).versions.get(cursor.key);

/** A stale mounted form must reopen or adopt the current intent, never overwrite it with another native request. */
export const claimKeptDraft = (cursor: KeptDraftCursor | undefined): KeptDraftRef | undefined => {
  if (cursor === undefined || !isKeptDraftCurrent(cursor)) {
    return undefined;
  }
  const { owners } = session(cursor.pathname);
  const owner = Symbol(cursor.key);
  owners.set(cursor.key, owner);
  // An explicit fresh submission resumes a surviving document, never its revoked callbacks.
  Reflect.deleteProperty(globalThis, leavingKey);
  return { cursor, owner };
};

/**
 * Checkpoint an exact pending intent before starting its owner write. Unlike ordinary unsaved drafts, it survives
 * repeated normal reloads without expiring or being consumed by restoration. The explicit form serializer runs now,
 * not in a later React effect. The reference must retain the save's originating pathname, including in async callbacks.
 * Omit the serializer only after completion. False means the caller must not start another write.
 */
export const persistKeptDraft = ({ cursor, owner }: KeptDraftRef, snapshot?: Snapshot): boolean => {
  const { key, pathname } = cursor;
  if (!('location' in globalThis) || leavingDocument()) {
    return false;
  }
  const storage = sessionStore();
  const { checkpoints, drafts, owners, versions } = session(pathname);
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
    if (owners.get(key) !== owner || leavingDocument()) {
      return false;
    }
    if (draft === undefined) {
      const stored = storage.getItem(storageKey(pathname));
      if (stored !== null) {
        const remaining = withoutReloadDraft(stored, key);
        if (Option.isNone(remaining)) {
          return false;
        }
        // Complete every copy of this logical draft, preserving other forms and the original retention timestamp.
        storage.setItem(storageKey(pathname), remaining.value);
      }
    }
    storage.setItem(checkpointKey(pathname), encoded.value);
    const version = Symbol(key);
    versions.set(key, version);
    MutableRef.set(cursor.version, version);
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
 * version it reads now, as a new release may have added fields. Each read owns its JSON copy: an old form's async
 * callback must not mutate another form's restored native request before the checkpoint ownership check runs.
 */
export const keptDraft = <A>(key: string): A | undefined =>
  // SAFETY: The form owns its storage key and reads the snapshot it registered under that key before reload.
  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- The entry was written under this key by the same form before the reload.
  structuredClone(availableDraft(key)) as A | undefined;

/**
 * "Načíst novou verzi a obnovit úpravy": writes every unsaved draft the forms on screen report to this tab's session
 * storage and reloads the page, which loads the release the Shell serves now. Drafts that cannot be written leave the
 * browser's own question about unsaved changes in place. A refused snapshot stops before any write or reload, so a
 * stale stock intent cannot be revived in a fresh document and unrelated typed input stays on screen.
 */
export const reloadKeepingDrafts = (): void => {
  const drafts = new Map<string, ReturnType<Snapshot>>();
  for (const [key, snapshot] of session().forms) {
    const draft = snapshot();
    if (draft === false) {
      return;
    }
    if (draft !== undefined) {
      drafts.set(key, draft);
    }
  }
  const storage = sessionStore();
  try {
    const encoded = encodeEntry({ at: now(), drafts: Object.fromEntries(drafts) });
    if (storage !== undefined && Option.isSome(encoded)) {
      storage.setItem(storageKey(currentPath()), encoded.value);
      // Once handoff is durable, old callbacks cannot advance or clear the recovery entry while navigation waits.
      const document: DraftDocument | undefined = globalThis.document;
      if (document?.ontosKeptDrafts !== undefined) {
        for (const page of document.ontosKeptDrafts.values()) {
          page.owners.clear();
        }
      }
      // The reload the user chose keeps the drafts, so the forms' "leave page?" question is not asked.
      Reflect.set(globalThis, leavingKey, true);
    }
  } catch {
    // Full or blocked storage: the browser asks before the reload drops what is typed.
  }
  globalThis.location.reload();
};
