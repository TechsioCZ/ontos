"use client";

import { Button } from "@techsio/ui-kit/atoms/button";
import { Result, Schema } from "effect";
import { useEffect, useRef, useState } from "react";
import { staffSessionHeaders } from "@/lib/staff-session";
import { LoginForm } from "@/components/auth-form";

const encode = Schema.encodeResult(Schema.fromJsonString(Schema.JsonObject));

export const InvitationForm = ({
  invitationId,
  registration,
}: {
  invitationId: string;
  registration: string | undefined;
}) => {
  const body = useRef<string | null>(null);
  const [state, setState] = useState<
    "invalid" | "ready" | "pending" | "login" | "denied" | "retry"
  >("ready");
  useEffect(() => {
    if (body.current !== null) {
      return;
    }
    const fragment = new URLSearchParams(window.location.hash.slice(1));
    window.history.replaceState(window.history.state, "", window.location.pathname);
    const claimProof = fragment.get("proof");
    const proofReference = fragment.get("reference");
    if (claimProof === null || proofReference === null) {
      return;
    }
    body.current = Result.getOrNull(
      encode({
        claimProof,
        invitationId,
        proofReference,
        requestId: crypto.randomUUID(),
      }),
    );
  }, [invitationId]);
  const accept = async () => {
    if (body.current === null) {
      setState("invalid");
      return;
    }
    setState("pending");
    try {
      const { status } = await fetch("/api/ontos/account/invitation", {
        body: body.current,
        headers: { "content-type": "application/json", ...staffSessionHeaders() },
        method: "POST",
        redirect: "error",
      });
      if (status === 204) {
        body.current = null;
        window.location.replace("/cs/muj-ucet");
      } else if (status === 401) {
        setState("login");
      } else if (status === 403) {
        setState("denied");
      } else if ([400, 404, 410].includes(status)) {
        setState("invalid");
      } else {
        setState("retry");
      }
    } catch {
      setState("retry");
    }
  };
  if (state === "invalid") {
    return <p role="alert">Pozvánka je neplatná nebo vypršela. Požádejte o novou pozvánku.</p>;
  }
  if (state === "login" || state === "denied") {
    return (
      <>
        {state === "denied" && <p role="alert">Pro tento účet se pozvánku nepodařilo přijmout.</p>}
        <p>Přihlaste se ověřeným e-mailem, na který vám přišla pozvánka.</p>
        {registration !== undefined && (
          <p>
            Ještě nemáte účet AKROS?{" "}
            <a href={registration} rel="noopener noreferrer" target="_blank">
              Vytvořte si účet a nastavte heslo
            </a>{" "}
            v nové kartě. Použijte e-mail z pozvánky. Po ověření e-mailu se vraťte na tuto kartu a
            přihlaste se. Pokud jste ji zavřeli, otevřete znovu odkaz z pozvánky.
          </p>
        )}
        <LoginForm
          onSignedIn={() => {
            void accept();
          }}
        />
      </>
    );
  }
  return (
    <>
      {state === "retry" && (
        <p role="alert">Pozvánku se nepodařilo ověřit. Zkuste to prosím znovu.</p>
      )}
      <Button
        disabled={state === "pending"}
        onClick={() => {
          void accept();
        }}
        type="button"
      >
        Přijmout pozvánku
      </Button>
    </>
  );
};
