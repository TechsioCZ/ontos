import { StorefrontHeldCounterpartyPermissionSchema } from "@app/commerce-storefront-api-contracts/counterparty-access-grant";
import { Option, Schema } from "effect";

export const COMPANY_PERMISSIONS = [
  "counterparty.profile.read",
  "counterparty.purchase.prepare",
  "counterparty.purchase.submit",
  "counterparty.approval.decide",
  "counterparty.approval.request.manage",
  "counterparty.access.read",
  "counterparty.access.manage",
  "counterparty.settings.price_group.manage",
  "counterparty.settings.payment_terms.manage",
  "counterparty.address_book.use",
  "counterparty.address_book.manage",
  "counterparty.history.read_own",
  "counterparty.history.read_all",
  "counterparty.purchase_limit.manage",
  "counterparty.approval_hierarchy.manage",
] as const;

/** The permissions a customer may grant in this storefront; permissions of undelivered steps stay out. */
export const GRANTABLE_COMPANY_PERMISSIONS = [
  "counterparty.profile.read",
  "counterparty.purchase.prepare",
  "counterparty.approval.request.manage",
  "counterparty.access.read",
  "counterparty.access.manage",
  "counterparty.settings.price_group.manage",
  "counterparty.settings.payment_terms.manage",
  "counterparty.address_book.use",
  "counterparty.address_book.manage",
  "counterparty.history.read_own",
  "counterparty.purchase_limit.manage",
] as const;

export const CompanyPermissionSchema = Schema.Literals(COMPANY_PERMISSIONS);
export type CompanyPermission = typeof CompanyPermissionSchema.Type;
export const GrantableCompanyPermissionSchema = Schema.Literals(GRANTABLE_COMPANY_PERMISSIONS);
export type GrantableCompanyPermission = typeof GrantableCompanyPermissionSchema.Type;

export const CompanyScopeSchema = Schema.Literals(["COUNTERPARTY", "STOREFRONT"]);
export type CompanyScope = typeof CompanyScopeSchema.Type;
export type CompanyState = "ACTIVE" | "SUSPENDED" | "ARCHIVED";

/** Commerce also reports cart access to its holder; it is not an assignable company grant. */
export type HeldCompanyPermission = typeof StorefrontHeldCounterpartyPermissionSchema.Type;
export const isHeldCompanyPermission = Schema.is(StorefrontHeldCounterpartyPermissionSchema);
/** The signed-in buyer's company as their account page shows it. */
export interface CompanySummary {
  readonly companyId?: string;
  readonly counterpartyId: string;
  readonly name: string;
  readonly permissions: readonly HeldCompanyPermission[];
  readonly profileId: string;
}

export const CompanyProfileSchema = Schema.Struct({
  completeness: Schema.Literals(["FULL", "PARTIAL"]),
  counterpartyId: Schema.String.check(Schema.isUUID()),
  profileId: Schema.String.check(Schema.isUUID()),
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  state: Schema.Literals(["ACTIVE", "SUSPENDED", "ARCHIVED"]),
  unavailableSections: Schema.Array(
    Schema.Literals(["PROFILE", "PARTY_IDENTITY", "AUTHORIZATION", "COMMERCE_SETTINGS"]),
  ),
});
export type CompanyProfile = typeof CompanyProfileSchema.Type;

export const CompanyAccessGrantSchema = Schema.Struct({
  grantId: Schema.String.check(Schema.isUUID()),
  permission: CompanyPermissionSchema,
  principalId: Schema.String.check(Schema.isUUID()),
  scope: CompanyScopeSchema,
  state: Schema.Literals(["ACTIVE", "REVOKED"]),
});
export type CompanyAccessGrant = typeof CompanyAccessGrantSchema.Type;

export const CompanyAccessListSchema = Schema.Struct({
  grants: Schema.Array(CompanyAccessGrantSchema),
});
export type CompanyAccessList = typeof CompanyAccessListSchema.Type;

const operationId = Schema.String.check(Schema.isUUID());
const grantPermission = GrantableCompanyPermissionSchema;

