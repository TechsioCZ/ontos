import { NormalizedHostSchema, NormalizedPathSchema } from '@app/storefront-url-contracts';
import type { NormalizedHost, NormalizedPath } from '@app/storefront-url-contracts';
import { Option, Schema } from 'effect';

import type { AddressProfile } from './profile.ts';

/** Whether any code point of the text meets the test; the text is read by code point, never by UTF-16 unit. */
const someCharacter = (text: string, test: (character: string) => boolean): boolean => {
  for (const character of text) {
    if (test(character)) {
      return true;
    }
  }
  return false;
};

const decodeHost = Schema.decodeUnknownOption(NormalizedHostSchema);
const decodePath = Schema.decodeUnknownOption(NormalizedPathSchema);

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();

const hostCharacters = /^[a-z0-9.-]+$/u;
const hostWithPort = /^(?<name>[^:]+)(?::(?<port>[1-9]\d{0,4}))?$/u;
const highestPort = 65_535;
const unreserved = /^[A-Za-z0-9._~-]$/u;
const hexPair = /^[0-9A-Fa-f]{2}$/u;
const delimiters = new Set(['\\', '?', '#']);

const isControl = (character: string): boolean => {
  const code = character.codePointAt(0) ?? 0;
  return code < 0x20 || code === 0x7f;
};

/** A surrogate that is not half of a pair stands for no character, and is never repaired into one. */
const isLoneSurrogate = (character: string): boolean => {
  const code = character.codePointAt(0) ?? 0;
  return code >= 0xd8_00 && code <= 0xdf_ff;
};

/** As written, a path holds no control character, lone surrogate, space, backslash or query or fragment delimiter. */
const isForbiddenCharacter = (character: string): boolean =>
  isControl(character) || isLoneSurrogate(character) || character === ' ' || delimiters.has(character);

/** Once decoded, a segment may hold a space or a delimiter, which is escaped again, but never a separator or control. */
const isUnsafeDecoded = (character: string): boolean => isControl(character) || character === '/' || character === '\\';

/** The spelling of a host that is its own: lower case, no port and no trailing dot, in its A-label form. */
export type HostNormalization =
  | { readonly host: NormalizedHost; readonly outcome: 'NORMALIZED'; readonly spelledCanonically: boolean }
  | { readonly outcome: 'MALFORMED' };

/**
 * The host as the request states it. A port is not part of the name an application is admitted for, so it is dropped;
 * userinfo, a path, an address literal or an unreadable name is not a host at all.
 */
export const normalizeRequestHost = (rawHost: string): HostNormalization => {
  const parts = hostWithPort.exec(rawHost)?.groups;
  const named = parts?.['name'];
  if (named === undefined || Number(parts?.['port'] ?? 1) > highestPort) {
    return { outcome: 'MALFORMED' };
  }
  const spelled = named.toLowerCase().replace(/\.$/u, '');
  if (!hostCharacters.test(spelled) || !URL.canParse(`http://${spelled}`)) {
    return { outcome: 'MALFORMED' };
  }
  const host = decodeHost(new URL(`http://${spelled}`).hostname);
  return Option.isSome(host) && host.value === spelled
    ? { host: host.value, outcome: 'NORMALIZED', spelledCanonically: named === spelled }
    : { outcome: 'MALFORMED' };
};

export const PathMalformationSchema = Schema.Literals([
  'BAD_ESCAPE',
  'DOT_SEGMENT',
  'EMPTY_SEGMENT',
  'FORBIDDEN_CHARACTER',
  'INVALID_UTF8',
  'NOT_ABSOLUTE',
  'TOO_LONG',
]);
export type PathMalformation = typeof PathMalformationSchema.Type;

export type PathNormalization =
  | { readonly outcome: 'MALFORMED'; readonly reason: PathMalformation }
  | { readonly outcome: 'NORMALIZED'; readonly path: NormalizedPath; readonly spelledCanonically: boolean };

const bytesOf = (segment: string): Uint8Array | undefined => {
  const bytes: number[] = [];
  for (let index = 0; index < segment.length;) {
    if (segment[index] === '%') {
      const pair = segment.slice(index + 1, index + 3);
      if (!hexPair.test(pair)) {
        return undefined;
      }
      bytes.push(Number.parseInt(pair, 16));
      index += 3;
    } else {
      const literal = segment.codePointAt(index) ?? 0;
      if (isLoneSurrogate(String.fromCodePoint(literal))) {
        return undefined;
      }
      bytes.push(...encoder.encode(String.fromCodePoint(literal)));
      index += literal > 0xff_ff ? 2 : 1;
    }
  }
  return Uint8Array.from(bytes);
};

/** Every character that is not unreserved is escaped as upper-case UTF-8, so a spelling has one form. */
const encodeSegment = (segment: string): string =>
  Array.from(segment, (character) =>
    unreserved.test(character)
      ? character
      : Array.from(encoder.encode(character), (byte) => `%${byte.toString(16).toUpperCase().padStart(2, '0')}`).join(
          '',
        ),
  ).join('');

const lowerAscii = (value: string): string => value.replaceAll(/[A-Z]/gu, (letter) => letter.toLowerCase());

type SegmentResult = { readonly segment: string } | { readonly reason: PathMalformation };

const normalizeSegment = (raw: string): SegmentResult => {
  if (raw === '') {
    return { reason: 'EMPTY_SEGMENT' };
  }
  const bytes = bytesOf(raw);
  if (bytes === undefined) {
    return { reason: 'BAD_ESCAPE' };
  }
  let decoded: string;
  try {
    decoded = utf8.decode(bytes);
  } catch {
    return { reason: 'INVALID_UTF8' };
  }
  if (decoded === '.' || decoded === '..') {
    return { reason: 'DOT_SEGMENT' };
  }
  if (someCharacter(decoded, isUnsafeDecoded)) {
    return { reason: 'FORBIDDEN_CHARACTER' };
  }
  return { segment: encodeSegment(lowerAscii(decoded.normalize('NFC'))) };
};

