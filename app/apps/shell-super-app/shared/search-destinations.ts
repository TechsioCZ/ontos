import type { OntosSearchResult } from './browser-api.ts';

/** Only record types with a production Shell detail adapter get an opening affordance. */
export const projectDetailDestination = {
  apiKey: 'projects.core.read-project',
  appId: 'projects',
  moduleId: 'projects.core',
  resourceType: 'projects.project',
} as const;

export const hasSearchDestination = ({ moduleId, resourceType }: OntosSearchResult['ref']): boolean =>
  moduleId === projectDetailDestination.moduleId && resourceType === projectDetailDestination.resourceType;
