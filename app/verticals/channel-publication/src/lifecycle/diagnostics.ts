import { Result, Schema } from 'effect';

import { FAILURE_DETAIL_MAX_BYTES } from '../database/schema.ts';
import { carriesCredential } from '../eligibility/credential-text.ts';
import type { BuildReport, ReportOmitted } from '../ports/output-builder.ts';
import type { GateFinding } from './public-gate.ts';

/*
 * What the operator is told about a build (#1734, #1724, #1742): why it produced no candidate, or what the candidate
 * it produced leaves out. A builder's report names every item it judged, so it can be as long as the set; the lifecycle
 * keeps only a bounded copy of it and says how much was left out. The copy is diagnostics for an authorized operator and
 * is never part of a public document.
 */

/** The most entries of one list of a report that are kept. */
export const REPORT_ENTRIES_PER_LIST = 50;

/** A report cut to the bound, with the number of entries that were left out across all of its lists. */
export interface CappedReport {
  readonly report: BuildReport;
  readonly truncated: number;
}

/** The report while it is being cut: the lists are replaced one by one. */
type DraftReport = { -readonly [Key in keyof BuildReport]: BuildReport[Key] };
type DraftOmitted = { -readonly [Key in keyof ReportOmitted]: ReportOmitted[Key] };

/**
 * A copy of the report whose every list holds at most `perList` entries, and how many entries were left out: the ones
 * this cut removed and the ones the builder already counted in its own `omitted`. The copy's `omitted` carries both, so
 * it stays a true statement about its lists. The texts of an entry are already bounded by the builder's interface; only
 * the number of entries is cut here.
 */
export const capReport = (report: BuildReport, perList: number = REPORT_ENTRIES_PER_LIST): CappedReport => {
  const omitted: DraftOmitted = { ...report.omitted };
  let truncated = Object.values(omitted).reduce<number>((sum, count) => sum + (count ?? 0), 0);
  const cut = <Entry>(list: keyof ReportOmitted, entries: readonly Entry[]): readonly Entry[] => {
    if (entries.length <= perList) {
      return entries;
    }
    const removed = entries.length - perList;
    truncated += removed;
    omitted[list] = (omitted[list] ?? 0) + removed;
    return entries.slice(0, perList);
  };
  const capped: DraftReport = {
    ...report,
    ineligible: cut('ineligible', report.ineligible),
    missing: cut('missing', report.missing),
    withoutLastmod: cut('withoutLastmod', report.withoutLastmod),
  };
  if (report.collisions !== undefined) {
    capped.collisions = cut('collisions', report.collisions);
  }
  if (report.ended !== undefined) {
    capped.ended = cut('ended', report.ended);
  }
  if (report.fieldNotes !== undefined) {
    capped.fieldNotes = cut('fieldNotes', report.fieldNotes);
  }
  if (report.unmatchedRules !== undefined) {
    capped.unmatchedRules = cut('unmatchedRules', report.unmatchedRules);
  }
  if (report.withheld !== undefined) {
    capped.withheld = cut('withheld', report.withheld);
  }
  if (Object.keys(omitted).length > 0) {
    capped.omitted = omitted;
  }
  return { report: capped, truncated };
};

/**
 * The share of the database bound a stored detail may use by its compact JSON text. The database measures the text form
 * of the jsonb value, which puts one space after every colon and comma; a note is at least a few tens of bytes, so the
 * spaces add far less than a quarter.
 */
const COMPACT_BUDGET_BYTES = Math.floor((FAILURE_DETAIL_MAX_BYTES * 3) / 4);

/** The entries per list a detail is tried with, from the full cut down to none; the lists then say what they left out. */
const ENTRY_STEPS = [REPORT_ENTRIES_PER_LIST, 25, 10, 5, 2, 1, 0] as const;

const encoder = new TextEncoder();
const encodeJson = Schema.encodeResult(Schema.fromJsonString(Schema.JsonObject));
/** The bytes of the compact JSON text of a value; a value that cannot be encoded is as large as can be, so it is cut again. */
const sizeOf = (value: Schema.JsonObject): number =>
  Result.match(encodeJson(value), {
    onFailure: () => Number.POSITIVE_INFINITY,
    onSuccess: (text) => encoder.encode(text).length,
  });

/** What the operator is told of an attempt that ended without a candidate; stored with the attempt's reason. */
export interface FailureDiagnostics {
  /** The builder's finer code. */
  readonly code?: string | undefined;
  /** The builder's text for the operator, as the builder stated it. */
  readonly detail?: string | undefined;
  /** Where the gate found what it refused: the document, the item and its key, never the refused value. */
  readonly findings?: readonly GateFinding[] | undefined;
  /** Whether every entry of the report, those its lists cut included, is recorded item by item. */
  readonly itemsListed?: boolean | undefined;
  /** What the gate found in a document it refused: a fixed kind and how many findings, never the document's text. */
  readonly leaks?: readonly { readonly count: number; readonly kind: string }[] | undefined;
  readonly report?: BuildReport | undefined;
}

/** The diagnostics as stored, the report they carry after the cut, and how many report entries the cut left out. */
export interface FittedDiagnostics {
  readonly report?: BuildReport;
  readonly stored: Schema.JsonObject;
  readonly truncated: number;
}

/** What reads as an address or a host; an owner's text may name an internal one. */
const ADDRESS_TEXT =
  /:\/\/|\bwww\.|\blocalhost\b|\b(?:\d{1,3}\.){3}\d{1,3}\b|\b[\w-]+\.(?:corp|internal|lan|local|svc)\b/iu;
