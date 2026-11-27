/* Google sign-in through Supabase Auth */
import { useEffect, useState } from "react";
import { createClient } from "@supabase/supabase-js";
import { LogOut } from "lucide-react";
import { askConfirm } from "../components/ConfirmDialog.jsx";

const url = import.meta.env.VITE_SUPABASE_URL;
const key = import.meta.env.VITE_SUPABASE_ANON_KEY;

// PKCE puts the login result in ?code=, so it doesn't clash with the #/ routes
export const supabase = url && key
  ? createClient(url, key, { auth: { flowType: "pkce", detectSessionInUrl: true, persistSession: true } })
  : null;

export function signIn() {
  if (!supabase) return alert("Sign-in isn't set up on this server.");
  return supabase.auth.signInWithOAuth({
    provider: "google",
    options: { redirectTo: window.location.origin + window.location.pathname },
  });
}

/* Passwords and emailed codes are checked through the SELAE server (server/signInLimits.js), which allows
   5 wrong tries per email before locking it for 15 minutes, and a code for 10 minutes after it was sent.
   The server answers with the session, which is handed to Supabase here. A failed try's error carries
   attemptsLeft, locked and lockedUntil, unconfirmed, or expired. */
export const CODE_MINUTES = 10;
async function server(path, body) {
  let res;
  try {
    res = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  } catch { throw new Error("Can't reach the SELAE server. Check your connection and try again."); }
  let data = {};
  try { data = await res.json(); } catch { /* empty body */ }
  if (!res.ok) {
    const { error, ...extra } = data || {};
    throw Object.assign(new Error(error || `Request failed (${res.status}).`), extra, { status: res.status });
  }
  return data;
}
async function startSession({ session }) {
  const { error } = await supabase.auth.setSession(session);
  if (error) throw new Error(error.message);
}

// When a code was just emailed: the server starts its 10 minutes. Returns when it expires (milliseconds).
async function codeSent(email, type) {
  try { return Date.parse((await server("/api/auth/code-sent", { email, type })).expiresAt); }
  catch { return Date.now() + CODE_MINUTES * 60_000; }
}

// Email and password accounts
export async function passwordSignIn(email, password) {
  if (!supabase) throw new Error("Sign-in isn't set up on this server.");
  await startSession(await server("/api/auth/password", { email, password }));
}

// The code from the "Confirm signup" email. Signs the person in when it matches.
export async function verifyEmailCode(email, code) {
  await startSession(await server("/api/auth/verify-code", { email, code, type: "email" }));
}

// Forgot password: Supabase emails a code ("Reset Password" template needs {{ .Token }}).
// It answers the same whether or not the email has an account, so nobody can probe for accounts.
// Returns when the code expires (milliseconds).
export async function sendPasswordResetCode(email) {
  if (!supabase) throw new Error("Sign-in isn't set up on this server.");
  const { error } = await supabase.auth.resetPasswordForEmail(email, { redirectTo: window.location.origin + window.location.pathname });
  if (error) throw new Error(error.message);
  return codeSent(email, "recovery");
}

// Signed in by a password-reset code (or the email's link): the app asks for a new password before anything else.
// Kept for this tab only, so closing it doesn't leave the next visit stuck on that page.
const RESET = "selae.passwordReset";
export const passwordReset = {
  get() { try { return sessionStorage.getItem(RESET) === "1"; } catch { return false; } },
  set() { try { sessionStorage.setItem(RESET, "1"); } catch { /* private mode */ } },
  clear() { try { sessionStorage.removeItem(RESET); } catch { /* private mode */ } },
};

// How this session signed in, newest first ("oauth" for Google, "otp"/"recovery" for a code, "password")
function signInMethods(session) {
  try {
    const part = session.access_token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const amr = JSON.parse(atob(part)).amr || [];
    return [...amr].sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0)).map((a) => a.method);
  } catch { return []; }
}
// Someone who started a password reset in this tab but then signed in with Google instead
// isn't asked for a new password
function forgetResetAfterGoogle(session) {
  if (session && passwordReset.get() && signInMethods(session)[0] === "oauth") passwordReset.clear();
}

// A correct code signs the person in; the new password is chosen on the next page
export async function verifyResetCode(email, code) {
  passwordReset.set();
  try { await startSession(await server("/api/auth/verify-code", { email, code, type: "recovery" })); }
  catch (err) { passwordReset.clear(); throw err; }
}

// Returns when the new code expires (milliseconds)
export async function resendEmailCode(email) {
  const { error } = await supabase.auth.resend({ type: "signup", email });
  if (error) throw new Error(error.message);
  return codeSent(email, "email");
}

// Returns when the emailed code expires (milliseconds), or 0 when the account is ready without one
export async function passwordSignUp(email, password) {
  if (!supabase) throw new Error("Sign-in isn't set up on this server.");
  const { data, error } = await supabase.auth.signUp({ email, password });
  if (error) throw new Error(error.message);
  // An email that already has an account (password, Google, or an organization's) comes back
  // with no identities, no error, and no email sent, so say so instead of waiting for a code
  if (data.user && Array.isArray(data.user.identities) && data.user.identities.length === 0) {
    const e = new Error("This email already has an account. Sign in instead, or use Continue with Google if that's how you signed up.");
    e.exists = true;
    throw e;
  }
  return data.session ? 0 : codeSent(email, "email");
}

export async function signOut() {
  passwordReset.clear();
  if (supabase) await supabase.auth.signOut();
}

// What a Sign out button calls: asks first, in the app's own pop-up. True when the person signed out.
export async function confirmSignOut() {
  const ok = await askConfirm({
    title: "Sign out?",
    message: "You'll need to sign in again to use your account on this device.",
    confirm: "Sign out",
    cancel: "Stay signed in",
    icon: LogOut,
  });
  if (ok) await signOut();
  return ok;
}

// A new token for this session, when the server turned the current one away
export async function refreshSession() {
  if (!supabase) return;
  try { await supabase.auth.refreshSession(); } catch { /* the next request says what's wrong */ }
}

export async function accessToken() {
  if (!supabase) return null;
  const { data } = await supabase.auth.getSession();
  return data.session?.access_token || null;
}

// undefined while loading, null when signed out
export function useSession() {
  const [session, setSession] = useState(supabase ? undefined : null);
  useEffect(() => {
    if (!supabase) return;
    supabase.auth.getSession().then(({ data }) => {
      forgetResetAfterGoogle(data.session);
      setSession(data.session);
      // Drop ?code= from the address bar after login
      if (window.location.search) window.history.replaceState(null, "", window.location.pathname + window.location.hash);
    });
    const { data } = supabase.auth.onAuthStateChange((event, s) => {
      if (event === "PASSWORD_RECOVERY") passwordReset.set();
      else forgetResetAfterGoogle(s);
      setSession(s);
    });
    return () => data.subscription.unsubscribe();
  }, []);
  return session;
}
