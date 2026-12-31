import type { ChildProcess } from 'effect/process';
import {
  IMAGE_CREDENTIALS,
  IMAGE_OWNERS,
  imageCredentialKey,
} from '../../packages/core-runtime/src/media/image-credentials.ts';
import { SHELL_ID } from './hosted-units.mts';

type Secrets = Readonly<Record<string, Readonly<Record<string, string>>>>;

/** Each request owner supplies a separate pair in its own bundle. Never merge credentials by name or inherit a
 * supervisor's credentials through extendEnv. A shard can host multiple owners; route only the pairs it needs. */
export const imageCredentialEnvironment = (served: readonly string[], secrets: Secrets) => {
  const environment: NonNullable<ChildProcess.CommandOptions['env']> = {};
  const requestOwners = new Set(served);
  const roles = [...IMAGE_OWNERS, SHELL_ID] as const;
  // Shell settings can live only in its bundle, invisible to the request processes. Reject an ambiguous location here too.
  const documents = secrets[SHELL_ID]?.['CORE_MEDIA_S3_BUCKET']?.trim();
  const reusedBucket =
    documents !== undefined &&
    roles.some((role) => secrets[role]?.['CORE_MEDIA_IMAGE_S3_BUCKET']?.trim() === documents);
  for (const role of roles) {
    const source = secrets[role];
    const distinct =
      !reusedBucket &&
      requestOwners.has(role) &&
      IMAGE_CREDENTIALS.every((key) => {
        const value = source?.[key]?.trim();
        return (
          value !== undefined &&
          value !== '' &&
          value !== secrets[SHELL_ID]?.[key.replace('_IMAGE_', '_')]?.trim() &&
          roles.every((other) => other === role || value !== secrets[other]?.[key]?.trim())
        );
      });
    for (const key of IMAGE_CREDENTIALS) {
      environment[imageCredentialKey(key, role === SHELL_ID ? undefined : role)] = distinct ? source?.[key] : undefined;
    }
  }
  return environment;
};
