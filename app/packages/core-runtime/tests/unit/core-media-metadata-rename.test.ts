import { Effect, Option, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { ModuleKeySchema, RecordKeySchema } from '../../src/access/ids.ts';
import type { AccessPrincipalKind, AccessPrincipalKinds } from '../../src/access/enforcement/actor.ts';
import type { GateInput } from '../../src/access/enforcement/contract.ts';
import { makeAccessDecisionService } from '../../src/access/enforcement/service.ts';
import { assetMetadataRead, renameDisplayFilenameAction } from '../../src/index.ts';
import { isGenuineCoreOperation } from '../../src/modules/module-operation-execution.ts';
import { RenameDisplayFilenamePayloadSchema } from '../../src/media/rename-contract.ts';
import type { OperationalScope } from '../../src/operations/context.ts';
import { at, cell, makeAuthority, makeCheck, person, tenant } from './access-decision-support.ts';

/*
 * The two capabilities of lane d20-05, as registered: the metadata read and the display-name rename. Each is its
 * own declaration; neither implies the other, the upload capabilities or the (later) download. What the real
 * access seam answers for each principal kind is asserted here with the scripted decision port; the
 * SpiceDB-backed matrix belongs to d20-08.
 */

const uid = (value: number) => `00000000-0000-4000-8000-${value.toString().padStart(12, '0')}`;
const now = at('2026-11-19T12:00:00Z');
const mediaAssetId = uid(40);

const scopeFor = (principalId: string, authMethod: 'api_key' | 'session'): OperationalScope => {
  const trusted = Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: uid(70),
    authContextRef: `core-media-${authMethod}`,
    authMethod,
    principalId,
    tenantId: tenant,
  });
  return { ...trusted, correlationId: 'core-media-metadata-rename' };
};

it('serves metadata as a Core detail read with metadata-only evidence', () => {
  const { descriptor } = assetMetadataRead;
  expect(isGenuineCoreOperation(assetMetadataRead)).toBe(true);
  expect(descriptor.readKey).toBe('core.media.api.asset-metadata');
  expect(descriptor.entrypoint.entrypointKey).toBe(descriptor.readKey);
  expect(descriptor.accessKind).toBe('detail');
  expect(descriptor.evidencePolicy.captureMode).toBe('metadata_only');
  expect(descriptor.policies).toEqual([]);
  expect(descriptor.accessFieldGroups).toBeUndefined();
});

it('renames through an idempotent Core Action without emitting events or capturing filenames', () => {
  const { descriptor } = renameDisplayFilenameAction;
  expect(isGenuineCoreOperation(renameDisplayFilenameAction)).toBe(true);
  expect(descriptor.actionKey).toBe('core.media.rename-display-filename');
  expect(descriptor.entrypoint.entrypointKey).toBe(descriptor.actionKey);
  expect(descriptor.idempotency).toBe('required');
  expect(descriptor.policies).toEqual([]);
  expect(descriptor.domainEvents).toEqual({});
  expect(descriptor.accessEvidencePolicy.captureMode).toBe('metadata_only');
  expect(Object.isFrozen(descriptor)).toBe(true);
});

it('accepts a safe display name and only the asset ref and the name in the rename payload', () => {
  expect(Object.keys(RenameDisplayFilenamePayloadSchema.fields).toSorted()).toEqual([
    'displayFilename',
    'mediaAssetRef',
  ]);
  const decode = Schema.decodeUnknownResult(RenameDisplayFilenamePayloadSchema);
  const ref = {
    moduleId: 'core.media',
    resourceId: mediaAssetId,
    resourceType: 'core.media.asset',
    tenantId: tenant,
  };
  // Two assets may share a name, so a repeated, an accented and a spaced name are all fine.
  for (const name of ['manual.pdf', 'Příručka 2026 (v2).pdf', ' padded .txt']) {
    expect(Result.isSuccess(decode({ displayFilename: name, mediaAssetRef: ref }))).toBe(true);
  }
  for (const unsafe of [
    '',
    '   ',
    'a/b.pdf',
    String.raw`a\b.pdf`,
    '..',
    '.',
    'bad\u0000name',
    'line\nbreak',
    'rtl\u202Etxt.exe',
  ]) {
    expect(Result.isFailure(decode({ displayFilename: unsafe, mediaAssetRef: ref }))).toBe(true);
  }
  for (const codePoint of [0x00_ad, 0x03_4f, 0x18_0e, 0x20_60, 0x20_64, 0x20_6a, 0x20_6f, 0xff_f9, 0xff_fb]) {
    const displayFilename = `na${String.fromCodePoint(codePoint)}me.pdf`;
    expect(Result.isFailure(decode({ displayFilename, mediaAssetRef: ref }))).toBe(true);
  }
  // No other field is editable through the payload: unknown keys are not part of the contract.
  const extra = decode({ displayFilename: 'x', mediaAssetRef: ref, mimeType: 'text/plain', originalFilename: 'o' });
  expect(Result.isSuccess(extra) && Object.keys(extra.success).toSorted()).toEqual([
    'displayFilename',
    'mediaAssetRef',
  ]);
});

