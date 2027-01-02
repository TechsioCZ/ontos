import "server-only";
import { randomUUID } from "node:crypto";
import { requestOrigin } from "@/ontos/http";
import { STAFF_DEVICE_COOKIE, staffDeviceOf } from "@/ontos/staff-client";

/**
 * Where the administration's "Přihlásit se jako zákazník" opens the shop. The one-time code stands in the address's
 * fragment, which no browser sends, so it reaches no log; this page alone exchanges it for the session. It is outside
 * the store layout: nothing of the shop loads before the session it will be shown for exists.
 */
const page = `<!doctype html>
<html lang="cs"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>Zástup obsluhy | AKROS</title>
<style>body{background:#f2f4f7;color:#14273e;font:16px/1.5 system-ui;margin:0}main{max-width:28rem;margin:12vh auto;background:white;padding:2rem;border-top:4px solid #ae1925}</style>
<main><h1>Zástup obsluhy</h1><p role="status">Otevírám e-shop jako zákazník…</p></main>
<script>(async()=>{
 const shown=document.querySelector('[role=status]');const code=location.hash.slice(1);
 history.replaceState(null,'',location.pathname);
 try{
  const response=await fetch('/api/ontos/account',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({operation:'staff-login',code})});
  if(!response.ok){shown.textContent=(await response.json()).message;return}
  sessionStorage.clear();
  for(const key of Object.keys(localStorage))if(key.startsWith('akros-demo-cart'))localStorage.removeItem(key);
  location.replace('/cs');
 }catch{shown.textContent='E-shop se nepodařilo otevřít. Zkuste to znovu z administrace.'}
})()</script></html>`;

const DEVICE_SECONDS = 400 * 86_400;

/** A browser a staff member enters by is marked once, so the record of every session says which one it was. */
const deviceMark = (request: Request): Record<string, string> =>
  staffDeviceOf(request.headers.get("cookie")) === undefined
    ? {
        "set-cookie": `${STAFF_DEVICE_COOKIE}=${randomUUID()}; Max-Age=${DEVICE_SECONDS}; Path=/; HttpOnly; SameSite=Lax${new URL(requestOrigin(request)).protocol === "https:" ? "; Secure" : ""}`,
      }
    : {};

export const GET = (request: Request) =>
  new Response(page, {
    headers: {
      ...deviceMark(request),
      "cache-control": "no-store",
      "content-type": "text/html; charset=utf-8",
      "referrer-policy": "no-referrer",
      "x-robots-tag": "noindex, nofollow",
    },
  });
