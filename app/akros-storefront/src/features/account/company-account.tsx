"use client";

import { Option, Schema } from "effect";
import { useState } from "react";
import type { SubmitEvent } from "react";
import { Button } from "@techsio/ui-kit/atoms/button";
import { FormCheckbox } from "@techsio/ui-kit/molecules/form-checkbox";
import { FormInput } from "@/components/form-controls";
import { CheckoutSelect } from "@/features/checkout/checkout-select";
import { AccountPanel } from "@/features/account/account-content";
import { CustomerAddressBook } from "@/features/account/customer-address-book";
import type { CustomerAddressBookInitial } from "@/features/account/customer-address-book";
import { marketRequestHeaders } from "@/ontos/market-locale";
import { useDictionary } from "@/ontos/market-context";
import {
  CompanyAccessListSchema,
  CompanyInvitationDeliverySchema,
  CompanyInvitationSchema,
  GRANTABLE_COMPANY_PERMISSIONS,
  companyInvitationCommandInput,
} from "@/ontos/company-account-model";
import type {
  CompanyAccessCommand,
  CompanyAccessGrant,
  CompanyInvitation,
  CompanyInvitationCommand,
  CompanyInvitationDelivery,
  CompanyProfile,
  CompanyScope,
  CompanySummary,
  GrantableCompanyPermission,
} from "@/ontos/company-account-model";

export type CompanyGrantsInitial =
  | { readonly grants: readonly CompanyAccessGrant[]; readonly state: "ready" }
  | { readonly state: "forbidden" }
  | { readonly state: "unavailable" };

