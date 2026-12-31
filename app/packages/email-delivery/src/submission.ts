import { Context, Effect, Redacted } from 'effect';
import { FetchHttpClient, HttpClient } from 'effect/http';

import { EmailDeliveryInvalidMessage } from './server.ts';
import type { EmailDeliveryMessage } from './server.ts';

const MAX_CONTENT_LENGTH = 1_000_000;
const MAX_EMAIL_ADDRESS_LENGTH = 320;
const MAX_HEADER_LENGTH = 998;
const MAX_IDEMPOTENCY_KEY_LENGTH = 256;

/**
 * `fetch` follows a redirect by itself, and a 307 or 308 posts the message a second time. One `send` is one request, so
 * a fetch based client returns the redirect answer instead. This replaces the client's own fetch defaults for this request.
 */
const NO_REDIRECT_FOLLOWING: globalThis.RequestInit = { redirect: 'manual' };

export const submissionClient = (client: HttpClient.HttpClient) =>
  HttpClient.transformResponse(
    client,
    Effect.updateContext((context: Context.Context<never>) =>
      Context.add(context, FetchHttpClient.RequestInit, NO_REDIRECT_FOLLOWING),
    ),
  );

const emailAddress = /^[^\s@<>()[\],:;]+@[^\s@<>()[\],:;]+$/u;

const hasForbiddenControlCharacter = (value: string, allows: (codePoint: number) => boolean): boolean => {
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (
      codePoint !== undefined &&
      (codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f)) &&
      !allows(codePoint)
    ) {
      return true;
    }
  }
  return false;
};

export const hasHeaderControlCharacter = (value: string): boolean => hasForbiddenControlCharacter(value, () => false);
const hasBodyControlCharacter = (value: string): boolean =>
  hasForbiddenControlCharacter(value, (codePoint) => codePoint === 0x09 || codePoint === 0x0a || codePoint === 0x0d);

type InvalidField = EmailDeliveryInvalidMessage['field'];
type InvalidReason = EmailDeliveryInvalidMessage['reason'];

const invalid = (field: InvalidField, reason: InvalidReason) => new EmailDeliveryInvalidMessage({ field, reason });

const extractAddress = (value: string): string | undefined => {
  const trimmed = value.trim();
  const opening = trimmed.indexOf('<');
  if (opening === -1) {
    return trimmed;
  }
  if (!trimmed.endsWith('>') || trimmed.indexOf('>', opening + 1) !== trimmed.length - 1) {
    return undefined;
  }
  return trimmed.slice(opening + 1, -1).trim();
};

export const validateAddress = (field: InvalidField, value: string): EmailDeliveryInvalidMessage | undefined => {
  if (value.trim().length === 0) {
    return invalid(field, 'empty');
  }
  if (value.length > MAX_EMAIL_ADDRESS_LENGTH || hasHeaderControlCharacter(value)) {
    return invalid(field, value.length > MAX_EMAIL_ADDRESS_LENGTH ? 'too_long' : 'control_character');
  }
  const address = extractAddress(value);
  return address === undefined || !emailAddress.test(address) ? invalid(field, 'invalid_format') : undefined;
};

const validateHeader = (field: InvalidField, value: string): EmailDeliveryInvalidMessage | undefined => {
  if (value.trim().length === 0) {
    return invalid(field, 'empty');
  }
  if (value.length > MAX_HEADER_LENGTH) {
    return invalid(field, 'too_long');
  }
  return hasHeaderControlCharacter(value) ? invalid(field, 'control_character') : undefined;
};

const validateContent = (field: InvalidField, value: string): EmailDeliveryInvalidMessage | undefined => {
  if (value.length === 0) {
    return invalid(field, 'empty');
  }
  if (value.length > MAX_CONTENT_LENGTH) {
    return invalid(field, 'too_long');
  }
  return hasBodyControlCharacter(value) ? invalid(field, 'control_character') : undefined;
};

const validateIdempotencyKey = (value: string): EmailDeliveryInvalidMessage | undefined => {
  if (value.length === 0) {
    return invalid('idempotencyKey', 'empty');
  }
  if (value.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    return invalid('idempotencyKey', 'too_long');
  }
  return hasHeaderControlCharacter(value) ? invalid('idempotencyKey', 'control_character') : undefined;
};

export const validateMessage = (
  configuration: { readonly from: string },
  message: EmailDeliveryMessage,
): EmailDeliveryInvalidMessage | undefined => {
  const addressFailure = validateAddress('to', message.to);
  if (addressFailure !== undefined) {
    return addressFailure;
  }
  if (message.bcc !== undefined) {
    const bccFailure = validateAddress('bcc', message.bcc);
    if (bccFailure !== undefined) {
      return bccFailure;
    }
  }
  const subjectFailure = validateHeader('subject', message.subject);
  if (subjectFailure !== undefined) {
    return subjectFailure;
  }
  const text = Redacted.value(message.text);
  const textFailure = validateContent('text', text);
  if (textFailure !== undefined) {
    return textFailure;
  }
  if (message.html !== undefined) {
    const htmlFailure = validateContent('html', Redacted.value(message.html));
    if (htmlFailure !== undefined) {
      return htmlFailure;
    }
  }
  if (message.idempotencyKey !== undefined) {
    const idempotencyFailure = validateIdempotencyKey(message.idempotencyKey);
    if (idempotencyFailure !== undefined) {
      return idempotencyFailure;
    }
  }
  return validateAddress('from', configuration.from);
};
