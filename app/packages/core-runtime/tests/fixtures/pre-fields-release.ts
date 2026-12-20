/*
 * A release as the build before releases carried `fields` published it. Its digest, identifier and entries
 * are that build's own compiler output (commit 53af74368d) over these declarations; do not regenerate them
 * with a current compiler.
 */
const MODULE_KEY = 'core.identity';
const READ_KEY = 'core.identity.legal-entity.read';
const GROUP_KEY = 'core.identity.legal-entity.personal.read';

const readPlacement = { group: 'identity', level: 'basic' } as const;
const groupPlacement = { group: 'identity', level: 'extended' } as const;

export const PRE_FIELDS_DECLARATIONS = [
  {
    descriptors: [
      {
        accessDeclaration: {
          key: READ_KEY,
          kind: 'read',
          modes: ['run'],
          placement: readPlacement,
          risk: 'sensitive',
          selectors: [],
        },
        accessFieldGroups: [
          {
            fieldClass: 'personal_data',
            fields: ['legalName'],
            key: GROUP_KEY,
            kind: 'field_read',
            modes: ['run'],
            placement: groupPlacement,
            risk: 'sensitive',
            selectors: [],
          },
        ],
        entrypoint: {
          access: 'read',
          authorization: { kind: 'protected' },
          entrypointKey: 'core.identity.api.legal-entity-detail',
          moduleKey: MODULE_KEY,
          role: 'api',
          scope: 'system',
        },
      },
    ],
    moduleId: MODULE_KEY,
  },
] as const;

export const PRE_FIELDS_RELEASE = {
  digest: '7e839f19dddafb092d52cf34b1d8c53d99e0782e1127715568581599bee9ec26',
  entries: [
    {
      fieldClass: 'personal_data',
      key: GROUP_KEY,
      kind: 'field_read',
      modes: ['run'],
      moduleKey: MODULE_KEY,
      parentKey: READ_KEY,
      placement: groupPlacement,
      risk: 'sensitive',
      selectors: [],
    },
    {
      key: READ_KEY,
      kind: 'read',
      modes: ['run'],
      moduleKey: MODULE_KEY,
      placement: readPlacement,
      risk: 'sensitive',
      selectors: [],
    },
  ],
  id: 'c97b06d2-b274-87b9-bc4a-2771ccb0da8b',
} as const;

/**
 * The same declarations as the demo trunk's release activation published them once it retired capabilities and
 * before releases carried `fields`: that build's own compiler output (commit e370ba99fc,
 * `buildDeploymentCatalogRelease`) with one retirement. Its digest covers the retirement; do not regenerate it with a
 * current compiler.
 */
export const PRE_FIELDS_RETIRING_RELEASE = {
  digest: 'c02b42b9358a1b359419dd30baf78e4c3e6ce50881e365dc0510526ab946e87b',
  entries: PRE_FIELDS_RELEASE.entries,
  id: '68854b86-a08f-8963-af28-bb3e119a590d',
  retired: [
    {
      key: 'core.identity.legal-entity.archive',
      moduleKey: MODULE_KEY,
      reason: 'Legal entities are no longer archived from the Shell.',
      retiredIn: 'demo/sales-crm f36521f84d',
    },
  ],
} as const;
