import { CoreSearchResourceRefSchema } from '@app/core-runtime';
import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { classifyProjectionObservation, projectionSourceKey } from '../../src/projection/change/revisions.ts';
import type {
  ProjectionRevisionComparison,
  ProjectionRevisionOrder,
  ProjectionSourceBasis,
} from '../../src/projection/change/revisions.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const catalogProduct = (resourceId: string, owner: string = tenantId): ProjectionSourceBasis['ref'] =>
  Schema.decodeUnknownSync(CoreSearchResourceRefSchema)({
    moduleId: 'commerce.catalog',
    resourceId,
    resourceType: 'commerce.catalog.product',
    tenantId: owner,
  });
const productId = '33333333-3333-4333-8333-333333333333';
const productRef = catalogProduct(productId);
const otherProductRef = catalogProduct('44444444-4444-4444-8444-444444444444');
const otherTenantProductRef = catalogProduct(productId, '22222222-2222-4222-8222-222222222222');

const basis = (
  revision: string,
  meaningFingerprint: string,
  ref: ProjectionSourceBasis['ref'] = productRef,
): ProjectionSourceBasis => ({ meaningFingerprint, ref, revision });

/** The Catalog owner counter: decimal revisions order, anything else is not comparable. */
const ownerCounter: ProjectionRevisionComparison = (previous, next) => {
  const before = Number(previous.revision);
  const after = Number(next.revision);
  if (!Number.isSafeInteger(before) || !Number.isSafeInteger(after)) {
    return 'INCOMPARABLE';
  }
  if (before === after) {
    return 'SAME';
  }
  return before < after ? 'NEWER' : 'OLDER';
};

const fixed =
  (order: ProjectionRevisionOrder): ProjectionRevisionComparison =>
  () =>
    order;

describe('classifyProjectionObservation', () => {
  it('applies the first observation of a source without asking the owner for an order', () => {
    const asked: ProjectionSourceBasis[] = [];
    const recording: ProjectionRevisionComparison = (previous, next) => {
      asked.push(previous, next);
      return 'INCOMPARABLE';
    };

    expect(classifyProjectionObservation(undefined, basis('7', 'fp-a'), recording)).toBe('APPLY');
    expect(asked).toHaveLength(0);
  });

  it('applies a newer owner revision', () => {
    expect(classifyProjectionObservation(basis('7', 'fp-a'), basis('8', 'fp-b'), ownerCounter)).toBe('APPLY');
    expect(classifyProjectionObservation(basis('7', 'fp-a'), basis('8', 'fp-a'), ownerCounter)).toBe('APPLY');
  });

  it('treats an older owner revision as stale, whatever its content', () => {
    expect(classifyProjectionObservation(basis('8', 'fp-b'), basis('7', 'fp-a'), ownerCounter)).toBe('STALE');
    expect(classifyProjectionObservation(basis('8', 'fp-b'), basis('7', 'fp-b'), ownerCounter)).toBe('STALE');
  });

  it('treats an equal revision with equal content as a duplicate', () => {
    expect(classifyProjectionObservation(basis('7', 'fp-a'), basis('7', 'fp-a'), fixed('NEWER'))).toBe('DUPLICATE');
  });

  it('treats an equal revision with different content as a conflict, never as an apply', () => {
    expect(classifyProjectionObservation(basis('7', 'fp-a'), basis('7', 'fp-b'), fixed('NEWER'))).toBe('CONFLICT');
  });

  it('follows the owner when differently written revisions are the same revision', () => {
    expect(classifyProjectionObservation(basis('7', 'fp-a'), basis('07', 'fp-a'), ownerCounter)).toBe('DUPLICATE');
    expect(classifyProjectionObservation(basis('7', 'fp-a'), basis('07', 'fp-b'), ownerCounter)).toBe('CONFLICT');
  });

  it('rereads an incomparable revision and never applies it', () => {
    expect(classifyProjectionObservation(basis('7', 'fp-a'), basis('epoch-b:1', 'fp-b'), ownerCounter)).toBe('REREAD');
    expect(classifyProjectionObservation(basis('7', 'fp-a'), basis('epoch-b:1', 'fp-a'), ownerCounter)).toBe('REREAD');
  });

  it('rereads when the observations belong to different sources, even if the revision looks newer', () => {
    expect(classifyProjectionObservation(basis('7', 'fp-a'), basis('8', 'fp-b', otherProductRef), ownerCounter)).toBe(
      'REREAD',
    );
    expect(
      classifyProjectionObservation(basis('7', 'fp-a'), basis('7', 'fp-a', otherTenantProductRef), ownerCounter),
    ).toBe('REREAD');
  });
});

describe('projectionSourceKey', () => {
  it('is equal for the same owner Resource and distinct across Resource and Tenant', () => {
    expect(projectionSourceKey(catalogProduct(productId))).toBe(projectionSourceKey(productRef));
    expect(projectionSourceKey(otherProductRef)).not.toBe(projectionSourceKey(productRef));
    expect(projectionSourceKey(otherTenantProductRef)).not.toBe(projectionSourceKey(productRef));
  });
});