interface CreatedInvitation {
  readonly delivery: CompanyInvitationDelivery | undefined;
  readonly invitation: CompanyInvitation;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const isUuid = (value: string) => UUID.test(value);
const grantable = new Set<string>(GRANTABLE_COMPANY_PERMISSIONS);
const isGrantablePermission = (value: string): value is GrantableCompanyPermission =>
  grantable.has(value);
const isCompanyScope = (value: string): value is CompanyScope =>
  value === "COUNTERPARTY" || value === "STOREFRONT";

const decodeMessage = Schema.decodeUnknownOption(Schema.Struct({ message: Schema.String }));
const decodeGrants = Schema.decodeUnknownOption(CompanyAccessListSchema);
const decodeInvitationResult = Schema.decodeUnknownOption(
  Schema.Struct({
    delivery: Schema.optionalKey(CompanyInvitationDeliverySchema),
    invitation: Schema.optionalKey(CompanyInvitationSchema),
    outcome: Schema.optionalKey(Schema.String),
  }),
);

const readMessage = async (response: Response): Promise<string | null> => {
  const raw: unknown = await response.json().catch(() => null);
  const decoded = decodeMessage(raw);
  return Option.isSome(decoded) && decoded.value.message !== "" ? decoded.value.message : null;
};

const defaultExpiry = () => {
  const date = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
  return date.toISOString().slice(0, 16);
};

const CompanyAccessPanel = ({
  company,
  initial,
}: {
  readonly company: CompanySummary;
  readonly initial: CompanyGrantsInitial;
}) => {
  const copy = useDictionary().account.company;
  const [state, setState] = useState<CompanyGrantsInitial>(initial);
  const [pending, setPending] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [principalId, setPrincipalId] = useState("");
  const [permission, setPermission] = useState<GrantableCompanyPermission>(
    GRANTABLE_COMPANY_PERMISSIONS[0],
  );
  const [scope, setScope] = useState<CompanyScope>("COUNTERPARTY");
  const canManage = company.permissions.includes("counterparty.access.manage");

  const refresh = async () => {
    const response = await fetch(
      `/api/ontos/account/company/access?counterpartyId=${encodeURIComponent(company.counterpartyId)}`,
      { cache: "no-store", headers: marketRequestHeaders(), signal: AbortSignal.timeout(12_000) },
    );
    if (!response.ok) {
      setState({ state: "unavailable" });
      return false;
    }
    const raw: unknown = await response.json().catch(() => null);
    const decoded = decodeGrants(raw);
    if (Option.isNone(decoded)) {
      setState({ state: "unavailable" });
      return false;
    }
    setState({ grants: decoded.value.grants, state: "ready" });
    return true;
  };

  const command = async (body: CompanyAccessCommand, success: string, pendingKey: string) => {
    setPending(pendingKey);
    setError("");
    setMessage("");
    let nextError: string | null = null;
    let nextMessage = "";
    try {
      const response = await fetch("/api/ontos/account/company/access", {
        body: JSON.stringify({ counterpartyId: company.counterpartyId, ...body }),
        cache: "no-store",
        headers: { "content-type": "application/json", ...marketRequestHeaders() },
        method: "POST",
        signal: AbortSignal.timeout(12_000),
      });
      if (response.ok) {
        await response.body?.cancel();
        const refreshed = await refresh();
        if (refreshed) {
          nextMessage = success;
        }
      } else {
        nextError = (await readMessage(response)) ?? copy.actionFailed;
      }
    } catch {
      nextError = copy.actionFailed;
    }
    if (nextError !== null) {
      setError(nextError);
    }
    if (nextMessage !== "") {
      setMessage(nextMessage);
    }
    setPending(null);
  };

  const submitGrant = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!isUuid(principalId) || !isGrantablePermission(permission)) {
      setError(copy.invalid);
      return;
    }
    void command(
      {
        operation: "grant",
        operationId: crypto.randomUUID(),
        permission,
        principalId: principalId.trim().toLowerCase(),
        scope,
      },
      copy.saved,
      "grant",
    );
  };

  const revoke = (grant: CompanyAccessGrant) => {
    void command(
      {
        grantId: grant.grantId,
        operation: "revoke",
        operationId: crypto.randomUUID(),
      },
      copy.removed,
      `revoke:${grant.grantId}`,
    );
  };

  if (state.state === "forbidden") {
    return (
      <div data-company-access>
        <p>{copy.accessForbidden}</p>
      </div>
    );
  }
  if (state.state === "unavailable") {
    return (
      <div data-company-access>
        <p role="alert">{copy.accessUnavailable}</p>
      </div>
    );
  }

  const active = state.grants.filter((grant) => grant.state === "ACTIVE");
  const revoked = state.grants.filter((grant) => grant.state === "REVOKED");
  const grouped = new Map<string, CompanyAccessGrant[]>();
  for (const grant of active) {
    const list = grouped.get(grant.principalId);
    if (list === undefined) {
      grouped.set(grant.principalId, [grant]);
    } else {
      list.push(grant);
    }
  }
  const disabled = pending !== null;

  return (
    <div data-company-access>
      <p className="mb-(--dimension-24) text-(--sf-account-muted)">{copy.accessDescription}</p>
      {!canManage && <p className="mb-(--dimension-16)">{copy.accessReadOnly}</p>}
      {message !== "" && <output className="mb-(--dimension-16) block">{message}</output>}
      {error !== "" && (
        <p className="mb-(--dimension-16)" role="alert">
          {error}
        </p>
      )}
      {active.length === 0 && <p>{copy.noGrants}</p>}
      {grouped.size > 0 && (
        <div className="grid gap-(--dimension-16)">
          <h3>{copy.activeGrants}</h3>
          {[...grouped.entries()].map(([principal, grants]) => (
            <section
              className="grid gap-(--dimension-8) rounded-(--dimension-8) bg-(--sf-account-surface) p-(--dimension-16)"
              data-company-user={principal}
              key={principal}
            >
              <h4 className="font-bold">{copy.principalLabel}</h4>
              <code className="wrap-anywhere">{principal}</code>
              <ul className="grid gap-(--dimension-8)">
                {grants.map((grant) => (
                  <li
                    className="flex flex-wrap items-center justify-between gap-(--dimension-8)"
                    data-company-grant={grant.grantId}
                    key={grant.grantId}
                  >
                    <span>
                      {copy.permissionLabel(grant.permission)} · {copy.scope[grant.scope]}
                    </span>
                    {canManage && (
                      <Button
                        appearance="outline"
                        disabled={disabled}
                        onClick={() => revoke(grant)}
                        severity="secondary"
                        size="sm"
                        type="button"
                      >
                        {copy.revokeAction}
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}
      {revoked.length > 0 && (
        <details className="mt-(--dimension-16)">
          <summary>{copy.revokedGrants}</summary>
          <ul className="mt-(--dimension-8) grid gap-(--dimension-8)">
            {revoked.map((grant) => (
              <li key={grant.grantId}>
                <code className="wrap-anywhere">{grant.principalId}</code> ·{" "}
                {copy.permissionLabel(grant.permission)} · {copy.scope[grant.scope]}
              </li>
            ))}
          </ul>
        </details>
      )}
      {canManage && (
        <form className="mt-(--dimension-24) grid gap-(--dimension-16)" onSubmit={submitGrant}>
          <h3>{copy.grantTitle}</h3>
          <FormInput
            autoComplete="off"
            disabled={disabled}
            id="company-grant-principal"
            label={copy.principalIdLabel}
            onChange={(event) => setPrincipalId(event.target.value)}
            value={principalId}
          />
          <CheckoutSelect
            id="company-grant-permission"
            items={GRANTABLE_COMPANY_PERMISSIONS.map((code) => ({
              label: copy.permissionLabel(code),
              value: code,
            }))}
            label={copy.permissionLabelTitle}
            onChange={(value) => {
              if (isGrantablePermission(value)) {
                setPermission(value);
              }
            }}
            value={permission}
          />
          <CheckoutSelect
            id="company-grant-scope"
            items={[
              { label: copy.scope.COUNTERPARTY, value: "COUNTERPARTY" },
              { label: copy.scope.STOREFRONT, value: "STOREFRONT" },
            ]}
            label={copy.scopeLabel}
            onChange={(value) => {
              if (isCompanyScope(value)) {
                setScope(value);
              }
            }}
            value={scope}
          />
          <div>
            <Button
              disabled={disabled}
              isLoading={disabled}
              severity="primary"
              size="sm"
              type="submit"
            >
              {copy.grantAction}
            </Button>
          </div>
        </form>
      )}
    </div>
  );
};

const CompanyInvitationsPanel = ({ company }: { readonly company: CompanySummary }) => {
  const copy = useDictionary().account.company;
  const [contactPointId, setContactPointId] = useState("");
  const [contactPointRevision, setContactPointRevision] = useState("1");
  const [expiresAt, setExpiresAt] = useState(defaultExpiry);
  const [permissions, setPermissions] = useState<readonly GrantableCompanyPermission[]>([
    "counterparty.profile.read",
  ]);
  const [scope, setScope] = useState<CompanyScope>("COUNTERPARTY");
  const [created, setCreated] = useState<readonly CreatedInvitation[]>([]);
  const [pending, setPending] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const disabled = pending !== null;

  const togglePermission = (permission: GrantableCompanyPermission, checked: boolean) => {
    setPermissions((current) =>
      checked
        ? [...new Set([...current, permission])]
        : current.filter((entry) => entry !== permission),
    );
  };

  const send = async (
    body: CompanyInvitationCommand,
    success: string,
    pendingKey: string,
    revokedInvitationId?: string,
  ) => {
    setPending(pendingKey);
    setError("");
    setMessage("");
    let nextError: string | null = null;
    let nextMessage = "";
    try {
      const response = await fetch("/api/ontos/account/company/invitations", {
        body: JSON.stringify({ counterpartyId: company.counterpartyId, ...body }),
        cache: "no-store",
        headers: { "content-type": "application/json", ...marketRequestHeaders() },
        method: "POST",
        signal: AbortSignal.timeout(20_000),
      });
      if (response.ok) {
        const raw: unknown = await response.json().catch(() => null);
        const decoded = decodeInvitationResult(raw);
        if (Option.isNone(decoded)) {
          nextError = copy.invitationFailed;
        } else {
          const result = decoded.value;
          if (result.outcome === "REVOKED") {
            if (revokedInvitationId !== undefined) {
              setCreated((current) =>
                current.map((entry) =>
                  entry.invitation.invitationId === revokedInvitationId
                    ? { ...entry, invitation: { ...entry.invitation, state: "REVOKED" } }
                    : entry,
                ),
              );
            }
            nextMessage = success;
          } else if (result.invitation === undefined) {
            nextError = copy.invitationFailed;
          } else {
            const { invitation } = result;
            setCreated((current) => {
              const next = current.filter(
                (entry) => entry.invitation.invitationId !== invitation.invitationId,
              );
              return [...next, { delivery: result.delivery, invitation }];
            });
            if (result.outcome === "ALREADY_PENDING") {
              nextMessage = copy.invitationAlreadyPending;
            } else if (result.outcome === "ALREADY_SENT") {
              nextMessage = copy.invitationResent;
            } else {
              nextMessage = success;
            }
          }
        }
      } else {
        nextError = (await readMessage(response)) ?? copy.invitationFailed;
      }
    } catch {
      nextError = copy.invitationFailed;
    }
    if (nextError !== null) {
      setError(nextError);
    }
    if (nextMessage !== "") {
      setMessage(nextMessage);
    }
    setPending(null);
  };

  const submitCreate = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const revision = Number(contactPointRevision);
    const expires = new Date(expiresAt);
    const command = companyInvitationCommandInput({
      contactPointId: contactPointId.trim(),
      contactPointRevision: revision,
      expiresAt: expires.toISOString(),
      operation: "create",
      operationId: crypto.randomUUID(),
      permissions: [...permissions],
      scope,
    });
    if (
      command === null ||
      Number.isNaN(expires.getTime()) ||
      expires.getTime() <= Date.now() ||
      expires.getTime() > Date.now() + 7 * 24 * 60 * 60 * 1000
    ) {
      setError(copy.invitationInvalid);
      return;
    }
    void send({ ...command }, copy.invitationCreated, "invitation:create");
  };

  const resend = (entry: CreatedInvitation) => {
    const command: CompanyInvitationCommand = {
      invitationId: entry.invitation.invitationId,
      operation: "resend",
      operationId: crypto.randomUUID(),
      revision: entry.invitation.revision,
      scope: entry.invitation.scope,
    };
    void send(command, copy.invitationResent, `invitation:${entry.invitation.invitationId}:resend`);
  };

  const revoke = (entry: CreatedInvitation) => {
    const command: CompanyInvitationCommand = {
      invitationId: entry.invitation.invitationId,
      operation: "revoke",
      operationId: crypto.randomUUID(),
      revision: entry.invitation.revision,
      scope: entry.invitation.scope,
    };
    void send(
      command,
      copy.invitationRevoked,
      `invitation:${entry.invitation.invitationId}:revoke`,
      entry.invitation.invitationId,
    );
  };

  return (
    <div data-company-invitations>
      <p className="mb-(--dimension-16) text-(--sf-account-muted)">{copy.invitationsDescription}</p>
      <p className="mb-(--dimension-24) text-(--sf-account-muted)">{copy.invitationsNotice}</p>
      {message !== "" && <output className="mb-(--dimension-16) block">{message}</output>}
      {error !== "" && (
        <p className="mb-(--dimension-16)" role="alert">
          {error}
        </p>
      )}
      {created.length > 0 && (
        <ul className="mb-(--dimension-24) grid gap-(--dimension-12)">
          {created.map((entry) => (
            <li
              className="grid gap-(--dimension-8) rounded-(--dimension-8) bg-(--sf-account-surface) p-(--dimension-16)"
              data-company-invitation={entry.invitation.invitationId}
              key={entry.invitation.invitationId}
            >
              <code className="wrap-anywhere">{entry.invitation.invitationId}</code>
              <p>
                {copy.invitationStateLabel(entry.invitation.state)} ·{" "}
                {copy.scope[entry.invitation.scope]} ·{" "}
                {entry.delivery === undefined ? "" : copy.deliveryStateLabel(entry.delivery.state)}
              </p>
              <p>
                {entry.invitation.permissions
                  .map((permission) => copy.permissionLabel(permission))
                  .join(", ")}
              </p>
              {entry.invitation.state === "PENDING" && (
                <div className="flex flex-wrap gap-(--dimension-8)">
                  <Button
                    appearance="outline"
                    disabled={disabled}
                    onClick={() => resend(entry)}
                    severity="secondary"
                    size="sm"
                    type="button"
                  >
                    {copy.resendAction}
                  </Button>
                  <Button
                    disabled={disabled}
                    onClick={() => revoke(entry)}
                    severity="secondary"
                    size="sm"
                    type="button"
                  >
                    {copy.revokeInvitationAction}
                  </Button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      <form className="grid gap-(--dimension-16)" onSubmit={submitCreate}>
        <h3>{copy.invitationCreateTitle}</h3>
        <FormInput
          autoComplete="off"
          disabled={disabled}
          id="company-invitation-contact-point"
          label={copy.contactPointLabel}
          onChange={(event) => setContactPointId(event.target.value)}
          value={contactPointId}
        />
        <FormInput
          disabled={disabled}
          id="company-invitation-contact-revision"
          inputMode="numeric"
          label={copy.contactPointRevisionLabel}
          min={1}
          onChange={(event) => setContactPointRevision(event.target.value)}
          type="number"
          value={contactPointRevision}
        />
        <FormInput
          disabled={disabled}
          id="company-invitation-expires"
          label={copy.expiresAtLabel}
          onChange={(event) => setExpiresAt(event.target.value)}
          type="datetime-local"
          value={expiresAt}
        />
        <CheckoutSelect
          id="company-invitation-scope"
          items={[
            { label: copy.scope.COUNTERPARTY, value: "COUNTERPARTY" },
            { label: copy.scope.STOREFRONT, value: "STOREFRONT" },
          ]}
          label={copy.scopeLabel}
          onChange={(value) => {
            if (isCompanyScope(value)) {
              setScope(value);
            }
          }}
          value={scope}
        />
        <fieldset>
          <legend className="mb-(--dimension-8) font-bold">
            {copy.invitationPermissionsLabel}
          </legend>
          <div className="grid gap-(--dimension-8)">
            {GRANTABLE_COMPANY_PERMISSIONS.map((code) => (
              <FormCheckbox
                checked={permissions.includes(code)}
                disabled={disabled}
                id={`company-invitation-permission-${code}`}
                key={code}
                label={copy.permissionLabel(code)}
                onCheckedChange={(checked) => togglePermission(code, checked)}
                size="sm"
              />
            ))}
          </div>
        </fieldset>
        <div>
          <Button
            disabled={disabled}
            isLoading={disabled}
            severity="primary"
            size="sm"
            type="submit"
          >
            {copy.invitationAction}
          </Button>
        </div>
      </form>
    </div>
  );
};

export const CompanyAccount = ({
  addressBook,
  company,
  grants,
  profile,
}: {
  readonly addressBook:
    | { readonly initial: CustomerAddressBookInitial }
    | { readonly state: "forbidden" };
  readonly company: CompanySummary;
  readonly grants: CompanyGrantsInitial;
  readonly profile: CompanyProfile | null;
}) => {
  const {
    account: { company: copy },
    auth,
  } = useDictionary();
  const canUseAddresses = company.permissions.includes("counterparty.address_book.use");
  const canManageAddresses = company.permissions.includes("counterparty.address_book.manage");
  const canManageInvitations = company.permissions.includes("counterparty.access.manage");

  return (
    <div
      className="grid gap-(--dimension-32)"
      data-company-account
      key={`${company.counterpartyId}:${company.profileId}`}
    >
      <section data-company-profile>
        <h2>{copy.profileTitle}</h2>
        <dl className="mt-(--dimension-16) grid gap-(--dimension-8)">
          <div>
            <dt className="font-bold">{copy.companyLabel}</dt>
            <dd className="wrap-anywhere">{company.name}</dd>
          </div>
          {company.companyId !== undefined && (
            <div>
              <dt className="font-bold">{auth.ico}</dt>
              <dd>{company.companyId}</dd>
            </div>
          )}
          <div>
            <dt className="font-bold">{copy.yourPermissions}</dt>
            <dd>
              <ul className="mt-(--dimension-8) flex flex-wrap gap-(--dimension-8)">
                {company.permissions.map((permission) => (
                  <li
                    className="rounded-(--dimension-4) bg-(--sf-account-surface) px-(--dimension-8) py-(--dimension-4)"
                    key={permission}
                  >
                    {copy.permissionLabel(permission)}
                  </li>
                ))}
              </ul>
            </dd>
          </div>
        </dl>
        {profile === null ? (
          <p className="mt-(--dimension-16)" role="alert">
            {copy.profileUnavailable}
          </p>
        ) : (
          <dl className="mt-(--dimension-16) grid gap-(--dimension-8)">
            <div>
              <dt className="font-bold">{copy.stateLabel}</dt>
              <dd data-company-profile-state={profile.state}>{copy.state[profile.state]}</dd>
            </div>
            <div>
              <dt className="font-bold">{copy.completenessLabel}</dt>
              <dd>{copy.completeness[profile.completeness]}</dd>
            </div>
          </dl>
        )}
      </section>
      <AccountPanel title={copy.addressesTitle}>
        {"state" in addressBook ? (
          <p>{copy.addressesForbidden}</p>
        ) : (
          <>
            <p className="mb-(--dimension-16) text-(--sf-account-muted)">
              {copy.addressesDescription}
            </p>
            {canUseAddresses && !canManageAddresses && (
              <p className="mb-(--dimension-16)">{copy.addressManageForbidden}</p>
            )}
            <CustomerAddressBook
              endpoint="/api/ontos/account/company/address-book"
              heading={copy.addressesTitle}
              headingId="company-address-book-heading"
              hideHeading
              initial={addressBook.initial}
              manage={canManageAddresses}
              requestContext={{ counterpartyId: company.counterpartyId }}
            />
          </>
        )}
      </AccountPanel>
      <AccountPanel title={copy.accessTitle}>
        <CompanyAccessPanel company={company} initial={grants} key={grants.state} />
      </AccountPanel>
      {canManageInvitations && (
        <AccountPanel title={copy.invitationsTitle}>
          <CompanyInvitationsPanel company={company} />
        </AccountPanel>
      )}
    </div>
  );
};
