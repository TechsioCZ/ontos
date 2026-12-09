import { admitCoreSearchStaffUnit, CoreSearchStaffUnitSchema } from '@app/core-runtime/search/foundation/contracts';
import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { readProjectRead } from '../../src/api/read-project.read.ts';
import { projectStaffIndexUnit } from '../../src/search/project.staff-index.ts';
import { projectsManifest } from '../../vertical.manifest.ts';

/*
 * OntOS Search adoption of Projects (F-3, F-4, F-8). A Project is a Tenant record without a Legal
 * Entity, read under `projects.core.project.read` with `legalEntityScope: 'optional'`. The unit is
 * indexed with that company scope: its entries name no Legal Entity and are visible to a caller the
 * read admits tenant-wide, row by record key.
 */

/** The staff search registrations, read strictly as Core declares one unit. */
const StaffSearchRegistrationsSchema = Schema.Array(
  Schema.Struct({
    declaration: Schema.Struct({
      dimensions: Schema.Array(Schema.String),
      exactLookup: Schema.Boolean,
      fieldGrantsInexpressible: Schema.Boolean,
      legalEntityScope: Schema.Literals(['forbidden', 'optional', 'required']),
      searchable: Schema.Boolean,
    }),
    fields: Schema.Struct({
      body: Schema.Array(Schema.String),
      identifiers: Schema.Array(Schema.String),
      secondary: Schema.Array(Schema.String),
      title: Schema.String,
    }),
    unit: CoreSearchStaffUnitSchema,
  }),
);

/** The registration slot as the installed module contract carries it; every other key belongs to the manifest. */
const contractRegistrations = Schema.decodeUnknownSync(Schema.Struct({ staffSearch: Schema.Unknown }))(
  projectsManifest.publicSurface,
).staffSearch;
const registrations = Schema.decodeUnknownSync(StaffSearchRegistrationsSchema, { onExcessProperty: 'error' })(
  contractRegistrations,
);

describe('Projects OntOS Search adoption', () => {
  it('registers every resource type Projects declares, the Project once, written by Projects', () => {
    expect(registrations.map(({ unit }) => unit.resourceType)).toEqual(
      projectsManifest.publicSurface.resourceTypes.map(({ key }) => key),
    );
    expect(registrations.map(({ unit }) => unit)).toEqual([projectStaffIndexUnit]);
  });

  it('indexes the Project with the company scope of its governed read', () => {
    expect(registrations.map(({ declaration }) => declaration.legalEntityScope)).toEqual([
      readProjectRead.descriptor.legalEntityScope,
    ]);
    expect(registrations.map(({ declaration }) => admitCoreSearchStaffUnit(declaration))).toEqual([
      { kind: 'indexed' },
    ]);
    expect(registrations.map(({ fields }) => fields)).toEqual([
      { body: [], identifiers: ['prefix'], secondary: ['short-text'], title: 'name' },
    ]);
  });

  it('keeps the real Project resource identity through the serialized module contract', () => {
    expect(Schema.encodeSync(StaffSearchRegistrationsSchema)(registrations)).toStrictEqual(contractRegistrations);
  });
});