export const CompanyGrantCommandSchema = Schema.Struct({
  operation: Schema.Literal("grant"),
  operationId,
  permission: grantPermission,
  principalId: Schema.String.check(Schema.isUUID()),
  scope: CompanyScopeSchema,
});
export type CompanyGrantCommand = typeof CompanyGrantCommandSchema.Type;

export const CompanyRevokeCommandSchema = Schema.Struct({
  grantId: Schema.String.check(Schema.isUUID()),
  operation: Schema.Literal("revoke"),
  operationId,
});
export type CompanyRevokeCommand = typeof CompanyRevokeCommandSchema.Type;

export const CompanyAccessCommandSchema = Schema.Union([
  CompanyGrantCommandSchema,
  CompanyRevokeCommandSchema,
]);
export type CompanyAccessCommand = typeof CompanyAccessCommandSchema.Type;

const grantPermissions = Schema.Array(grantPermission).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(15),
  Schema.makeFilter((permissions) =>
    new Set(permissions).size === permissions.length
      ? undefined
      : "Invitation permissions must be unique",
  ),
);

export const CompanyInvitationSchema = Schema.Struct({
  createdAt: Schema.String,
  expiresAt: Schema.String,
  invitationId: Schema.String.check(Schema.isUUID()),
  permissions: Schema.Array(CompanyPermissionSchema),
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  scope: CompanyScopeSchema,
  state: Schema.Literals(["PENDING", "CLAIMING", "CLAIMED", "REVOKED", "EXPIRED"]),
});
export type CompanyInvitation = typeof CompanyInvitationSchema.Type;
export type CompanyInvitationState = CompanyInvitation["state"];

export const CompanyInvitationDeliverySchema = Schema.Struct({
  observedAt: Schema.optionalKey(Schema.String),
  state: Schema.Literals([
    "NOT_OBSERVED",
    "NOT_SUBMITTED",
    "PENDING",
    "PROVIDER_ACCEPTED",
    "NOT_SENT",
    "FAILED",
    "UNCERTAIN",
    "UNKNOWN",
  ]),
});
export type CompanyInvitationDelivery = typeof CompanyInvitationDeliverySchema.Type;
export type CompanyInvitationDeliveryState = CompanyInvitationDelivery["state"];

export const CompanyInvitationCreateCommandSchema = Schema.Struct({
  contactPointId: Schema.String.check(Schema.isUUID()),
  contactPointRevision: Schema.Int.check(Schema.isBetween({ maximum: 999_999_999, minimum: 1 })),
  expiresAt: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  operation: Schema.Literal("create"),
  operationId,
  permissions: grantPermissions,
  scope: CompanyScopeSchema,
});
export type CompanyInvitationCreateCommand = typeof CompanyInvitationCreateCommandSchema.Type;

export const CompanyInvitationActionCommandSchema = Schema.Struct({
  invitationId: Schema.String.check(Schema.isUUID()),
  operation: Schema.Literals(["resend", "revoke"]),
  operationId,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  scope: CompanyScopeSchema,
});
export type CompanyInvitationActionCommand = typeof CompanyInvitationActionCommandSchema.Type;

export const CompanyInvitationCommandSchema = Schema.Union([
  CompanyInvitationCreateCommandSchema,
  CompanyInvitationActionCommandSchema,
]);
export type CompanyInvitationCommand = typeof CompanyInvitationCommandSchema.Type;

export const CompanyInvitationResultSchema = Schema.Struct({
  delivery: Schema.optionalKey(CompanyInvitationDeliverySchema),
  invitation: Schema.optionalKey(CompanyInvitationSchema),
  outcome: Schema.String,
});
export type CompanyInvitationResult = typeof CompanyInvitationResultSchema.Type;

const decodeCommand = Schema.decodeUnknownOption(CompanyAccessCommandSchema);
export const companyAccessCommandInput = (value: Schema.Json): CompanyAccessCommand | null =>
  Option.getOrNull(decodeCommand(value));

const decodeInvitationCommand = Schema.decodeUnknownOption(CompanyInvitationCommandSchema);
export const companyInvitationCommandInput = (
  value: Schema.Json,
): CompanyInvitationCommand | null => Option.getOrNull(decodeInvitationCommand(value));
