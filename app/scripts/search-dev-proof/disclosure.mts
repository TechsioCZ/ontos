import { Result, Schema } from 'effect';

import type { Exchange } from './http.mts';

/*
 * What a Guest answer may never carry (#1630, #1625): the internal Partial of Assortment Discovery, an omitted or
 * hidden count, a degraded flag or an index total are no public metadata, on any status. A refusal or an unavailable
 * answer is a problem and nothing else: it carries no items, groups, totals or facets, so a 503 can never be read as
 * an empty page. Only member names are reported, never their values. This is the one leak check every Search E2E
 * (DEV and CI, Guest, Retail and B2B) uses.
 */

/** Members that would publish the internal Partial or what it left out; none is part of a public Search answer. */
export const INTERNAL_METADATA = [
  'complete',
  'degraded',
  'hiddenCount',
  'hiddenProducts',
  'indexTotal',
  'omitted',
  'omittedCount',
  'partial',
] as const;

/** Members of a Search result; a problem answer (any status other than 200) carries none of them. */
export const RESULT_MEMBERS = [
  'categories',
  'content',
  'facets',
  'groupOrder',
  'groups',
  'items',
  'nextCursor',
  'products',
  'total',
] as const;

const internal = new Set<string>(INTERNAL_METADATA);
const results = new Set<string>(RESULT_MEMBERS);
/**
 * A member name of a JSON object at any depth: a string key right after `{` or `,`, followed by `:`. Inside a string
 * value every quote is escaped, so text that merely looks like a member is never one.
 */
const MEMBER = /[{,]\s*"(?<name>[^"\\]+)"\s*:/gu;

const memberNames = (body: string): readonly string[] =>
  [...body.matchAll(MEMBER)].flatMap((match) => (match.groups?.['name'] === undefined ? [] : [match.groups['name']]));

/**
 * The members of one answer that disclose more than its status allows: internal metadata on any answer, and result
 * members on a problem. Sorted and unique; empty when the answer discloses nothing.
 */
export const disclosedMembers = (answer: Pick<Exchange, 'body' | 'status'>): readonly string[] => {
  const names = memberNames(answer.body);
  const problem = answer.status !== 200;
  return [...new Set(names.filter((name) => internal.has(name) || (problem && results.has(name))))].toSorted();
};

/** The `disclosed` field of a check: the offending member names, or `none`. */
export const disclosedField = (members: readonly string[]) => members.join(',') || 'none';

const normalize = (value: string) => value.normalize('NFC').toLowerCase();

/** One header name or value of an answer; absent from `Exchange` until an E2E captures headers. */
export type AnswerHeader = readonly [name: string, value: string | undefined];

const decodeJson = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Json));
const encodeJson = Schema.encodeResult(Schema.fromJsonString(Schema.Json));

/** Every text an answer publishes: its body, the body with JSON escapes decoded, and every header name and value. */
const publishedTexts = (answer: { readonly body: string; readonly headers?: readonly AnswerHeader[] }) => {
  const texts = [answer.body];
  // A body that is not JSON has no escape-decoded form; it is scanned as it came.
  const decoded = decodeJson(answer.body);
  if (Result.isSuccess(decoded)) {
    const encoded = encodeJson(decoded.success);
    if (Result.isSuccess(encoded)) {
      texts.push(encoded.success);
    }
  }
  for (const [name, value] of answer.headers ?? []) {
    texts.push(name, ...(value === undefined ? [] : [value]));
  }
  return texts.map(normalize);
};

/**
 * What one answer leaks (#1628): the members it discloses beyond its status, plus `hidden-value` when any non-empty
 * hidden value occurs in its body, its escape-decoded body or a header. Only member names and the literal are
 * returned, never a value.
 */
export const leakedIn = (
  answer: {
    readonly body: string;
    readonly headers?: readonly AnswerHeader[];
    readonly status: number | null;
  },
  hidden: readonly string[],
): readonly string[] => {
  const fields = publishedTexts(answer);
  const found = hidden.some((value) => value.length > 0 && fields.some((field) => field.includes(normalize(value))));
  return [...disclosedMembers(answer), ...(found ? ['hidden-value'] : [])];
};
