// Signing in with Google, from the extension's side.
//
// Only the browser half runs here. The authorization code goes to our server,
// which holds the client secret, talks to Google, checks the answer against
// Google's published keys and hands back a session token of its own. This file
// never sees a Google token and never holds a secret.

import { post, setSession, clearSession, rememberAccount } from './api.js';

// Public by design — a client id identifies the application, it does not
// authorise anything. The secret lives only as a Worker secret.
// build.js fills this in from "googleClientId" in config.local.json (the
// "Web application" OAuth client, see SETUP.md step 3). That file is kept out
// of git, so the id isn't in the repository.
export const GOOGLE_CLIENT_ID = __GOOGLE_CLIENT_ID__;

const AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';

// Identity only. These three are the whole of Google's non-sensitive set, they
// grant no access to anyone's Google data, and asking for less than "openid" is
// not allowed.
const SCOPES = 'openid email';

// Distinguishes this redirect from any other provider added later. It must
// match the registered URI exactly, trailing slash and all.
const REDIRECT_PATH = 'google';

export const signInConfigured = () => Boolean(GOOGLE_CLIENT_ID);

export function redirectUri() {
  return chrome.identity.getRedirectURL(REDIRECT_PATH);
}

// Returns { ok, email } or { error }. Never throws.
//
// interactive: false attempts a silent renewal, which only works while the
// Google session is still live and consent already granted — there is no
// refresh token to fall back on, so a failure here is normal and simply means
// asking the person.
export async function signIn({ interactive = true, loginHint = null } = {}) {
  if (!signInConfigured()) return { error: 'SIGNIN_UNAVAILABLE' };

  const verifier = randomUrlSafe(32);
  const state = randomUrlSafe(16);
  const uri = redirectUri();

  const url = `${AUTH_ENDPOINT}?${new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: uri,
    response_type: 'code',
    scope: SCOPES,
    code_challenge: await challenge(verifier),
    code_challenge_method: 'S256',
    state,
    // Someone with two Google accounts must be able to say which one holds
    // their free videos and any plan, rather than being silently signed in as
    // whichever Chrome prefers.
    prompt: interactive ? 'select_account' : 'none',
    // A silent renewal names the person whose session lapsed, and the answer
    // is checked against it below.
    ...(loginHint ? { login_hint: loginHint } : {}),
  })}`;

  let redirect;
  try {
    redirect = await chrome.identity.launchWebAuthFlow({ url, interactive });
  } catch (err) {
    // Closing the window lands here too, which is a decision, not a fault.
    const message = String((err && err.message) || '');
    return { error: /cancel|closed|user did not approve/i.test(message) ? 'SIGNIN_CANCELLED' : 'SIGNIN_FAILED' };
  }
  if (!redirect) return { error: 'SIGNIN_CANCELLED' };

  let params;
  try {
    params = new URL(redirect).searchParams;
  } catch {
    return { error: 'SIGNIN_FAILED' };
  }
  if (params.get('error')) {
    return { error: params.get('error') === 'access_denied' ? 'SIGNIN_CANCELLED' : 'SIGNIN_FAILED' };
  }
  // Without this a redirect someone else triggered could complete a sign-in
  // here.
  if (params.get('state') !== state) return { error: 'SIGNIN_FAILED' };

  const code = params.get('code');
  if (!code) return { error: 'SIGNIN_FAILED' };

  // Not mirrored by post(): nothing is stored until the answer is checked, and
  // then the session goes in before the account it belongs to.
  const res = await post('auth/session', { code, codeVerifier: verifier, redirectUri: uri }, { mirror: false });
  if (res.error) return { error: res.error };
  if (!res.token) return { error: 'SIGNIN_FAILED' };
  // On a shared Chrome the Google account still signed in can be someone
  // else's. A renewal that came back as anyone but the person it was for is
  // refused, and they are asked the normal way, with the account chooser.
  if (loginHint && String(res.email || '').toLowerCase() !== String(loginHint).toLowerCase()) {
    return { error: 'SIGNIN_FAILED' };
  }

  await setSession(res.token, res.email || null);
  if (res.account) await rememberAccount(res.account);
  return { ok: true, email: res.email || null };
}

export async function signOut() {
  await clearSession();
  return { ok: true };
}

// ── PKCE ─────────────────────────────────────────────────────────────────────

function randomUrlSafe(bytes) {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

async function challenge(verifier) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return b64url(new Uint8Array(digest));
}

function b64url(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
