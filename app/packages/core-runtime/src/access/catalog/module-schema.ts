import { Schema } from 'effect';

import {
  AccessActorSchema,
  AccessDeclarationSchema,
  AccessFieldGroupSchema,
} from '../../authorization/access-declaration.ts';
import { ModuleKeySchema } from '../ids.ts';
import { ModuleEntrypointSchema } from '../../modules/module-entrypoint.ts';

/*
 * The shape of the declaration set an installation run compiles a release from (O69). A stage or local
 * bootstrap receives the declarations of the composition as data — the repository catalog scan hands them
 * over as `unknown` — and decodes them here before Core touches them, so a scanner that drifts from the
 * descriptor contract fails the bootstrap instead of publishing a smaller release.
 *
 * The entrypoint and the declaration schemas are the same ones `defineAction`, `defineRead` and the
 * catalog collector use, so a decoded module is a module Core would have accepted from source.
 */
export const AccessCatalogDescriptorSchema = Schema.Struct({
  accessDeclaration: AccessDeclarationSchema,
  accessFieldGroups: AccessFieldGroupSchema.pipe(Schema.Array, Schema.optionalKey),
  entrypoint: ModuleEntrypointSchema,
});
export type AccessCatalogDescriptorInput = typeof AccessCatalogDescriptorSchema.Type;

/** One module of the running composition: its key and the descriptors it declares. */
export const AccessCatalogModuleSchema = Schema.Struct({
  descriptors: Schema.Array(AccessCatalogDescriptorSchema),
  moduleId: ModuleKeySchema,
  /**
   * Written by a build whose manifest contract makes every staff Search field gate name its field (#2251 C1).
   * Declarations retained from an earlier build lack it, so a release says nothing about their aliases.
   */
  searchAliasesRecorded: Schema.optionalKey(Schema.Literal(true)),
});
export type AccessCatalogModuleInput = typeof AccessCatalogModuleSchema.Type;

/** The composition an installation run serves, as the process root hands it over. */
export const AccessCatalogModulesSchema = Schema.Array(AccessCatalogModuleSchema);

/**
 * The module caller a descriptor pins (D5): core's own `accessActor` fields, so a hand-edited artifact with an
 * empty, repeated or malformed caller list is refused. Core's descriptor decoder would strip `actor`, so the
 * artifact decodes with this schema instead.
 */
const ArtifactActorSchema = Schema.Struct({
  callers: AccessActorSchema.fields.callers,
  subject: AccessActorSchema.fields.subject,
  subjectWorkloads: AccessActorSchema.fields.subjectWorkloads,
});

export const AccessCatalogArtifactDescriptorSchema = Schema.Struct({
  ...AccessCatalogDescriptorSchema.fields,
  actor: Schema.optionalKey(ArtifactActorSchema),
});
export type AccessCatalogArtifactDescriptor = typeof AccessCatalogArtifactDescriptorSchema.Type;

export const AccessCatalogArtifactModulesSchema = Schema.Array(
  Schema.Struct({
    ...AccessCatalogModuleSchema.fields,
    descriptors: Schema.Array(AccessCatalogArtifactDescriptorSchema),
  }),
);
export type AccessCatalogArtifactModule = (typeof AccessCatalogArtifactModulesSchema.Type)[number];
