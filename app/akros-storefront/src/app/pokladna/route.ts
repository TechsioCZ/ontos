import { redirect } from "next/navigation";
import { marketHref } from "@/ontos/active-market";

/** A route, not a page: the redirect answers at once instead of rendering the shop's layout first. */
export const GET = async () => {
  redirect(await marketHref("/kosik/doprava-platba"));
};
