"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Effect, Exit, Match, Schema } from "effect";
import { Button } from "@techsio/ui-kit/atoms/button";
import { StatusText } from "@techsio/ui-kit/atoms/status-text";
import { FormInput } from "./form-controls";
import { useToast } from "@techsio/ui-kit/molecules/toast";
import type { Dictionary } from "@/i18n";
import { CustomerProfileUpdateSchema } from "@/ontos/customer-profile";
import { customerProfileClient } from "@/ontos/customer-profile-client";
import type { CustomerProfile } from "@/ontos/customer-profile";
import { clientRuntime } from "@/ontos/client-runtime";
import { profileActionFeedback } from "./action-feedback";
import type { ProfileFeedbackState } from "./action-feedback";

const nonBlankPattern = String.raw`.*\S.*`;

const updateProfile = (fields: FormData, profile: CustomerProfile) =>
  Schema.decodeUnknownEffect(CustomerProfileUpdateSchema)({
    contactEmail: profile.contactEmail,
    displayName: fields.get("displayName"),
    phone: fields.get("phone"),
    version: profile.version,
  }).pipe(
    Effect.flatMap((payload) =>
      customerProfileClient.pipe(Effect.flatMap((api) => api.customerProfile.update({ payload }))),
    ),
    Effect.timeout("65 seconds"),
  );
type Notice = ProfileFeedbackState;
const failureNotice = (error: Effect.Error<ReturnType<typeof updateProfile>>): Notice =>
  Match.value(error).pipe(
    Match.tag("SchemaError", () => "invalid" as const),
    Match.tag("CustomerProfileInvalidProblem", () => "invalid" as const),
    Match.tag("CustomerProfileAuthenticationProblem", () => "anonymous" as const),
    Match.tag("CustomerProfileForbiddenProblem", () => "forbidden" as const),
    Match.tag("CustomerProfileConflictProblem", () => "conflict" as const),
    Match.tag("CustomerProfileUnavailableProblem", () => "unavailable" as const),
    Match.orElse(() => "unconfirmed" as const),
  );

/** The native profile owns one displayName. Do not split stored names or edit login credentials. */
export const CustomerProfileForm = ({
  dictionary: d,
  disabled = false,
  initialDraft,
  onDraftChange,
  onReload,
  profile,
}: {
  dictionary: Dictionary;
  disabled?: boolean;
  initialDraft?: Pick<CustomerProfile, "displayName" | "phone"> | null;
  onDraftChange?: (field: "displayName" | "phone", value: string) => void;
  onReload?: () => void;
  profile: CustomerProfile;
}) => {
  const id = useId();
  const router = useRouter();
  const reload = onReload ?? (() => router.refresh());
  const toaster = useToast();
  const [feedback, setFeedback] = useState<{ notice: Notice; profile: CustomerProfile }>({
    notice: "idle",
    profile,
  });
  const notice = feedback.profile === profile ? feedback.notice : "idle";
  const [invalid, setInvalid] = useState<readonly string[]>([]);
  const active = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const pending = notice === "saving";
  const needsRead = ["conflict", "unconfirmed", "unavailable", "anonymous", "forbidden"].includes(
    notice,
  );
  const submit = (fields: FormData) => {
    if (active.current || needsRead || disabled) {
      return;
    }
    active.current = true;
    setFeedback({ notice: "saving", profile });
    const program = updateProfile(fields, profile).pipe(
      Effect.match({ onFailure: failureNotice, onSuccess: (): Notice => "saved" }),
    );
    const fiber = clientRuntime.runFork(program);
    fiber.addObserver((exit) => {
      active.current = false;
      const next = Exit.isSuccess(exit) ? exit.value : "unconfirmed";
      if (!mounted.current) {
        if (next === "saved" || next === "unconfirmed") {
          onReload?.();
        }
        return;
      }
      setFeedback({ notice: next, profile });
      const { successToast } = profileActionFeedback(next, d.accountPage);
      if (successToast !== null) {
        toaster.create(successToast);
      }
      if (next === "saved" || next === "anonymous") {
        reload();
      }
    });
  };
  const validate = (input: HTMLInputElement) => {
    const { valid } = input.validity;
    const { name } = input;
    setInvalid((previous) =>
      valid ? previous.filter((value) => value !== name) : [...new Set([...previous, name])],
    );
  };
  const message = profileActionFeedback(notice, d.accountPage).statusText;
  return (
    <form
      action="/api/customer-profile"
      className="n1-auth-form flex w-full min-w-0 flex-col gap-2"
      method="post"
      onSubmit={(event) => {
        event.preventDefault();
        submit(new FormData(event.currentTarget));
      }}
    >
      <noscript>
        <p>{d.auth.javascriptRequired}</p>
      </noscript>
      <FormInput
        autoComplete="name"
        defaultValue={initialDraft?.displayName ?? profile.displayName}
        disabled={pending || needsRead || disabled}
        id={`${id}-name`}
        label={d.accountPage.displayName}
        maxLength={300}
        name="displayName"
        onBlur={(event) => validate(event.currentTarget)}
        onChange={(event) => onDraftChange?.("displayName", event.currentTarget.value)}
        onInvalid={(event) => validate(event.currentTarget)}
        pattern={nonBlankPattern}
        required
        size="md"
        validateStatus={invalid.includes("displayName") ? "error" : "default"}
      />
      <FormInput
        autoComplete="tel"
        defaultValue={initialDraft?.phone ?? profile.phone}
        disabled={pending || needsRead || disabled}
        id={`${id}-phone`}
        label={d.accountPage.phone}
        maxLength={100}
        name="phone"
        onBlur={(event) => validate(event.currentTarget)}
        onChange={(event) => onDraftChange?.("phone", event.currentTarget.value)}
        onInvalid={(event) => validate(event.currentTarget)}
        size="md"
        type="tel"
        validateStatus={invalid.includes("phone") ? "error" : "default"}
      />
      <FormInput
        defaultValue={profile.contactEmail}
        id={`${id}-email`}
        label={d.accountPage.email}
        name="contactEmail"
        readOnly
        size="md"
        type="email"
      />
      <div className="w-full md:w-fit">
        <Button
          appearance="solid"
          block
          disabled={pending || needsRead || disabled}
          isLoading={pending}
          loadingText={d.accountPage.saving}
          severity="secondary"
          size="md"
          type="submit"
        >
          {d.accountPage.save}
        </Button>
      </div>
      {message !== "" && (
        <StatusText
          status={notice === "unconfirmed" || notice === "conflict" ? "warning" : "error"}
        >
          {message}
        </StatusText>
      )}
      {needsRead && (
        <div>
          <Button
            appearance="outline"
            onClick={reload}
            severity="secondary"
            size="md"
            type="button"
          >
            {d.accountPage.reload}
          </Button>
        </div>
      )}
    </form>
  );
};
