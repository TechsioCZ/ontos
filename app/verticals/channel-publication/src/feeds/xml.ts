import { Effect, Predicate } from 'effect';
import { Digest } from 'effect/crypto';

/*
 * A minimal, strict XML 1.0 writer for the three recipient documents (#1732). No XML library is added: the documents are
 * built from a typed tree whose names are constants of this module's mappers, text is escaped on the way out and a value
 * that XML 1.0 cannot carry is refused by the mapper before it gets here (`isXmlRepresentable`), never repaired by
 * dropping characters. The output is deterministic, so the same facts give the same bytes and the same digest.
 */

export type XmlNode = string | XmlElement;

export interface XmlElement {
  readonly attributes?: readonly (readonly [name: string, value: string])[];
  readonly children: readonly XmlNode[];
  readonly name: string;
}

const ENTITIES = new Map([
  ['"', '&quot;'],
  ['&', '&amp;'],
  ["'", '&apos;'],
  ['<', '&lt;'],
  ['>', '&gt;'],
]);

const escapeXml = (value: string): string =>
  value.replaceAll(/["&'<>]/gu, (character) => ENTITIES.get(character) ?? character);

export const element = (name: string, ...children: readonly XmlNode[]): XmlElement => ({ children, name });

/** An element that carries one text value. */
export const textElement = (name: string, value: string): XmlElement => ({ children: [value], name });

export const withAttributes = (
  base: XmlElement,
  attributes: readonly (readonly [name: string, value: string])[],
): XmlElement => ({ ...base, attributes });

const renderAttributes = (attributes: XmlElement['attributes']): string =>
  (attributes ?? []).map(([name, value]) => ` ${name}="${escapeXml(value)}"`).join('');

const render = (node: XmlNode, depth: number, out: string[]): void => {
  if (Predicate.isString(node)) {
    out.push(escapeXml(node));
    return;
  }
  const indent = '  '.repeat(depth);
  const open = `<${node.name}${renderAttributes(node.attributes)}`;
  if (node.children.length === 0) {
    out.push(`${indent}${open}/>\n`);
    return;
  }
  if (node.children.every(Predicate.isString)) {
    out.push(`${indent}${open}>`, node.children.map((child) => escapeXml(child)).join(''), `</${node.name}>\n`);
    return;
  }
  out.push(`${indent}${open}>\n`);
  for (const child of node.children) {
    render(child, depth + 1, out);
  }
  out.push(`${indent}</${node.name}>\n`);
};

/** The document with its XML declaration, as UTF-8 bytes, with the digest of exactly those bytes. */
export const serializeDocument = Effect.fn('Xml.serializeDocument')(function* serialize(root: XmlElement) {
  const out: string[] = ['<?xml version="1.0" encoding="UTF-8"?>\n'];
  render(root, 0, out);
  const bytes = new TextEncoder().encode(out.join(''));
  const digest = yield* Digest.Digest;
  return { bytes, sha256: yield* digest.digestHex(Digest.sha256, bytes) };
});
