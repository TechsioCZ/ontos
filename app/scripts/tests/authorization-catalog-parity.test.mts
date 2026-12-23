import { readFileSync } from 'node:fs';
import path from 'node:path';

import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { installedModuleKeysOf } from '../../packages/core-runtime/src/install/installation-runtime.ts';
import { STAGE_MODULE_KEY } from '../../packages/core-runtime/src/install/stage-context-bootstrap.ts';
import { ApplicationReleaseIntentSchema } from '../application-release-intent.mts';
import {
  AUTHORIZATION_CATALOG_ARTIFACT_PATH,
  AccessCatalogArtifactSchema,
} from '../authorization-catalog-artifact.mts';

/*
 * The shipped catalog artifact is derived from every source of the repository, so it declares more than one
 * release serves. This pins how it differs from the Composition the release intent approves and from what a
 * stage bootstrap installs (`authorization:catalog:artifact:check` separately holds it to the sources). A
 * change on either side fails here and has to be classified. The live published Composition is not in the
 * repository and is not compared.
 */

const appRoot = path.resolve(import.meta.dirname, '../..');
const read = (file: string): string => readFileSync(path.join(appRoot, file), 'utf-8');

const artifact = Schema.decodeUnknownSync(Schema.fromJsonString(AccessCatalogArtifactSchema))(
  read(AUTHORIZATION_CATALOG_ARTIFACT_PATH),
);
const intent = Schema.decodeUnknownSync(Schema.fromJsonString(ApplicationReleaseIntentSchema))(
  read('topology/application-release-intent.json'),
);
const declaredModules: ReadonlySet<string> = new Set(artifact.modules.map(({ moduleId }) => moduleId));
const composedModules = intent.modules.map(
  ({ appId }) => /@ontos-module-id (?<id>\S+)/u.exec(read(`verticals/${appId}/vertical.manifest.ts`))?.groups?.['id'],
);

const SHELL_MODULE = 'shell-super-app';
/**
 * Built in the repository and left out of the release intent. They reach no stage release, which takes only
 * the installed modules.
 */
const DECLARED_OUTSIDE_THE_COMPOSITION = [
  'commerce.availability',
  'commerce.cart',
  'commerce.content',
  'commerce.delivery',
  'commerce.order',
  'commerce.promotion',
  'commerce.search',
  'communications.core',
  'payment.core',
];

it.effect('declares every module of the approved Composition and of a stage installation', () =>
  Effect.sync(() => {
    expect(composedModules.filter((moduleId) => moduleId === undefined || !declaredModules.has(moduleId))).toEqual([]);
    const installed = installedModuleKeysOf([STAGE_MODULE_KEY], artifact.modules);
    expect(installed.filter((moduleId) => !declaredModules.has(moduleId))).toEqual([]);
    expect(composedModules).toContain(STAGE_MODULE_KEY);
  }),
);

it.effect('differs from the approved Composition only by the reviewed modules', () =>
  Effect.sync(() => {
    const outside = [...declaredModules].filter(
      (moduleId) => !composedModules.includes(moduleId) && !moduleId.startsWith('core.') && moduleId !== SHELL_MODULE,
    );
    expect(outside.toSorted()).toEqual(DECLARED_OUTSIDE_THE_COMPOSITION);
  }),
);

it.effect('declares only administrative surfaces for the Shell, which no release has to grant', () =>
  Effect.sync(() => {
    // The Shell is a mandatory slot of every Composition and is never installed as a Tenant module. Its
    // declarations are admitted by the structural administration path, not by role cells.
    const shell = artifact.modules.filter(({ moduleId }) => moduleId === SHELL_MODULE);
    expect(
      new Set(shell.flatMap(({ descriptors }) => descriptors.map(({ accessDeclaration }) => accessDeclaration.kind))),
    ).toEqual(new Set(['admin']));
  }),
);
