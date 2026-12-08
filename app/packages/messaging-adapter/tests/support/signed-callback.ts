import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concatBytes, randomBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { DateTime, Redacted, Result, Schema } from 'effect';
import { Base64 } from 'effect/encoding';

/**
 * TEST DOUBLE of the signing side of a Resend (Svix) webhook, written from the documented scheme
 * (https://docs.svix.com/receiving/verifying-payloads/how-manual). Secrets are made at run time and belong to nobody. The payloads are the examples of the
 * official event pages (https://resend.com/docs/webhooks/emails/*); a double is never evidence of Resend.
 */

/** A fresh signing secret in the `whsec_<base64>` form. */
export const freshSecret = () => Redacted.make(`whsec_${Base64.encode(randomBytes(24))}`);

export const RECEIVED_AT = DateTime.makeUnsafe('2026-11-30T12:00:00.000Z');
export const RECEIVED_SECONDS = DateTime.toEpochMillis(RECEIVED_AT) / 1000;

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
export const bytesOf = (text: string) => new TextEncoder().encode(text);

export const signatureOf = (secret: Redacted.Redacted, id: string, timestamp: string, body: Uint8Array) => {
  const key = Result.getOrThrow(Base64.decode(Redacted.value(secret).slice('whsec_'.length)));
  const content = concatBytes(utf8ToBytes(`${id}.${timestamp}.`), body);
  const signature = Base64.encode(hmac(sha256, key, content));
  return `v1,${signature}`;
};

export interface SignedCase {
  readonly eventId?: string;
  readonly secret: Redacted.Redacted;
  readonly signedAtSeconds?: number;
}

/** One delivery as Svix would send it: the exact body bytes and their three headers. */
export const signed = (
  body: string,
  { eventId = 'msg_2KWPBgLlAfxdpx2AI54pPJ85f4W', secret, signedAtSeconds }: SignedCase,
) => {
  const rawBody = bytesOf(body);
  const timestamp = String(signedAtSeconds ?? RECEIVED_SECONDS);
  return {
    headers: { id: eventId, signature: signatureOf(secret, eventId, timestamp, rawBody), timestamp },
    rawBody,
  };
};

export const TENANT = '0b0f0f5e-8f0a-4d7b-9a55-1f6f1b6b0a01';
export const OTHER_TENANT = '0b0f0f5e-8f0a-4d7b-9a55-1f6f1b6b0a02';
export const ATTEMPT = '1c1f0f5e-8f0a-4d7b-9a55-1f6f1b6b0b01';
export const INTENT = '2d2f0f5e-8f0a-4d7b-9a55-1f6f1b6b0c01';
export const EMAIL_ID = '56761188-7520-42d8-8898-ff6fc54ce618';
export const EVENT_CREATED_AT = '2026-11-22T23:41:12.126Z';

export const correlationTags = { ontos_attempt: ATTEMPT, ontos_intent: INTENT, ontos_tenant: TENANT };

type Fields = Readonly<Record<string, Schema.Json>>;

const data = (extra: Fields) => ({
  broadcast_id: '8b146471-e88e-4322-86af-016cd36fd216',
  created_at: '2026-11-22T23:41:11.894Z',
  email_id: EMAIL_ID,
  from: 'Acme <onboarding@resend.dev>',
  subject: 'Sending this example',
  template_id: '43f68331-0622-4e15-8202-246a0388854b',
  to: ['delivered@resend.dev'],
  ...extra,
});

/** The `data.bounce` of the official `email.bounced` example, verbatim: the provider's own suppression list. */
export const officialBounce = {
  message:
    "The recipient's email address is on the suppression list because it has a recent history of producing hard bounces.",
  subType: 'Suppressed',
  type: 'Permanent',
};

/** The `data.suppressed` of the official `email.suppressed` example, verbatim. */
export const officialSuppressed = {
  message:
    'Resend has suppressed sending to this address because it is on the account-level suppression list. This does not count toward your bounce rate metric',
  type: 'OnAccountSuppressionList',
};

/** The tags of the official examples: not the ones this adapter sends. */
export const officialTags = { category: 'confirm_email' };

/** One event body; `tags` are the correlation tags of a submission of this adapter unless the case says otherwise. */
export const eventBody = (type: string, extra: Fields = {}, tags: Schema.Json = correlationTags) =>
  encodeJson({
    created_at: EVENT_CREATED_AT,
    data: data({ ...extra, tags }),
    type,
  });