const WITHHELD_TEXT = '[withheld]';

/**
 * A text that came through a port, as an operator may be shown it: one that carries an address or something shaped like
 * a credential is withheld whole. A floor, not a proof that a text is clean, so D27 copies no port's error text at all.
 */
export const operatorSafeText = (text: string): string =>
  ADDRESS_TEXT.test(text) || carriesCredential(text) ? WITHHELD_TEXT : text;

const safeNotes = <Note extends { readonly detail?: string }>(notes: readonly Note[]): readonly Note[] =>
  notes.map((note) => (note.detail === undefined ? note : { ...note, detail: operatorSafeText(note.detail) }));

const withSafeDetails = (report: BuildReport): BuildReport => {
  const safe: DraftReport = {
    ...report,
    ineligible: safeNotes(report.ineligible),
    missing: safeNotes(report.missing),
    withoutLastmod: safeNotes(report.withoutLastmod),
  };
  if (report.collisions !== undefined) {
    safe.collisions = safeNotes(report.collisions);
  }
  if (report.fieldNotes !== undefined) {
    safe.fieldNotes = safeNotes(report.fieldNotes);
  }
  if (report.unmatchedRules !== undefined) {
    safe.unmatchedRules = safeNotes(report.unmatchedRules);
  }
  if (report.withheld !== undefined) {
    safe.withheld = safeNotes(report.withheld);
  }
  return safe;
};

/**
 * A text as PostgreSQL can store it: it refuses a NUL, and a `jsonb` refuses half of a surrogate pair (a text cut in the
 * middle of an emoji). Both become the replacement character, so a text never fails the write that records a stop.
 */
export const storableText = (text: string): string => text.toWellFormed().replaceAll('\u0000', '\uFFFD');

/** A storable text of at most `maxLength` characters; the cut is made first, so it never leaves half a pair. */
export const boundedText = (text: string, maxLength: number): string => storableText(text.slice(0, maxLength));

/**
 * `JSON.stringify` writes a NUL and half of a surrogate pair as a `\u` escape, and a whole pair as it is, so these
 * escapes are exactly what a `jsonb` refuses. An escaped backslash before the `u` is a text of the builder and stays.
 */
const UNSTORABLE_ESCAPE = /(?<!\\)(?<backslashes>(?:\\\\)*)\\u(?:0000|d[89a-f][\da-f]{2})/gu;
const writeAnyJson = Schema.encodeResult(Schema.fromJsonString(Schema.Unknown));
const readJsonObject = Schema.decodeResult(Schema.fromJsonString(Schema.JsonObject));

/** The diagnostics before their texts are made storable. */
interface DraftStored {
  code?: string;
  detail?: string;
  findings?: readonly GateFinding[];
  itemsListed?: boolean;
  leaks?: NonNullable<FailureDiagnostics['leaks']>;
  report?: BuildReport;
  reportTruncated?: number;
}

/** The object as a `jsonb` stores it, keys and texts alike. One that is not JSON at all is not stored. */
const storableObject = (value: DraftStored): Schema.JsonObject =>
  Result.getOrElse(
    Result.flatMap(writeAnyJson(value), (text) =>
      readJsonObject(text.replaceAll(UNSTORABLE_ESCAPE, String.raw`$<backslashes>\ufffd`)),
    ),
    () => ({}),
  );

/** The bounds of the port for the two texts of a stop; a longer one is cut here rather than refused by the column. */
const TEXT_LIMITS = { code: 100, detail: 2000 } as const;

const storedOf = (diagnostics: FailureDiagnostics, capped?: CappedReport): Schema.JsonObject => {
  const { code, detail, findings, itemsListed, leaks } = diagnostics;
  const stored: DraftStored = {};
  if (code !== undefined) {
    stored.code = code.slice(0, TEXT_LIMITS.code);
  }
  if (detail !== undefined) {
    stored.detail = operatorSafeText(detail).slice(0, TEXT_LIMITS.detail);
  }
  if (findings !== undefined) {
    stored.findings = findings;
  }
  if (leaks !== undefined) {
    stored.leaks = leaks;
  }
  if (itemsListed === true) {
    stored.itemsListed = true;
  }
  if (capped !== undefined) {
    stored.report = capped.report;
    stored.reportTruncated = capped.truncated;
  }
  return storableObject(stored);
};

/**
 * The diagnostics cut until their stored form fits the bound of the column and holds only storable text. The fit is
 * total: when even a report with no list is too large (a builder that ignored the bounds of its texts), the report is
 * left out and only the number of its entries is stated, so the write that records a stop cannot fail on its content.
 */
export const fitDiagnostics = (diagnostics: FailureDiagnostics): FittedDiagnostics => {
  const { report: stated, ...rest } = diagnostics;
  if (stated === undefined) {
    return { stored: storedOf(diagnostics), truncated: 0 };
  }
  const report = withSafeDetails(stated);
  const fits = (capped: CappedReport) => sizeOf(storedOf(diagnostics, capped)) <= COMPACT_BUDGET_BYTES;
  const chosen = ENTRY_STEPS.map((perList) => capReport(report, perList)).find(fits);
  if (chosen !== undefined) {
    return { report: chosen.report, stored: storedOf(diagnostics, chosen), truncated: chosen.truncated };
  }
  const { truncated } = capReport(report, 0);
  return { stored: Object.assign(storedOf(rest), { reportTruncated: truncated }), truncated };
};
