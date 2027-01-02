import "server-only";
import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { portalCookie, portalRequest } from "./account";
import { visibleCompanies } from "./company-account";
import { isCompanyInfoImage, isCompanyInfoPage } from "./public-company-pages";
import { needsMediaSession } from "./media-path";
import { requestOrigin } from "./http";

const login = "/cs/prihlaseni";
const denied = "Váš účet nemá schválený přístup do B2B. Obraťte se prosím na AKROS.";
const unavailable = "Přístup nyní nelze ověřit. Zkuste to prosím za chvíli.";

const companyPath = "/api/ontos/account/company-request";
const companyForm = `<details><summary>Požádat o firemní přístup</summary>
<p>AKROS ručně ověří firmu a vaše oprávnění. Po schválení vám zašle pozvánku.</p>
<form id="company" method="post" action="${companyPath}">
<label>Jméno a příjmení<input name="name" autocomplete="name" maxlength="120" required></label>
<label>Pracovní e-mail<input type="email" name="email" autocomplete="email" maxlength="254" required></label>
<label>IČO<input name="ico" inputmode="numeric" pattern="[0-9]{8}" maxlength="8" required></label>
<label>Název firmy<input name="company" autocomplete="organization" maxlength="160" required></label>
<p role="alert"></p><button>Odeslat žádost</button></form><p role="status"></p></details>
<script>{const application=document.getElementById('company');let requestId;
const error=application.querySelector('[role=alert]');
application.oninput=event=>{
 if(event.target.name==='ico')application.elements.namedItem('company').value='';
 requestId=undefined;error.textContent='';
};
application.onsubmit=async event=>{
 event.preventDefault();const button=application.querySelector('button');if(button.disabled)return;
 button.disabled=true;let sent;
 try{
  requestId??=crypto.randomUUID();sent=requestId;
  const response=await fetch(application.action,{method:'POST',referrerPolicy:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify({...Object.fromEntries(new FormData(application)),requestId})});
  const result=await response.json();if(requestId!==sent)return;
  if(response.ok && result.submitted===true){application.hidden=true;application.nextElementSibling.textContent='Žádost jsme přijali k ručnímu schválení. Přístup zatím nebyl udělen.';return}
  error.textContent=result.message;
 }catch{if(requestId===sent)error.textContent='Přijetí žádosti se nepodařilo potvrdit. Zkuste to prosím znovu.'}finally{button.disabled=false}
}}</script>`;

/** This page is deliberately outside the store layout: even the header loads catalog data. */
const accessPage = (refused: boolean) =>
  new NextResponse(
    `<!doctype html>
<html lang="cs"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>Přihlášení do B2B | AKROS</title>
<style>body{background:#f2f4f7;color:#14273e;font:16px/1.5 system-ui;margin:0}main{max-width:24rem;margin:8vh auto;background:white;padding:2rem;border-top:4px solid #ae1925}h1{font-size:1.6rem}input,button{display:block;box-sizing:border-box;width:100%;padding:.75rem;font:inherit;border:1px solid #9caaba;border-radius:4px;margin:.25rem 0 1rem}button{color:white;background:#a51622;border:none;font-weight:bold;cursor:pointer}a{color:#8d1520}</style>
<main><img src="/akros/logo-akros.svg" alt="AKROS" width="150"><h1>Přihlášení do B2B</h1>
<form method="post" action="/api/ontos/account">
${refused ? `<p>${denied}</p>` : `<label>E-mail<input type="email" name="email" autocomplete="username" required></label><label>Heslo<input type="password" name="password" autocomplete="current-password" required></label>`}
<p role="alert"></p><button>${refused ? "Odhlásit se" : "Přihlásit se"}</button></form>
${refused ? '<p>Firemní účty zakládá AKROS. O přístup požádejte na <a href="mailto:akros@akros.cz">akros@akros.cz</a>.</p>' : companyForm}
<nav><a href="/cs/kontakty">Kontakty</a> · <a href="/cs/doprava-a-platba">Doprava a platba</a> · <a href="/cs/obchodni-podminky">Obchodní podmínky</a> · <a href="/cs/gdpr">Ochrana osobních údajů</a></nav></main>
<script>document.querySelector('form').onsubmit=async event=>{
 event.preventDefault();const form=event.currentTarget;const button=form.querySelector('button');button.disabled=true;
 try{const response=await fetch(form.action,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({operation:'${refused ? "logout" : "login"}',...Object.fromEntries(new FormData(form))})});
 if(response.ok){location.replace('/cs');return}form.querySelector('[role=alert]').textContent=(await response.json()).message;
 }catch{form.querySelector('[role=alert]').textContent='${unavailable}'}finally{button.disabled=false}
}</script></html>`,
    {
      headers: { "content-type": "text/html; charset=utf-8", "referrer-policy": "no-referrer" },
      status: refused ? 403 : 200,
    },
  );

