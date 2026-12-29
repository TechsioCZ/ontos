import { Schema } from 'effect';
import {
  ProjectUuidSchema,
  ProjectNameSchema,
  ProjectShortTextSchema,
  ProjectPrefixInputSchema,
} from '../domain/project.ts';

export { ProjectSchema as CreateProjectResultSchema } from '../domain/project.ts';
export const CreateProjectPayloadSchema = Schema.Struct({
  name: ProjectNameSchema,
  ownerPrincipalId: ProjectUuidSchema,
  parentProjectId: ProjectUuidSchema.pipe(Schema.OptionFromNullOr, Schema.optionalKey),
  prefix: ProjectPrefixInputSchema,
  shortText: ProjectShortTextSchema.pipe(Schema.OptionFromNullOr, Schema.optionalKey),
});
export type CreateProjectPayload = typeof CreateProjectPayloadSchema.Type;
