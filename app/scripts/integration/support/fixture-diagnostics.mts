import { stripVTControlCharacters } from 'node:util';

import { Effect, Schema } from 'effect';

const encodeDiagnosticJson = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Json));
export const encodeFixtureOwnerDiagnostics = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Array(Schema.Struct({ diagnostic: Schema.String, owner: Schema.String }))),
);

/** Key names, without `_` and `-`, whose assigned value is a credential. */
const CREDENTIAL_NAMES = [
  'apikey',
  'authorization',
  'connectionstring',
  'cookie',
  'credential',
  'databaseadminurl',
  'databaseurl',
  'passwd',
  'password',
  'presharedkey',
  'privatekey',
  'pwd',
  'secret',
  'token',
];
const isKeyCharacter = (character: string | undefined): boolean => character !== undefined && /[\w-]/u.test(character);
const isSpace = (character: string | undefined): boolean => character !== undefined && /\s/u.test(character);

const isCredentialKey = (key: string): boolean => {
  const name = key.toLowerCase().replaceAll(/[_-]/gu, '');
  return CREDENTIAL_NAMES.some((credential) => name.includes(credential));
};

/** Where the credential key assigned by the `:` or `=` at `operator` starts: `key`, an optional quote, whitespace. */
const credentialKeyStart = (text: string, operator: number): number | undefined => {
  let keyEnd = operator;
  while (isSpace(text[keyEnd - 1])) {
    keyEnd -= 1;
  }
  if (text[keyEnd - 1] === '"' || text[keyEnd - 1] === "'") {
    keyEnd -= 1;
  }
  let keyStart = keyEnd;
  while (isKeyCharacter(text[keyStart - 1])) {
    keyStart -= 1;
  }
  return keyStart < keyEnd && isCredentialKey(text.slice(keyStart, keyEnd)) ? keyStart : undefined;
};

/** The end of the quoted value opening at `start`, past its closing quote; `undefined` when it never closes. */
const quotedValueEnd = (text: string, start: number): number | undefined => {
  const quote = text[start];
  let index = start + 1;
  while (index < text.length) {
    const character = text[index];
    if (character === quote) {
      return index + 1;
    }
    index += character === '\\' ? 2 : 1;
  }
  return undefined;
};

const lineEnd = (text: string, start: number): number => {
  const offset = text.slice(start).search(/[\r\n]/u);
  return offset === -1 ? text.length : start + offset;
};

/** The end of the value assigned after `operator`: its quoted string, or the rest of its line when unquoted. */
const assignedValueEnd = (text: string, operator: number): number => {
  let valueStart = operator + 1;
  while (isSpace(text[valueStart])) {
    valueStart += 1;
  }
  const opening = text[valueStart];
  const quoted = opening === '"' || opening === "'" ? quotedValueEnd(text, valueStart) : undefined;
  return quoted ?? lineEnd(text, valueStart);
};

/** Replaces each credential assignment, from its key to the end of its value. */
const redactCredentialAssignments = (text: string): string => {
  let redacted = '';
  let cursor = 0;
  let index = 0;
  while (index < text.length) {
    const operator = text[index] === ':' || text[index] === '=';
    const keyStart = operator ? credentialKeyStart(text, index) : undefined;
    if (keyStart === undefined || keyStart < cursor) {
      index += 1;
    } else {
      redacted += `${text.slice(cursor, keyStart)}[redacted credential]`;
      cursor = assignedValueEnd(text, index);
      index = Math.max(cursor, index + 1);
    }
  }
  return `${redacted}${text.slice(cursor)}`;
};

/** Redact credentials before retaining at most 60 lines and 4096 characters. */
export const fixtureDiagnosticTail = (value: string): string =>
  redactCredentialAssignments(stripVTControlCharacters(value))
    .replaceAll(/\bBearer\s+[^\s"',;}\]]+/giu, 'Bearer [redacted]')
    .replaceAll(/\b(?:set-cookie|cookie)\b[^\r\n]*/giu, '[redacted cookie]')
    .replaceAll(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)}\]]+/giu, '[redacted URL]')
    .replaceAll(/eyJ[\w-]+\.[\w-]+\.[\w-]+/gu, '[redacted token]')
    .split(/\r?\n/u)
    .slice(-60)
    .join('\n')
    .slice(-4096);

export const collectFixtureDiagnostics = (diagnostics: ReadonlyMap<string, Effect.Effect<string>>) =>
  Effect.forEach(
    [...diagnostics],
    ([appId, diagnostic]) =>
      diagnostic.pipe(Effect.map((text) => ({ diagnostic: fixtureDiagnosticTail(text), owner: appId }))),
    { concurrency: 1 },
  );

export const describeFixtureDiagnostics = <Value, Failure, Requirements>(
  diagnostic: Effect.Effect<Value, Failure, Requirements>,
) =>
  diagnostic.pipe(
    Effect.flatMap(encodeDiagnosticJson),
    Effect.match({
      onFailure: () => 'Fixture diagnostics unavailable',
      onSuccess: fixtureDiagnosticTail,
    }),
  );

export const logFixtureDiagnostics = (diagnostics: ReadonlyMap<string, Effect.Effect<string>>) =>
  collectFixtureDiagnostics(diagnostics).pipe(
    Effect.flatMap((owners) =>
      Effect.forEach(owners, (owner) => Effect.logError(owner), { concurrency: 1, discard: true }),
    ),
  );