it('answers the rename with the ref and the new name only', () => {
  expect(Object.keys(renameDisplayFilenameAction.descriptor.resultSchema.fields).toSorted()).toEqual([
    'displayFilename',
    'mediaAssetRef',
  ]);
});

const harness = (options: {
  readonly capability?: string;
  readonly kind: AccessPrincipalKind;
  readonly workloads?: readonly string[];
}) => {
  const authoritySpec = {
    cells: options.capability === undefined ? [] : [cell({ capability: options.capability })],
  };
  const authority = makeAuthority(authoritySpec);
  const check = makeCheck({ authority: authoritySpec });
  const kinds: AccessPrincipalKinds = { readKind: () => Effect.succeed(Option.some(options.kind)) };
  return makeAccessDecisionService({
    authorityFor: () => authority.port,
    check: check.port,
    decisionLog: { record: () => Effect.void, recordAll: () => Effect.void },
    legalEntities: { listCandidateIds: () => Effect.succeed({ legalEntityIds: [] }) },
    principalKinds: kinds,
    privacyDispatchLiveness: { read: () => Effect.succeed(false) },
    workloadBindings: {
      readWorkloadAuthority: () =>
        Effect.succeed({ activeCompanyIds: new Set(), workloadKeys: new Set(options.workloads) }),
    },
  });
};

const registrations = [assetMetadataRead, renameDisplayFilenameAction] as const;
const gateInputOf = (registration: (typeof registrations)[number], principalId: string): GateInput => ({
  carrier: registration.descriptor,
  legalEntityScope: registration.descriptor.legalEntityScope,
  now,
  scope: scopeFor(principalId, 'session'),
  target: { moduleKey: ModuleKeySchema.make('core.media'), recordKey: RecordKeySchema.make(mediaAssetId) },
});
const keyOf = (registration: (typeof registrations)[number]) => registration.descriptor.accessDeclaration?.key ?? '';

it.effect('admits a human with the capability and never without it, and keeps the two capabilities apart', () =>
  Effect.gen(function* separate() {
    for (const registration of registrations) {
      const granted = yield* harness({ capability: keyOf(registration), kind: 'human' }).decide(
        gateInputOf(registration, person),
      );
      expect(granted.outcome).toBe('ALLOWED');
      const ungranted = yield* harness({ kind: 'human' }).decide(gateInputOf(registration, person));
      expect(ungranted.outcome).toBe('DENIED');
    }
    // Reading the metadata is not renaming, and renaming is not reading the metadata.
    const readOnly = harness({ capability: keyOf(assetMetadataRead), kind: 'human' });
    expect((yield* readOnly.decide(gateInputOf(renameDisplayFilenameAction, person))).outcome).toBe('DENIED');
    const renameOnly = harness({ capability: keyOf(renameDisplayFilenameAction), kind: 'human' });
    expect((yield* renameOnly.decide(gateInputOf(assetMetadataRead, person))).outcome).toBe('DENIED');
    // The upload and confirm capabilities open neither.
    for (const upload of ['core.media.asset.upload', 'core.media.asset.confirm']) {
      const uploader = harness({ capability: upload, kind: 'human' });
      for (const registration of registrations) {
        expect((yield* uploader.decide(gateInputOf(registration, person))).outcome).toBe('DENIED');
      }
    }
  }),
);

it.effect('never admits a machine principal on its kind, origin or human capability alone', () =>
  Effect.gen(function* machines() {
    for (const registration of registrations) {
      for (const kind of ['integration', 'service', 'system'] as const) {
        const refused = yield* harness({ capability: keyOf(registration), kind }).decide(
          gateInputOf(registration, uid(80)),
        );
        expect(refused.outcome).toBe('DENIED');
      }
    }
  }),
);

it.effect('admits native machine kinds only through the separate metadata workload, never ingest or rename', () =>
  Effect.gen(function* metadataWorkload() {
    for (const kind of ['integration', 'service', 'system'] as const) {
      const metadataOnly = harness({ kind, workloads: ['core.media.own-upload-metadata'] });
      expect((yield* metadataOnly.decide(gateInputOf(assetMetadataRead, uid(80)))).outcome).toBe('ALLOWED');
      expect((yield* metadataOnly.decide(gateInputOf(renameDisplayFilenameAction, uid(80)))).outcome).toBe('DENIED');
      const ingestOnly = harness({ kind, workloads: ['core.media.ingest'] });
      expect((yield* ingestOnly.decide(gateInputOf(assetMetadataRead, uid(80)))).outcome).toBe('DENIED');
    }
  }),
);
