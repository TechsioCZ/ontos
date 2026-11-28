/**
 * Unsaved drafts kept across one page reload of this tab: "Načíst novou verzi a obnovit úpravy". A deploy replaced the
 * release the open document was built from and the operation gateway could not move the tab to the new one
 * (operation-gateway.ts), so only a reload loads it. Every edit form on screen names its draft with a key; the reload
 * writes the drafts the forms report as unsaved to this tab's session storage, and the new document hands each form
 * its own draft back once.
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
interface DraftSession {
  readonly drafts: Map<string, Schema.Json>;
  readonly forms: Map<string, Snapshot>;
}

const sessionStore = (): Storage | undefined => {
  try {
    return 'sessionStorage' in globalThis ? globalThis.sessionStorage : undefined;
  } catch {
    return undefined;
  }
};

/** One entry per page: a reload comes back to the same path. */
const storageKey = () => `${storagePrefix}${globalThis.location.pathname}`;

/** The drafts the reload into this document kept, read from session storage once per document and removed there. */
const restorePage = () => {
  const drafts = new Map<string, Schema.Json>();
  const storage = 'location' in globalThis ? sessionStore() : undefined;
  if (storage !== undefined) {
    try {
      const stored = storage.getItem(storageKey());
      storage.removeItem(storageKey());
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
const session = (): DraftSession => {
  const document: (Document & { readonly ontosKeptDrafts?: DraftSession }) | undefined = globalThis.document;
  if (document?.ontosKeptDrafts !== undefined) {
    return document.ontosKeptDrafts;
  }
  const value = { drafts: restorePage(), forms: new Map<string, Snapshot>() };
  if (document !== undefined) {
    Object.defineProperty(document, 'ontosKeptDrafts', { value });
  }
  return value;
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

/** Whether the reload into this document kept a draft named `key` that no form has taken yet. */
export const hasKeptDraft = (key: string): boolean => session().drafts.has(key);

/**
 * The draft named `key` that the reload into this document kept, until a form on screen registers its own draft
 * under `key` (`keepDraftOnReload`): a render React throws away hands it out again, a form opened later does not.
 * It is what the form registered under `key` reported before the reload (JSON data); a form merges it over the
 * version it reads now, as a new release may have added fields.
 */
export const keptDraft = <A>(key: string): A | undefined =>
  // SAFETY: The form owns its storage key and reads the snapshot it registered under that key before reload.
  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- The entry was written under this key by the same form before the reload.
  session().drafts.get(key) as A | undefined;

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
      storage.setItem(storageKey(), encoded.value);
      // The reload the user chose keeps the drafts, so the forms' "leave page?" question is not asked.
      Reflect.set(globalThis, leavingKey, true);
    }
  } catch {
    // Full or blocked storage: the browser asks before the reload drops what is typed.
  }
  globalThis.location.reload();
};
