import { catalogSearchRefKey } from '@app/catalog-selection-contracts/catalog-search-member';
import { CatalogRevisionNumberSchema } from '@app/catalog-selection-contracts/catalog-resource-reference';
import type { CoreSearchResourceRef } from '@app/core-runtime';
import { CURRENT_EXACT_CODE, EXACT_PUBLIC_TITLE, HISTORICAL_CODE } from '@app/core-runtime/search/retrieval/contracts';
import type {
  RetrievalEvidence,
  RetrievalSourceBasis,
  OWNER_SOURCE,
} from '@app/core-runtime/search/retrieval/contracts';
import type { MergedRetrievalHit } from '@app/core-runtime/search/retrieval/merge';
import { coreSearchStableJson } from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchStructuredHit } from '@app/core-runtime/search/structured/contracts';
import { Match, Option, Schema } from 'effect';

import { MatchReasonFieldKindSchema } from '../../../shared/domain/match-reasons.ts';
import {
  CommerceSearchCatalogTargetSchema,
  CommerceSearchPackageDefinitionRefSchema,
  DiscoveryCatalogVariantRefSchema,
} from '../../../shared/domain/target-hint.ts';
import type { CommerceSearchCatalogTarget } from '../../../shared/domain/target-hint.ts';
import { QUERY_PARSE_OPTIONS } from '../request.ts';

const lexical = 'lexical';
const entity = { kind: 'entity' } as const;
type RefIdentity = { readonly [Key in keyof CoreSearchResourceRef]: string };

export const discoveryRefKey = (ref: RefIdentity): string =>
  coreSearchStableJson([ref.tenantId, ref.moduleId, ref.resourceType, ref.resourceId]);

/** A governed Current reader supplies this binding; a Core role alone is not source identity. */
export interface StructuredSourceWitness {
  readonly basis: RetrievalSourceBasis & { readonly origin: typeof OWNER_SOURCE };
  readonly coherentSubject: CoreSearchResourceRef;
  readonly documentRevision: string;
  readonly match:
    | { readonly kind: typeof lexical; readonly role: string; readonly slot: number }
    | {
        readonly attributedRef: CoreSearchResourceRef;
        readonly code: CoreSearchStructuredHit['codeMatches'][number];
        readonly kind: 'code';
      };
  readonly productRef: CoreSearchResourceRef;
}

const packageFields = {
  contentRevision: CatalogRevisionNumberSchema,
  definitionRef: CommerceSearchPackageDefinitionRefSchema,
};
const decodeCodeTarget = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      display: Schema.Boolean,
      target: Schema.Union([
        Schema.Struct({ kind: Schema.Literal('VARIANT'), variantRef: DiscoveryCatalogVariantRefSchema }),
        Schema.Struct({ ...packageFields, kind: Schema.Literal('PACKAGE_LEVEL') }),
        Schema.Struct({
          ...packageFields,
          kind: Schema.Literal('PACKAGE_OPTION'),
          roleRevision: CatalogRevisionNumberSchema,
        }),
      ]),
    }),
  ),
  QUERY_PARSE_OPTIONS,
);
const decodeMember = Schema.decodeUnknownOption(DiscoveryCatalogVariantRefSchema, QUERY_PARSE_OPTIONS);

interface CodeBinding {
  readonly attributedRef: { readonly [Key in keyof CoreSearchResourceRef]: string };
  readonly display: boolean;
  readonly target: CommerceSearchCatalogTarget;
  readonly variantRef: typeof DiscoveryCatalogVariantRefSchema.Type;
}

const displayMatchesMember = (display: boolean, visibility: string) => display === (visibility === 'display');

type EncodedCodeTarget = NonNullable<
  ReturnType<typeof decodeCodeTarget> extends Option.Option<infer T> ? T : never