/**
 * The one spelling of a path of the profile: escapes as upper-case UTF-8 and only where needed, ASCII letters in lower
 * case, Unicode as NFC, and no trailing slash. A path that cannot be read one way is refused, not repaired: an empty or
 * dot segment, an invalid escape or UTF-8, an encoded separator.
 */
export const normalizeRequestPath = (rawPath: string): PathNormalization => {
  if (!rawPath.startsWith('/')) {
    return { outcome: 'MALFORMED', reason: 'NOT_ABSOLUTE' };
  }
  if (someCharacter(rawPath, isForbiddenCharacter)) {
    return { outcome: 'MALFORMED', reason: 'FORBIDDEN_CHARACTER' };
  }
  if (rawPath === '//') {
    return { outcome: 'MALFORMED', reason: 'EMPTY_SEGMENT' };
  }
  const withoutTrailingSlash = rawPath.length > 1 && rawPath.endsWith('/') ? rawPath.slice(0, -1) : rawPath;
  const segments = withoutTrailingSlash === '/' ? [] : withoutTrailingSlash.slice(1).split('/');
  const normalized: string[] = [];
  for (const raw of segments) {
    const result = normalizeSegment(raw);
    if ('reason' in result) {
      return { outcome: 'MALFORMED', reason: result.reason };
    }
    normalized.push(result.segment);
  }
  const candidate = `/${normalized.join('/')}`;
  const path = decodePath(candidate);
  return Option.isSome(path)
    ? { outcome: 'NORMALIZED', path: path.value, spelledCanonically: path.value === rawPath }
    : { outcome: 'MALFORMED', reason: 'TOO_LONG' };
};

/** What a query says, by class. The classes come from the profile and a parser order never settles a conflict. */
export interface ParsedQuery {
  readonly measurement: readonly string[];
  readonly unsupported: readonly string[];
  /** `AMBIGUOUS` is a repeated or unreadable Variant parameter: it is never resolved by choosing one of its values. */
  readonly variant:
    | { readonly kind: 'ABSENT' }
    | { readonly kind: 'AMBIGUOUS' }
    | { readonly kind: 'PRESENT'; readonly value: string };
}

const decodeComponent = (component: string): string | undefined => {
  const bytes = bytesOf(component.replaceAll('+', ' '));
  if (bytes === undefined) {
    return undefined;
  }
  try {
    return utf8.decode(bytes);
  } catch {
    return undefined;
  }
};

const isMeasurement = (name: string, { queryClasses }: AddressProfile): boolean => {
  const lower = name.toLowerCase();
  return (
    queryClasses.measurementParameters.some((parameter) => parameter.toLowerCase() === lower) ||
    queryClasses.measurementPrefixes.some((prefix) => lower.startsWith(prefix.toLowerCase()))
  );
};

const variantOf = (values: readonly (string | undefined)[]): ParsedQuery['variant'] => {
  const [only] = values;
  if (values.length === 0) {
    return { kind: 'ABSENT' };
  }
  return values.length === 1 && only !== undefined && only !== ''
    ? { kind: 'PRESENT', value: only }
    : { kind: 'AMBIGUOUS' };
};

export const parseRequestQuery = (rawQuery: string, profile: AddressProfile): ParsedQuery => {
  const measurement = new Set<string>();
  const unsupported = new Set<string>();
  const variantValues: (string | undefined)[] = [];
  const { variantParameter } = profile.queryClasses;
  for (const pair of rawQuery.replace(/^\?/u, '').split('&')) {
    if (pair !== '') {
      const separator = pair.indexOf('=');
      const name = decodeComponent(separator === -1 ? pair : pair.slice(0, separator));
      const value = separator === -1 ? '' : decodeComponent(pair.slice(separator + 1));
      if (name === variantParameter) {
        variantValues.push(value);
      } else if (name !== undefined && isMeasurement(name, profile)) {
        measurement.add(name);
      } else {
        unsupported.add(name ?? pair);
      }
    }
  }
  return { measurement: [...measurement], unsupported: [...unsupported], variant: variantOf(variantValues) };
};

export interface RawAddressRequest {
  readonly rawHost: string;
  readonly rawPath: string;
  readonly rawQuery: string;
}

export type NormalizedAddressRequest =
  | { readonly outcome: 'MALFORMED'; readonly reason: 'HOST' | PathMalformation }
  | {
      readonly host: NormalizedHost;
      readonly outcome: 'NORMALIZED';
      readonly path: NormalizedPath;
      readonly query: ParsedQuery;
      /** Whether host and path were stated in the one spelling the profile gives them. */
      readonly spelledCanonically: boolean;
    };

/** The one function that reads a request's host, path and query; reservation and resolution both go through it. */
export const normalizeAddressRequest = (
  profile: AddressProfile,
  request: RawAddressRequest,
): NormalizedAddressRequest => {
  const host = normalizeRequestHost(request.rawHost);
  if (host.outcome === 'MALFORMED') {
    return { outcome: 'MALFORMED', reason: 'HOST' };
  }
  const path = normalizeRequestPath(request.rawPath);
  return path.outcome === 'MALFORMED'
    ? path
    : {
        host: host.host,
        outcome: 'NORMALIZED',
        path: path.path,
        query: parseRequestQuery(request.rawQuery, profile),
        spelledCanonically: host.spelledCanonically && path.spelledCanonically,
      };
};
