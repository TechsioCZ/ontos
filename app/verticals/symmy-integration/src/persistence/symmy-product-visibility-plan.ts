import type { SymmyEshopScopes } from '../../shared/domain/symmy-product-visibility.ts';

export const setSourceProductVisibilityOperation = {
  entrypointKey: 'commerce.assortment.set-source-product-visibility',
  moduleId: 'commerce.assortment',
  schemaVersion: '1',
} as const;

export interface SymmyProductVisibilityInput {
  /** The e-shops the route configures; none when it configures none. */
  readonly eshops: SymmyEshopScopes;
  /** The company that sells in the configured e-shops. */
  readonly legalEntityId: string | undefined;
  readonly parent: { readonly effectKey: string; readonly itemKey: string };
  /** The source that owns the rules this writes. */
  readonly sourceRef: string;
  /** The e-shops of the row; absent leaves the product's visibility alone. */
  readonly visibleIn: readonly string[] | undefined;
}

/**
 * The one visibility effect of a product, which states every configured e-shop at once, and whether the row names an
 * e-shop that cannot be applied: one the route does not configure, or any when the route has no company. No effect
 * when the row leaves visibility alone or there is no configured e-shop to state.
 */
export const symmyProductVisibilityPlan = ({
  eshops,
  legalEntityId,
  parent,
  sourceRef,
  visibleIn,
}: SymmyProductVisibilityInput) => {
  if (visibleIn === undefined) {
    return { effects: [], unsupported: false };
  }
  const listed = new Set<string>(visibleIn);
  const configured = new Set<string>(eshops.map(({ code }) => code));
  const unconfigured = visibleIn.some((code) => !configured.has(code));
  if (legalEntityId === undefined || eshops.length === 0) {
    // Configured e-shops without a company to sell in them cannot take the statement at all.
    return { effects: [], unsupported: unconfigured || eshops.length > 0 };
  }
  const scopes = eshops.map(({ code, ...scope }) => ({ ...scope, offered: listed.has(code) }));
  return {
    effects: [
      {
        dependsOn: [parent],
        effectKey: 'product-visibility',
        intent: { _tag: 'AssortmentProductVisibility', parent, scopes, sourceRef },
        operation: setSourceProductVisibilityOperation,
      },
    ],
    unsupported: unconfigured,
  };
};
