import { Option } from 'effect';

const shellApiMount = '/shell-super-app-api';
const releasePath = /^\/module-api\/(?<owner>[a-z][a-z0-9-]*)\/[^/?#\\]+\/(?<prefix>[a-z][a-z0-9-]*-api)$/u;

/** The owner a release path names, only when its API prefix is that owner's own. */
export const releaseOwnerOf = (pathname: string): string | undefined => {
  const groups = releasePath.exec(pathname)?.groups;
  const owner = groups?.['owner'];
  return groups?.['prefix'] === `${owner}-api` ? owner : undefined;
};

/** The issuer's release URL on a relay origin, only for the named owner and only when parsing keeps its path. */
export const releaseBaseUrl = (apiBaseUrl: string, owner: string, relayOrigin: string): Option.Option<URL> => {
  const relative = apiBaseUrl.slice(shellApiMount.length);
  if (!apiBaseUrl.startsWith(shellApiMount) || releaseOwnerOf(relative) !== owner) {
    return Option.none();
  }
  const url = new URL(relative, relayOrigin);
  return url.pathname === relative ? Option.some(url) : Option.none();
};
