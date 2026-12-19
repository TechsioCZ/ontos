/*
 * The mark of the database a public not found was read from (#1737). A deployment's public base URL is only a statement:
 * an address of another environment answers the same not found for a key it never held. The mark lets the withdrawal
 * proof tell the two apart. It names the database by its cluster, its own identity and the identity of the target table
 * and is hashed with the digest of the asked key, so it is the same for an unknown and a withdrawn address, tells a
 * caller nothing it sent not already, and differs for every key. A physical copy of the whole cluster gives the same
 * mark.
 */

/** The response header of a public not found that carries the mark. */
export const ORIGIN_MARK_HEADER = 'ontos-publication-origin';

/** The mark as SQL over an expression of the key's SHA-256 digest, so the path and its proof compute one thing. */
export const originMarkSql = (keyDigest: string): string =>
  `encode(sha256(convert_to(concat_ws(':', 'ontos.channel-publication.origin/v1',
    (SELECT system_identifier FROM pg_catalog.pg_control_system()),
    (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database()),
    'channel_publication.publication_target'::regclass::oid,
    encode(${keyDigest}, 'hex')), 'UTF8')), 'hex')`;
