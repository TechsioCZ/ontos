import { admitCoreSearchStaffRegistration } from '@app/core-runtime/search/foundation/contracts';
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
    const updatedAt = new Date('2026-12-09T10:00:00.000Z');
    const shown = { display: true, match: true };
    const project = {
      lifecycleState: 'active' as const,
      name: 'Šroubováky 2027',
      parentProjectId: null,
      prefix: 'SRB',
      projectId: '6f9619ff-8b86-4011-b42d-00c04fc964ff',
      updatedAt,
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
      version: String(updatedAt.getTime()),
    });
    expect(projectStaffIndexEntry({ ...project, shortText: null }).fields.shortText).toBeUndefined();
  });
});
