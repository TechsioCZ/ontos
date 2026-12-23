// A legacy Content unit has no choice. Never derive one from a pointer or a profile fingerprint.
export const scopedGroup = `(u.group_kind = 'CATEGORIES' OR (u.channel IS NOT NULL AND u.storefront_application_id IS NOT NULL))`;
export const groupOfSlice = `(u.group_kind = 'CATEGORIES' OR (u.channel = s.channel AND u.storefront_application_id::text = lower(s.planned_from->>'storefrontApplicationId')))`;
export const registrationPattern = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
