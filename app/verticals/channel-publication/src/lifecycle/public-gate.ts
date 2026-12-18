import { carriesCredential } from '../eligibility/credential-text.ts';
import { publicDocumentLeaks } from '../eligibility/public-allowlist.ts';
import type { DocumentRules, PublicLeak } from '../eligibility/public-allowlist.ts';
import { isSupportedOutput } from '../domain/outputs.ts';

/*
 * The last check before a candidate is stored (#1725, #1734): the finished bytes of every artifact are read back with
 * the strict reader of the public allowlist, whatever the builder says it wrote. A builder's own tests prove its own
 * output; this gate proves what is about to be issued, and a defect or a new field in any builder cannot reach the
 * public path without the allowlist having listed it. Bytes that are not UTF-8 are a finding like markup that cannot be read.
 */

/** The decoder keeps a byte order mark, so the gate can refuse it: the document starts with its declaration or its root. */
const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** What the gate needs to know of the target: the output the allowlist applies to and, for a sitemap, its one host. */
export interface GateTarget {
  readonly output: string;
  readonly siteHost: string | null;
}

interface GateArtifact {
  readonly bytes: Uint8Array;
  readonly kind: 'FEED' | 'SITEMAP_INDEX' | 'SITEMAP_PART';
  readonly name?: string;
}

/** A leak and the name of the artifact it was found in. */
export interface GateLeak extends PublicLeak {
  readonly artifact?: string;
}

const NOT_WELL_FORMED: PublicLeak = { kind: 'DOCUMENT_NOT_WELL_FORMED', name: 'bytes' };

const textOf = (bytes: Uint8Array): string | undefined => {
  try {
    return strictUtf8.decode(bytes);
  } catch {
    return undefined;
  }
};

/** The addresses the builder says it wrote: the pages or offers of the documents, and a sitemap's own part addresses. */
export interface GateAddresses {
  readonly listedAddresses: readonly string[];
  readonly partAddresses?: readonly string[];
}

/**
 * Every way the artifacts break the allowlist of the target's output; empty is the only admissible result. A part of a
 * sitemap lists addresses of the target's own host only, so that host is the page host of a part. The index lists the
 * parts at the public path of the parts, which is not a page of the site, so it has none.
 *
 * Whatever the host, an address has to be one the builder says it wrote (#1725): a part and a feed may carry only the
 * listed pages or offers, and an index only the part addresses. An address on the right host that no owner listed (a
 * hidden alias) is `ADDRESS_NOT_APPROVED`. A builder that states no address approves none, so its documents fail.
 */
export const publicLeaksOf = (
  target: GateTarget,
  artifacts: readonly GateArtifact[],
  addresses: GateAddresses,
): readonly GateLeak[] => {
  const { output, siteHost } = target;
  if (!isSupportedOutput(output)) {
    return [{ kind: 'DOCUMENT_NOT_WELL_FORMED', name: 'output' }];
  }
  const listed = new Set(addresses.listedAddresses);
  const parts = new Set(addresses.partAddresses);
  const rulesOf = (kind: GateArtifact['kind']): DocumentRules => {
    if (kind === 'SITEMAP_INDEX') {
      return { approvedAddresses: parts };
    }
    return kind === 'SITEMAP_PART' && siteHost !== null
      ? { approvedAddresses: listed, pageHosts: [siteHost] }
      : { approvedAddresses: listed };
  };
  return artifacts.flatMap(({ bytes, kind, name }) => {
    const document = textOf(bytes);
    const found =
      document === undefined || document.startsWith('\uFEFF')
        ? [NOT_WELL_FORMED]
        : publicDocumentLeaks(output, document, rulesOf(kind));
    return name === undefined ? found : found.map((leak) => ({ ...leak, artifact: name }));
  });
};

/** Where one finding sits. It names the document, the element and the item, never the refused value. */
export interface GateFinding {
  readonly artifact?: string;
  readonly element: string;
  readonly item?: number;
  readonly key?: string;
  readonly kind: string;
  readonly refusal?: string;
}

/** The finding while it is being made: a field is added only when the leak has it. */
type DraftFinding = { -readonly [Key in keyof GateFinding]: GateFinding[Key] };

/** The most findings a record names; the counts per kind say how many there are in all. */
const MAX_FINDINGS = 20;
const KEY_MAX_LENGTH = 300;
/** A path segment holding a long unbroken run can be an access token of a shape no pattern knows. */
const OPAQUE_RUN = /\w{24,}/u;

const decodedSegment = (segment: string): string => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
};

/** An address as a key: origin and path only, and nothing when the path could be what carries the credential. */
const addressKeyOf = (address: string): string | undefined => {
  if (!URL.canParse(address)) {
    return undefined;
  }
  const { origin, pathname } = new URL(address);
  const secret = pathname
    .split('/')
    .map(decodedSegment)
    .some((segment) => carriesCredential(segment) || OPAQUE_RUN.test(segment));
  return secret ? undefined : `${origin}${pathname}`;
};

/** What names the item of a finding: the recipient's item id, else the item's address, never a credential. */
const itemKeyOf = ({ item, refusal }: PublicLeak): string | undefined => {
  if (item?.id !== undefined && item.id !== '' && !carriesCredential(item.id)) {
    return item.id;
  }
  return item?.address === undefined || refusal === 'CREDENTIAL_IN_PATH' ? undefined : addressKeyOf(item.address);
};

/**
 * Where each of the first findings sits, for the operator who has to find the item: the artifact, the element, the
 * number of the item in its document and its key. The refused value itself is never part of it.
 */
export const gateFindingsOf = (leaks: readonly GateLeak[]): readonly GateFinding[] =>
  leaks.slice(0, MAX_FINDINGS).map((leak) => {
    const { artifact, item, kind, name, refusal } = leak;
    const finding: DraftFinding = { element: name.slice(0, 100), kind };
    if (artifact !== undefined) {
      finding.artifact = artifact;
    }
    if (item !== undefined) {
      finding.item = item.ordinal;
    }
    const key = itemKeyOf(leak);
    if (key !== undefined) {
      finding.key = key.slice(0, KEY_MAX_LENGTH);
    }
    if (refusal !== undefined) {
      finding.refusal = refusal;
    }
    return finding;
  });
