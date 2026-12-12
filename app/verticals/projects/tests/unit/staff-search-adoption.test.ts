import { Effect, Schema } from 'effect';
import { CoreSearchStaffWriter } from '@app/core-runtime/search/foundation/staff-writer';
import { upsertProjectStaffIndexEntry } from '../../src/search/project.staff-index.ts';
import { readProjectRead } from '../../src/api/read-project.read.ts';
import {
  CoreSearchStaffEntryWriteSchema,
  admitCoreSearchStaffRegistration,
} from '@app/core-runtime/search/foundation/contracts';
import { projectOntosStaffSearchRegistrations } from '@app/core-runtime/modules/manifest';
import { describe, expect, it } from 'effect-rstest';
import { listProjectsRead } from '../../src/api/list-projects.read.ts';
import { projectStaffIndexEntry } from '../../src/services/project-staff-index.service.ts';
import { projectsManifest } from '../../vertical.manifest.ts';

/*
 * OntOS Search adoption of Projects (F-3, F-4, F-8), from the registrations exactly as the deployment
 * contract publishes them. A Project is a Tenant record without a Legal Entity, listed under the staff
 * LIST read `projects.core.project.list` (`legalEntityScope: 'optional'`), so the unit is indexed under it.
 */

const registrations = projectOntosStaffSearchRegistrations(projectsManifest) ?? [];

describe('Projects OntOS Search adoption', () => {
  it('registers every resource type Projects declares, the Project once, written by Projects', () => {
    expect(registrations.map(({ unit }) => unit.resourceType)).toEqual(
      projectsManifest.publicSurface.resourceTypes.map(({ key }) => key),
    );
    expect(registrations.map(({ unit }) => unit)).toEqual([
      { moduleId: 'projects.core', resourceType: 'projects.project', writerModuleKey: 'projects.core' },
    ]);
  });

  it('indexes the Project under its governed staff LIST read', () => {
    expect(listProjectsRead.descriptor.accessKind).toBe('list');
    expect(registrations.map(({ declaration }) => declaration.legalEntityScope)).toEqual([
      listProjectsRead.descriptor.legalEntityScope,
    ]);
    expect(registrations.map(({ listRead }) => listRead?.readKey)).toEqual(['projects.core.api.list-projects']);
    expect(registrations.map(({ listRead }) => listRead?.accessDeclaration.key)).toEqual([
      'projects.core.project.list',
    ]);
    expect(registrations.map(admitCoreSearchStaffRegistration)).toEqual([{ kind: 'indexed' }]);
  });

  it('indexes what the Project list shows, versioned by the last change', () => {
    const shown = { display: true, match: true };
    const project = {
      lifecycleState: 'active' as const,
      name: 'Šroubováky 2027',
      parentProjectId: null,
      prefix: 'SRB',
      projectId: '6f9619ff-8b86-4011-b42d-00c04fc964ff',
      revision: 7n,
    };
    expect(projectStaffIndexEntry({ ...project, shortText: 'Nový sortiment' })).toStrictEqual({
      fields: {
        name: { grants: shown, value: 'Šroubováky 2027' },
        prefix: [{ grants: shown, value: 'SRB' }],
        shortText: { grants: shown, value: 'Nový sortiment' },
      },
      listAccess: { recordKey: project.projectId },
      resourceId: project.projectId,
      title: 'Šroubováky 2027',
      version: '7',
    });
    const next = projectStaffIndexEntry({ ...project, revision: 8n, shortText: null });
    expect(next.fields.shortText).toBeUndefined();
    expect(next.version).toBe('8');
  });
});

const scope = {
  authContextRef: 'staff-search-project-test',
  authMethod: 'session',
  correlationId: 'staff-search-project-test',
  principalId: '20000000-0000-4000-8000-000000000001',
  tenantId: '10000000-0000-4000-8000-000000000001',
} as const;

it.effect('projects a bounded display title and keeps even a very long name searchable', () =>
  Effect.gen(function* longProjectName() {
    const name = `${'Project '.repeat(2100)}needle at the end`;
    const grants = { display: true, match: true };
    yield* upsertProjectStaffIndexEntry(
      {
        fields: { name: { grants, value: name }, prefix: [] },
        listAccess: { recordKey: scope.principalId },
        resourceId: scope.principalId,
        title: name,
        version: '1',
      },
      scope,
    ).pipe(
      Effect.provideService(CoreSearchStaffWriter, {
        alias: () => Effect.die('no staff alias is written here'),
        changeEpoch: () => Effect.die('Unexpected epoch change'),
        write: (input) =>
          Effect.sync(() => {
            expect(Schema.is(CoreSearchStaffEntryWriteSchema)(input)).toBe(true);
            if (input.kind !== 'upsert') {
              throw new Error('Expected upsert');
            }
            expect(input.title).toBe(`${'Project '.repeat(37).trimEnd()}…`);
            expect(input.structured.fields.map(({ text }) => text).join('')).toBe(name);
            return { applied: true };
          }),
      }),
    );
  }),
);

it('binds Project detail to the same entrypoint and access declaration as its governed owner read', () => {
  expect(projectsManifest.publicSurface.shellContributions.resourceDetails).toEqual([
    expect.objectContaining({
      accessDeclaration: readProjectRead.descriptor.accessDeclaration,
      apiKey: 'projects.core.read-project',
      entrypoint: readProjectRead.descriptor.entrypoint,
      resourceType: 'projects.project',
    }),
  ]);
});
