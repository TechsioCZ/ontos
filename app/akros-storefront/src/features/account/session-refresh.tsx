"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { onPersonChange } from "./header-session";

const reloadPage = () => {
  window.location.reload();
};

/**
 * Once per page: when somebody else turns out to be signed in, the server's part of the page is made again for them.
 * After a signed-in person left, the document itself is loaded anew, because forms and lists all over the shop keep
 * what that person typed and saw. A guest who signed in elsewhere keeps what they typed here.
 */
export const SessionRefresh = ({ reload = reloadPage }: { reload?: () => void }) => {
  const router = useRouter();
  useEffect(
    () =>
      onPersonChange((left) => {
        if (left) {
          reload();
        } else {
          router.refresh();
        }
      }),
    [reload, router],
  );
  return null;
};
