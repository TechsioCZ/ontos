"use client";

import { useEffect } from "react";
import { recheckRefusedSession } from "@/features/account/header-session";

/** Beside prices read for a refused session: a guest's prices never stand under a signed-in customer's header. */
export const RefusedSession = ({ refused }: { refused?: boolean }) => {
  useEffect(() => {
    if (refused === true) {
      recheckRefusedSession();
    }
  }, [refused]);
  return null;
};
