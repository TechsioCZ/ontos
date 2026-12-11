/**
 * Assortment's owner-published SQL read function (approved contract category, DATABASE_TRUST_BOUNDARIES
 * "Owner-published read functions"): `assortment.decision_set_generation() RETURNS text`, STABLE, SECURITY DEFINER,
 * executable by `ontos_runtime`, for the session Tenant. It exposes only the committed decision-set generation, which
 * every Assortment material fact write advances and which a Guest coverage seal records as its policy epoch. Null when
 * the Tenant has no fence row.
 */
export const ASSORTMENT_DECISION_SET_GENERATION_FUNCTION = '"assortment"."decision_set_generation"';
