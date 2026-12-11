import { AuthorizationError, CimdFetchError } from "@cloudflare/workers-oauth-provider";
import { emailLoginLocation } from "./email-auth.mjs";
import { form } from "./form-auth.mjs";
import { headers, redirect, text } from "./http.mjs";
import { browserInstall, grantVersion, loginKeyMatches, webAuthorized } from "./owner-auth.mjs";
import { loginPage, lmsSetupRequiredPage } from "./web.mjs";

export const readScope = "campus:read";

const invalidConsent = () => text("Invalid or expired authorization. Return to the MCP client and reconnect.", 400);

function consentRedirect(to, oauthHeaders) {
  const merged = new Headers(headers);
  for (const [name, value] of oauthHeaders) merged.set(name, value);
  merged.set("Location", to);
  return new Response(null, { status: 303, headers: merged });
}

export async function authorizeMcp(request, env, verifiedLink) {
  const oauth = env.OAUTH_PROVIDER;
  const owner = browserInstall(env);
  try {
    if (request.method === "GET") {
      const auth = await oauth.parseAuthRequest(request);
      if (auth.codeChallengeMethod !== "S256" || !auth.codeChallenge) return text("S256 PKCE is required.", 400);
      if (auth.scope.some((scope) => scope !== readScope && scope !== "offline_access")) return text("Requested scope is unavailable.", 400);
      if (owner && !(await webAuthorized(request, env))) {
        const url = new URL(request.url);
        return redirect(emailLoginLocation(url.pathname + url.search));
      }
      const details = await oauth.describeConsent(auth);
      const consent = await oauth.beginConsent(auth);
      return loginPage({ owner, consent: {
        ...details, handle: consent.handle, cookie: consent.headers.get("Set-Cookie"),
        redirectOrigin: new URL(auth.redirectUri).origin, offline: auth.scope.includes("offline_access"),
      } });
    }
    if (request.method !== "POST") return text("Method not allowed.", 405);
    const input = await form(request);
    if (!input) return text("Forbidden.", 403);
    const handle = input.get("handle");
    if (!handle) return invalidConsent();
    if (input.get("action") === "deny") {
      const denied = await oauth.denyConsent(request, handle);
      return consentRedirect(denied.redirectTo, denied.headers);
    }
    if (input.get("action") !== "allow") return text("Invalid choice.", 400);
    if (owner ? !(await webAuthorized(request, env)) : !(await loginKeyMatches(env, input.get("key")))) {
      return text("인증을 확인하고 클라이언트에서 다시 연결하세요.", 403);
    }
    const connection = owner ? await verifiedLink() : null;
    if (owner && !connection) return lmsSetupRequiredPage();
    const approved = await oauth.approveConsent(request, handle);
    const scopes = approved.request.scope.includes("offline_access") ? [readScope, "offline_access"] : [readScope];
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request, userId: "owner", metadata: {}, scope: scopes, props: { version: await grantVersion(env, connection) },
    });
    return consentRedirect(redirectTo, approved.headers);
  } catch (error) {
    if (error instanceof AuthorizationError || error instanceof CimdFetchError) return invalidConsent();
    throw error;
  }
}
