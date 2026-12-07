"use client";

import { useReducer, useRef } from "react";
import type { KeyboardEvent } from "react";
import { Schema } from "effect";
import { Button } from "@techsio/ui-kit/atoms/button";
import { FormInput } from "@/components/form-controls";
import { useDictionary } from "@/ontos/market-context";

import type { ChangePassword } from "./password-change-request";

const isRefusal = Schema.is(
  Schema.Struct({ message: Schema.String, name: Schema.Literal("PasswordChangeRefusedError") }),
);

interface PasswordChangeState {
  readonly attempted: boolean;
  readonly confirmation: string;
  readonly currentPassword: string;
  readonly message: string;
  readonly password: string;
  readonly pending: boolean;
}

type PasswordChangeAction =
  | {
      readonly field: "currentPassword" | "password" | "confirmation";
      readonly type: "edit";
      readonly value: string;
    }
  | { readonly type: "attempt" }
  | { readonly type: "start" }
  | { readonly message: string; readonly type: "changed" }
  | { readonly message: string; readonly type: "failed" };

const initialState: PasswordChangeState = {
  attempted: false,
  confirmation: "",
  currentPassword: "",
  message: "",
  password: "",
  pending: false,
};

const reducePasswordChange = (
  state: PasswordChangeState,
  action: PasswordChangeAction,
): PasswordChangeState => {
  switch (action.type) {
    case "edit": {
      return { ...state, [action.field]: action.value, message: "" };
    }
    case "attempt": {
      return { ...state, attempted: true, message: "" };
    }
    case "start": {
      return { ...state, pending: true };
    }
    case "changed": {
      return { ...initialState, message: action.message };
    }
    case "failed": {
      return { ...state, message: action.message, pending: false };
    }
    default: {
      return action satisfies never;
    }
  }
};

/** Password change, validated and submitted separately from the profile. It never stores either password. */
export const PasswordChange = ({ changePassword }: { changePassword: ChangePassword }) => {
  const cs = useDictionary().account.password;
  const [{ attempted, confirmation, currentPassword, message, password, pending }, dispatch] =
    useReducer(reducePasswordChange, initialState);
  const busy = useRef(false);
  const root = useRef<HTMLDivElement>(null);
  const currentError = attempted && !currentPassword ? cs.currentRequired : "";
  const passwordError = attempted && !password.trim() ? cs.required : "";
  let confirmationError = "";
  if (attempted) {
    if (confirmation === "") {
      confirmationError = cs.confirmationRequired;
    } else if (password !== confirmation) {
      confirmationError = cs.mismatch;
    }
  }
  const submit = async () => {
    if (busy.current) {
      return;
    }
    dispatch({ type: "attempt" });
    if (!currentPassword || !password.trim() || !confirmation || password !== confirmation) {
      const origin = document.activeElement;
      requestAnimationFrame(() => {
        // A later pointer/keyboard action takes precedence over automatic error focus.
        if (document.activeElement === origin) {
          root.current?.querySelector<HTMLInputElement>('[aria-invalid="true"]')?.focus();
        }
      });
      return;
    }
    busy.current = true;
    dispatch({ type: "start" });
    try {
      await changePassword({ currentPassword, newPassword: password });
      dispatch({ message: cs.changed, type: "changed" });
    } catch (error) {
      const explanation = isRefusal(error) ? error.message : "";
      dispatch({ message: explanation || cs.failed, type: "failed" });
    }
    busy.current = false;
  };
  const onPasswordKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      void submit();
    }
  };
  return (
    <div className="sf-password-change" id="zmena-hesla" ref={root}>
      <h3>{cs.title}</h3>
      <FormInput
        autoComplete="current-password"
        disabled={pending}
        helpText={currentError}
        id="account-password-current"
        label={cs.currentPassword}
        onChange={(event) => {
          dispatch({ field: "currentPassword", type: "edit", value: event.target.value });
        }}
        onKeyDown={onPasswordKeyDown}
        showHelpTextIcon={false}
        size="sm"
        type="password"
        validateStatus={currentError ? "error" : "default"}
        value={currentPassword}
      />
      <FormInput
        autoComplete="new-password"
        disabled={pending}
        helpText={passwordError}
        id="account-password"
        label={cs.newPassword}
        onChange={(event) => {
          dispatch({ field: "password", type: "edit", value: event.target.value });
        }}
        onKeyDown={onPasswordKeyDown}
        showHelpTextIcon={false}
        size="sm"
        type="password"
        validateStatus={passwordError ? "error" : "default"}
        value={password}
      />
      <FormInput
        autoComplete="new-password"
        disabled={pending}
        helpText={confirmationError}
        id="account-password-confirmation"
        label={cs.confirmation}
        onChange={(event) => {
          dispatch({ field: "confirmation", type: "edit", value: event.target.value });
        }}
        onKeyDown={onPasswordKeyDown}
        showHelpTextIcon={false}
        size="sm"
        type="password"
        validateStatus={confirmationError ? "error" : "default"}
        value={confirmation}
      />
      <Button
        appearance="outline"
        isLoading={pending}
        loadingText={cs.pending}
        onClick={() => {
          void submit();
        }}
        severity="secondary"
        size="sm"
        type="button"
      >
        {cs.submit}
      </Button>
      <p className="sf-account-notice">{cs.savedSeparately}</p>
      {message && <output aria-live="polite">{message}</output>}
    </div>
  );
};