>['target'];
const bindPackageTarget = (
  codeKind: string,
  target: Exclude<EncodedCodeTarget, { kind: 'VARIANT' }>,
  variantRef: CodeBinding['variantRef'],
  display: boolean,
): CodeBinding | undefined => {
  const packageDefinitionRef = target.definitionRef;
  if (packageDefinitionRef.tenantId !== variantRef.tenantId) {
    return undefined;
  }
  if (target.kind === 'PACKAGE_OPTION' && codeKind === 'sku') {
    return {
      attributedRef: packageDefinitionRef,
      display,
      target: { kind: 'package_option', packageDefinitionRef, variantRef } as const,
      variantRef,
    };
  }
  return target.kind === 'PACKAGE_LEVEL' && codeKind === 'gtin'
    ? {
        attributedRef: packageDefinitionRef,
        display,
        target: { kind: 'package_level', packageDefinitionRef } as const,
        variantRef,
      }
    : undefined;
};

export const structuredCodeTarget = (code: CoreSearchStructuredHit['codeMatches'][number]): CodeBinding | undefined => {
  const [visibility, tenantId, moduleId, resourceType, resourceId, ...rest] = code.member?.split('/') ?? [];
  const member = decodeMember({ moduleId, resourceId, resourceType, tenantId });
  const encoded = decodeCodeTarget(code.target);
  if (
    rest.length !== 0 ||
    (visibility !== 'display' && visibility !== 'internal') ||
    Option.isNone(member) ||
    Option.isNone(encoded)
  ) {
    return undefined;
  }
  const variantRef = member.value;
  const { display, target } = encoded.value;
  if ((display && visibility !== 'display') || (code.state === 'historical' && (!display || code.kind !== 'sku'))) {
    return undefined;
  }
  if (target.kind === 'VARIANT') {
    return catalogSearchRefKey(target.variantRef) === catalogSearchRefKey(variantRef) &&
      displayMatchesMember(display, visibility)
      ? { attributedRef: variantRef, display, target: { kind: 'variant', variantRef } as const, variantRef }
      : undefined;
  }
  return bindPackageTarget(code.kind, target, variantRef, display);
};

export interface VerifiedCodeTarget {
  readonly display: boolean;
  readonly evidence: RetrievalEvidence;
  readonly target: CommerceSearchCatalogTarget;
}

export type DiscoveryEvidenceHit = MergedRetrievalHit & { readonly codeTargets: readonly VerifiedCodeTarget[] };

const codeEvidence = (
  hit: CoreSearchStructuredHit,
  { basis, coherentSubject }: StructuredSourceWitness,
  match: Extract<StructuredSourceWitness['match'], { kind: 'code' }>,
): RetrievalEvidence | undefined => {
  const { ref } = hit.document;
  const { attributedRef, code } = match;
  const binding = structuredCodeTarget(code);
  if (
    binding === undefined ||
    binding.variantRef.tenantId !== ref.tenantId ||
    discoveryRefKey(binding.attributedRef) !== discoveryRefKey(attributedRef) ||
    (discoveryRefKey(coherentSubject) !== discoveryRefKey(ref) &&
      discoveryRefKey(coherentSubject) !== discoveryRefKey(binding.variantRef)) ||
    !hit.codeMatches.some((actual) => coreSearchStableJson(actual) === coreSearchStableJson(code))
  ) {
    return undefined;
  }
  if (code.kind === 'sku' && code.state === 'historical') {
    return { attributedRef, basis, kind: HISTORICAL_CODE, locator: entity };
  }
  if (code.state === 'current' && (code.kind === 'sku' || code.kind === 'gtin')) {
    return { attributedRef, basis, codeKind: code.kind, kind: CURRENT_EXACT_CODE, locator: entity };
  }
  return undefined;
};

export const structuredMatchEvidence = (
  hit: CoreSearchStructuredHit,
  witness: StructuredSourceWitness,
  slots: readonly string[],
): RetrievalEvidence | undefined => {
  const { basis, coherentSubject, documentRevision, match, productRef } = witness;
  const { ref, sourceRevision } = hit.document;
  if (
    sourceRevision !== documentRevision ||
    discoveryRefKey(ref) !== discoveryRefKey(productRef) ||
    coherentSubject.tenantId !== ref.tenantId ||
    basis.ref.tenantId !== ref.tenantId
  ) {
    return undefined;
  }
  if (match.kind === lexical) {
    const slot = hit.slots?.[match.slot];
    const id = slots[match.slot];
    if (slot === undefined || id === undefined || !slot.roles.includes(match.role)) {
      return undefined;
    }
    const exactTitle = hit.tier === 'exact_title' && basis.field === 'PRODUCT_TITLE';
    const mechanism = exactTitle ? EXACT_PUBLIC_TITLE : slot.mechanism;
    return { basis, kind: lexical, locator: entity, mechanism, slots: [id] };
  }
  return codeEvidence(hit, witness, match);
};

