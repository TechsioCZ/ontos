import type { Exchange } from './http.mts';

/*
 * What a Guest answer may never carry (#1630, #1625): the internal Partial of Assortment Discovery, an omitted or
 * hidden count, a degraded flag or an index total are no public metadata, on any status. A refusal or an unavailable
 * answer is a problem and nothing else: it carries no items, groups, totals or facets, so a 503 can never be read as
 * an empty page. Only member names are reported, never their values.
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
export const disclosedMembers = (answer: Exchange): readonly string[] => {
  const names = memberNames(answer.body);
  const problem = answer.status !== 200;
  return [...new Set(names.filter((name) => internal.has(name) || (problem && results.has(name))))].toSorted();
};

/** The `disclosed` field of a check: the offending member names, or `none`. */
export const disclosedField = (members: readonly string[]) => members.join(',') || 'none';
