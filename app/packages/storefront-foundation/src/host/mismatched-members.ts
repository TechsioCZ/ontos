import { Predicate, SchemaIssue } from 'effect';
import type { Schema } from 'effect';

const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1();

/** `[0].application.tenantId`, from the segments of one issue's path. */
const pathText = (path: readonly (PropertyKey | { readonly key: PropertyKey })[]): string => {
  let text = '';
  for (const segment of path) {
    const key = Predicate.hasProperty(segment, 'key') ? segment.key : segment;
    if (Predicate.isNumber(key)) {
      text = `${text}[${key}]`;
    } else {
      text = text === '' ? String(key) : `${text}.${String(key)}`;
    }
  }
  return text;
};

/** The members of a document that do not match, by their paths alone: an issue's message may repeat the value. */
export const mismatchedMembers = ({ issue }: Schema.SchemaError): string => {
  const paths = formatIssues(issue).issues.map(({ path = [] }) => pathText(path));
  return [...new Set(paths)].map((path) => (path === '' ? 'the document as a whole' : path)).join(', ');
};