/** Matching a source does not itself permit revealing it. */
export interface PublicMatchGrant {
  readonly evidence: RetrievalEvidence;
  readonly productRef: CoreSearchResourceRef;
  readonly productRevision: string;
  readonly target?: CommerceSearchCatalogTarget;
}

const isPublicField = Schema.is(MatchReasonFieldKindSchema);
const decodeTarget = Schema.decodeUnknownOption(CommerceSearchCatalogTargetSchema, QUERY_PARSE_OPTIONS);

const publicTarget = (
  hit: DiscoveryEvidenceHit,
  evidence: RetrievalEvidence,
  target: PublicMatchGrant['target'],
): Option.Option<CommerceSearchCatalogTarget> => {
  const decoded = decodeTarget(target);
  if (Option.isNone(decoded)) {
    return Option.none();
  }
  const { value } = decoded;
  if (evidence.kind === CURRENT_EXACT_CODE || evidence.kind === HISTORICAL_CODE) {
    const matching = hit.codeTargets.filter(
      (entry) => coreSearchStableJson(entry.evidence) === coreSearchStableJson(evidence),
    );
    return matching.length > 0 &&
      matching.every((entry) => entry.display && coreSearchStableJson(entry.target) === coreSearchStableJson(value))
      ? Option.some(value)
      : Option.none();
  }
  return value.kind === 'product' && discoveryRefKey(value.productRef) === discoveryRefKey(hit.ref)
    ? Option.some(value)
    : Option.none();
};

/** Only expressly granted public fields and supported locators are copied. */
export const toPublicMatchEvidence = (hit: DiscoveryEvidenceHit, grants: readonly PublicMatchGrant[]) => {
  const allowed = new Map(
    grants.flatMap((grant) =>
      grant.productRevision === hit.revision && discoveryRefKey(grant.productRef) === discoveryRefKey(hit.ref)
        ? [[coreSearchStableJson(grant.evidence), grant] as const]
        : [],
    ),
  );
  const entries = hit.evidence.flatMap((evidence) => {
    const { basis, kind, locator } = evidence;
    const grant = allowed.get(coreSearchStableJson(evidence));
    if (
      grant === undefined ||
      basis.origin === 'ocr' ||
      basis.ref.tenantId !== hit.ref.tenantId ||
      (locator.kind !== entity.kind && locator.kind !== 'text-span')
    ) {
      return [];
    }
    const target = publicTarget(hit, evidence, grant.target);
    const entry = {
      locale: basis.locale,
      locator:
        locator.kind === entity.kind
          ? entity
          : {
              kind: locator.kind,
              length: locator.length,
              offsetUnit: locator.offsetUnit,
              start: locator.start,
            },
      origin: basis.origin,
      reason: kind === lexical ? evidence.mechanism : kind,
      revision: basis.revision,
      sourceRef: {
        moduleId: basis.ref.moduleId,
        resourceId: basis.ref.resourceId,
        resourceType: basis.ref.resourceType,
        tenantId: basis.ref.tenantId,
      },
      use: basis.use,
    };
    const reason = Match.value(evidence).pipe(
      Match.discriminatorsExhaustive('kind')({
        [CURRENT_EXACT_CODE]: ({ codeKind }) => ({ ...entry, codeKind }),
        [HISTORICAL_CODE]: () => ({ ...entry, codeKind: 'sku' }),
        lexical: () => (isPublicField(basis.field) ? { ...entry, field: basis.field } : entry),
        semantic: () => entry,
        visual: () => entry,
      }),
    );
    return [Option.isNone(target) ? reason : { ...reason, target: target.value }];
  });
  const [first, ...rest] = new Map(entries.map((entry) => [coreSearchStableJson(entry), entry])).values();
  return first === undefined
    ? ({ kind: 'no-explanation' } as const)
    : ({ entries: [first, ...rest], kind: 'explained' } as const);
};
