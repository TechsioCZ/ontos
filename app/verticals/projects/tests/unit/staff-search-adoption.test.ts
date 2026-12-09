import { admitCoreSearchStaffRegistration } from '@app/core-runtime/search/foundation/contracts';
import { projectOntosStaffSearchRegistrations } from '@app/core-runtime/modules/manifest';
import { describe, expect, it } from 'effect-rstest';
import { readProjectRead } from '../../src/api/read-project.read.ts';
import { projectsManifest } from '../../vertical.manifest.ts';

/*
 * OntOS Search adoption of Projects (F-3, F-4, F-8), from the registrations exactly as the deployment
 * contract publishes them. A Project is a Tenant record without a Legal Entity, read under
 * `projects.core.project.read` with `legalEntityScope: 'optional'`. That read is a detail read, and no
 * governed LIST read of Projects exists, so the unit binds none and is exact lookup only.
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

  it('keeps the Project exact lookup only: it binds no governed LIST read', () => {
    expect(registrations.map(({ declaration }) => declaration.legalEntityScope)).toEqual([
      readProjectRead.descriptor.legalEntityScope,
    ]);
    expect(readProjectRead.descriptor.accessKind).toBe('detail');
    expect(registrations.map(({ listRead }) => listRead)).toEqual([undefined]);
    expect(registrations.map(admitCoreSearchStaffRegistration)).toEqual([
      { kind: 'exact-lookup-only', reason: 'the unit binds no governed list read' },
    ]);
  });
});
