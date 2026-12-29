import type { PreparedSubmission } from '@app/communications-contracts/prepared-submission';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, concatBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { Redacted } from 'effect';

import type { ContentDigestKey } from './configuration.ts';
import { losslessBytes } from './lossless-bytes.ts';

/** The encoding below; a change of it is another version, never another reading of this one. */
const ENCODING_VERSION = 'ontos-content-v1';

/** What the provider is given for one attempt, beside the message itself. */
export interface SubmissionIdentity {
  /** The normalized URL the submission is posted to. */
  readonly endpoint: string;
  readonly from: string;
  readonly providerKey: string;
  readonly tags: Readonly<Record<string, string>>;
}

/** One field with its length first, so no content can move over a boundary; an absent field is not an empty one. */
const field = (value: string | undefined): Uint8Array => {
  if (value === undefined) {
    return utf8ToBytes('-');
  }
  const bytes = losslessBytes(value);
  return concatBytes(utf8ToBytes(`${bytes.length}:`), bytes);
};

const documentFields = ({
  assetRef,
  classification,
  documentRef,
  form,
  position,
  recipientScope,
  revision,
}: PreparedSubmission['documents'][number]): readonly string[] => [
  String(position),
  documentRef.moduleId,
  documentRef.resourceType,
  documentRef.resourceId,
  assetRef.moduleId,
  assetRef.resourceType,
  assetRef.resourceId,
  String(revision),
  classification,
  form,
  recipientScope,
];

/**
 * The digest of everything that gives the submission its meaning: provider account and environment, endpoint, sender,
 * recipient, subject, both bodies, the pinned template, language, documents and tags (#1641, #1643). It is an HMAC under
 * the deployment's digest key, because a message can hold a short code that an unkeyed hash would give away. Neither the
 * content nor the endpoint is stored.
 */
export const contentDigestOf = (
  { documents, html, subject, template, text, to }: PreparedSubmission,
  { endpoint, from, providerKey, tags }: SubmissionIdentity,
  { key }: ContentDigestKey,
): string => {
  const tagEntries = Object.entries(tags);
  const fields = [
    ENCODING_VERSION,
    providerKey,
    endpoint,
    from,
    // as the transport sends it
    Redacted.value(to).trim(),
    Redacted.value(subject),
    Redacted.value(text),
    html === undefined ? undefined : Redacted.value(html),
    template.revisionId,
    String(template.revisionNumber),
    template.contentDigest,
    template.language,
    // each list with its size, so an entry of one cannot be read as an entry of the next
    String(documents.length),
    ...documents.flatMap(documentFields),
    String(tagEntries.length),
    ...tagEntries.flat(),
  ];
  return `hmac-sha256:${bytesToHex(hmac(sha256, key.pipe(Redacted.value, utf8ToBytes), concatBytes(...fields.map(field))))}`;
};
