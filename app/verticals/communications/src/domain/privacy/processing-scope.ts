import { PrivacyIntendedUseRefSchema } from '@app/privacy-contracts/domain/privacy-intended-use-ref';
import { Schema } from 'effect';

import { CommunicationResourceRefSchema, PrivacyPurposeKeySchema, resourceRefKey } from '../catalog/vocabulary.ts';
import { EndpointChannelSchema } from '../recipient/original-binding.ts';

/**
 * What ONE message to ONE original recipient declares to Privacy (#1396 BR-01, #1752): the versioned Privacy intended
 * use, which holds the stable Controller, purpose version, Processing Activity and scope, and the dynamic facts of this
 * message: the subject locator, the original recipient, the channel, the catalog purpose and, when the source knows them,
 * the concrete data categories. A source producer supplies the references; Communications never derives a Controller, a
 * purpose or a legal basis and never widens anything. Privacy resolves the exact Processing Scope and the Privacy
 * Subject, so no e-mail address, no Party matched by address and no anonymous browser context can ever identify the
 * subject here.
 */

const Ref = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300));

/** Identifiers of the Privacy owner and of the source record, branded so none is interchangeable with another. */
export const PrivacyScopeIdSchema = Ref.pipe(Schema.brand('CommunicationsPrivacyScopeId'));
export const PrivacyPurposeVersionIdSchema = Ref.pipe(Schema.brand('CommunicationsPrivacyPurposeVersionId'));
const SourceOccurrenceRefSchema = Ref.pipe(Schema.brand('CommunicationsSourceOccurrenceRef'));
const SourceRecordRefSchema = Ref.pipe(Schema.brand('CommunicationsSourceRecordRef'));
export const PrivacySubjectResourceIdSchema = Ref.pipe(Schema.brand('CommunicationsPrivacySubjectResourceId'));
/** Privacy's own identity of a subject it bound before the address was verified; opaque to Communications. */
export const PrivacyBindingRefSchema = Ref.pipe(Schema.brand('CommunicationsPrivacyBindingRef'));

/**
 * How the subject is LOCATED, never who the subject is: an owner-qualified source record, the Party the source already
 * holds, or the subject Privacy itself bound for a source account whose address is not verified yet (#1406 D.8, a Portal
 * Auth issuance, for example). A locator is not proof of identity or of a right to process, and it is never the intended
 * use; Privacy alone decides whether it names a supported context. A source record and a Party target carry the Processing
 * Activity the source declared for them (#1396), which Privacy's source-processing Read requires (AD-1).
 */
export const SubjectLocatorSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('SOURCE_ASSERTED'),
    operation: Ref,
    source: Schema.Struct({
      issuer: Ref,
      namespace: Ref,
      occurrenceId: SourceOccurrenceRefSchema,
      recordId: SourceRecordRefSchema,
      recordType: Ref,
      routeRef: Ref,
    }),
  }),
  Schema.Struct({ kind: Schema.Literal('PARTY_TARGET'), operation: Ref, partyRef: CommunicationResourceRefSchema }),
  Schema.Struct({ bindingRef: PrivacyBindingRefSchema, kind: Schema.Literal('PRIVACY_BINDING') }),
]);

export type SubjectLocator = typeof SubjectLocatorSchema.Type;

export const ProcessingScopeSchema = Schema.Struct({
  /** The catalog's reference to the Privacy purpose; it must be one the approved type declares. */
  catalogPurposeRef: PrivacyPurposeKeySchema,
  /** Material channel of the message, for example `email`; an ALLOWED for another channel is another scope. */
  channel: EndpointChannelSchema,
  /** Concrete data categories, when the source declared them; absent means the whole intended use. */
  dataCategoryRefs: Schema.optionalKey(Schema.NonEmptyArray(Ref).check(Schema.isMaxLength(64))),
  /** The versioned Privacy intended use the source named; context only, never an ALLOWED. */
  intendedUse: PrivacyIntendedUseRefSchema,
  /** The ORIGINAL recipient of the message, as the source bound it; never an address. */
  recipient: CommunicationResourceRefSchema,
  subject: SubjectLocatorSchema,
});
export type ProcessingScope = typeof ProcessingScopeSchema.Type;

const sorted = (values: readonly string[]) => values.toSorted();

/**
 * Parts joined by their own length, so no value can imitate a boundary: `3:abc|1:d` has exactly one reading whatever
 * characters the parts contain. A key built from joined parts is never ambiguous.
 */
const lengthPrefixed = (parts: readonly string[]): string =>
  parts.map((part) => `${String(part.length)}:${part}`).join('|');

const subjectParts = (subject: SubjectLocator): readonly string[] => {
  if (subject.kind === 'PARTY_TARGET') {
    return [
      subject.kind,
      subject.operation,
      subject.partyRef.moduleId,
      subject.partyRef.resourceType,
      subject.partyRef.resourceId,
    ];
  }
  if (subject.kind === 'PRIVACY_BINDING') {
    return [subject.kind, subject.bindingRef];
  }
  // The source record fields are ordered by name, so the key never depends on how the record was assembled.
  return [
    subject.kind,
    subject.operation,
    ...Object.entries(subject.source)
      .toSorted(([a], [b]) => a.localeCompare(b))
      .flatMap(([key, value]) => [key, value]),
  ];
};

/** Equal exactly when two locators name the same source record, Party target or Privacy binding, for the same activity. */
export const subjectLocatorKey = (subject: SubjectLocator): string => lengthPrefixed(subjectParts(subject));

/**
 * Stable identity of a scope: equal exactly when every dimension is, whatever the order of its lists. Nothing else
 * (a TTL, a clock, a previous result) is part of it, so no result can be reused for a scope that differs in any part.
 * Every part and every list is length-prefixed, so two different scopes can never produce the same key.
 */
export const processingScopeKey = (scope: ProcessingScope): string =>
  lengthPrefixed([
    subjectLocatorKey(scope.subject),
    scope.intendedUse.ref,
    scope.intendedUse.version,
    scope.catalogPurposeRef,
    scope.channel,
    resourceRefKey(scope.recipient),
    scope.dataCategoryRefs === undefined ? '' : lengthPrefixed(sorted(scope.dataCategoryRefs)),
  ]);
