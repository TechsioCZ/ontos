/** Image owners may share a request process, but each must authenticate as itself. */
export const IMAGE_OWNERS = ['catalog', 'content', 'merchandise'] as const;
export type ImageOwner = (typeof IMAGE_OWNERS)[number];
export const IMAGE_CREDENTIALS = [
  'CORE_MEDIA_IMAGE_S3_ACCESS_KEY_ID',
  'CORE_MEDIA_IMAGE_S3_SECRET_ACCESS_KEY',
] as const;

export const imageCredentialKey = (name: string, owner?: ImageOwner) =>
  owner !== undefined && IMAGE_CREDENTIALS.some((key) => key === name)
    ? name.replace('CORE_MEDIA_IMAGE_S3_', `CORE_MEDIA_IMAGE_S3_${owner.toUpperCase()}_`)
    : name;
