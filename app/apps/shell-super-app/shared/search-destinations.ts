import type { OntosSearchResult } from './browser-api.ts';

/** The one record type the Shell's owner detail gateway reads. */
export const projectDetailDestination = {
  apiKey: 'projects.core.read-project',
  appId: 'projects',
  moduleId: 'projects.core',
  resourceType: 'projects.project',
} as const;

export const hasSearchDestination = ({ moduleId, resourceType }: OntosSearchResult['ref']): boolean =>
  moduleId === projectDetailDestination.moduleId && resourceType === projectDetailDestination.resourceType;