const admission = async (request: NextRequest) => {
  const cookie = portalCookie(request.headers.get("cookie"));
  if (cookie === "") {
    return "anonymous";
  }
  const response = await portalRequest(
    "subjects",
    requestOrigin(request),
    cookie,
    undefined,
    undefined,
    { signal: request.signal },
  );
  if (response.status === 401) {
    return "anonymous";
  }
  if (response.status === 403) {
    return "denied";
  }
  if (!response.ok) {
    return "unavailable";
  }
  const companies = visibleCompanies(await response.json());
  if (companies === null) {
    return "unavailable";
  }
  return companies.length > 0 ? "approved" : "denied";
};

const publicAccountRequest = (method: string, path: string) =>
  (method === "GET" &&
    (path.startsWith("/_next/static/") || path === "/api/ontos/staff-session")) ||
  (method === "POST" &&
    [companyPath, "/api/ontos/account/invitation", "/api/ontos/account"].includes(path));

const publicInfo = (request: NextRequest) => {
  const { pathname } = request.nextUrl;
  if (request.method === "GET" || request.method === "HEAD") {
    if (pathname.startsWith("/cs/") && isCompanyInfoPage(pathname.slice(3))) {
      return null;
    }
    if (isCompanyInfoPage(pathname)) {
      return NextResponse.redirect(new URL(`/cs${pathname}`, requestOrigin(request)), 308);
    }
    if (isCompanyInfoImage(pathname)) {
      return NextResponse.next();
    }
  }
  return "gated" as const;
};

export const b2bGate = async (request: NextRequest) => {
  const { pathname } = request.nextUrl;
  const info = publicInfo(request);
  if (info !== "gated") {
    return info;
  }
  // The recipient does not yet have a grant. Only the claim page, its static bundles and
  // the proof-bearing POST are available before admission, never a product or media route.
  if (
    request.method === "GET" &&
    /^\/cs\/pozvanka\/[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu.test(pathname)
  ) {
    return null;
  }
  if (publicAccountRequest(request.method, pathname)) {
    return NextResponse.next();
  }
  if (pathname === "/akros/logo-akros.svg") {
    return NextResponse.next();
  }
  if (pathname === "/robots.txt") {
    return new NextResponse("User-agent: *\nDisallow: /\n");
  }
  if (/^\/(?:api\/feeds(?:\/|$)|sitemap(?:\.|\/|$))/u.test(pathname)) {
    return new NextResponse(null, { status: 404 });
  }
  const state = await admission(request).catch(() => "unavailable");
  if (state === "unavailable") {
    return new NextResponse(unavailable, { status: 503 });
  }
  if (state === "approved") {
    // Even an approved session may not put company content into a host-independent cache.
    if (/^\/_next\/image\/?$/u.test(pathname)) {
      const sources = request.nextUrl.searchParams.getAll("url");
      if (sources.length !== 1 || needsMediaSession(sources[0], true)) {
        return new NextResponse(null, { status: 404 });
      }
    }
    if (pathname === login) {
      return NextResponse.redirect(new URL("/cs", requestOrigin(request)), 303);
    }
    return null;
  }
  if (pathname.startsWith("/api/") || request.method !== "GET") {
    return NextResponse.json(
      { message: state === "denied" ? denied : "Přihlaste se do B2B." },
      { status: state === "denied" ? 403 : 401 },
    );
  }
  if (state === "denied" || pathname === login) {
    return accessPage(state === "denied");
  }
  return NextResponse.redirect(new URL(login, requestOrigin(request)), 303);
};
