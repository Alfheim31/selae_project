/* Sign-in attempt limits: email and password, and the codes emailed to confirm an account or reset a password.
   The browser signs in through these routes instead of calling Supabase directly, so the server can count
   wrong tries per email and lock that email for a while after too many. Kept in memory: a restart clears them. */

export const MAX_TRIES = 5;
export const LOCK_MINUTES = 15;
// A code is only good this long after it was sent (set Supabase's "Email OTP Expiration" to match: 600 seconds)
export const CODE_MINUTES = 10;

const MINUTE = 60_000;
const MAX_ENTRIES = 5000;
const CODE_TYPES = ["email", "recovery"];

export class SignInError extends Error {
  constructor(status, message, extra = {}) { super(message); this.status = status; this.extra = extra; }
}

const minutesText = (ms) => {
  const m = Math.max(1, Math.ceil(ms / MINUTE));
  return `${m} minute${m === 1 ? "" : "s"}`;
};

// call(path, body) -> { status, json }: Supabase Auth's REST API. Tests pass their own.
export function supabaseAuthCall({ url = process.env.SUPABASE_URL, key = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY || process.env.SUPABASE_SERVICE_KEY } = {}) {
  if (!url || !key) return null;
  return async (path, body) => {
    const res = await fetch(`${url}/auth/v1${path}`, {
      method: "POST", headers: { apikey: key, "Content-Type": "application/json" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
    });
    let json = {};
    try { json = await res.json(); } catch { /* empty body */ }
    return { status: res.status, json };
  };
}

export function createSignInLimits({ call = supabaseAuthCall(), now = () => Date.now() } = {}) {
  const entries = new Map();

  const entry = (kind, email) => {
    const k = `${kind}:${email}`;
    let e = entries.get(k);
    // A lock that has run out starts the count again
    if (e && e.lockedUntil && e.lockedUntil <= now()) { e.fails = 0; e.lockedUntil = 0; }
    if (!e) {
      if (entries.size >= MAX_ENTRIES) prune();
      e = { fails: 0, lockedUntil: 0, sentAt: 0 };
      entries.set(k, e);
    }
    return e;
  };
  function prune() {
    const old = now() - Math.max(LOCK_MINUTES, CODE_MINUTES) * MINUTE;
    for (const [k, e] of entries) if (e.lockedUntil <= now() && e.sentAt < old) entries.delete(k);
    if (entries.size >= MAX_ENTRIES) entries.clear();
  }
  const clear = (kind, email) => entries.delete(`${kind}:${email}`);

  const ready = () => { if (!call) throw new SignInError(503, "Sign-in isn't set up on this server."); };
  const normal = (email) => String(email || "").trim().toLowerCase();
  const checkLock = (e, message) => {
    if (e.lockedUntil > now()) {
      throw new SignInError(429, `${message} Try again in ${minutesText(e.lockedUntil - now())}.`, { locked: true, lockedUntil: new Date(e.lockedUntil).toISOString() });
    }
  };
  // One more wrong try: either how many are left, or the lock
  const wrong = (e, message, lockedMessage) => {
    e.fails += 1;
    if (e.fails >= MAX_TRIES) {
      e.lockedUntil = now() + LOCK_MINUTES * MINUTE;
      throw new SignInError(429, `${lockedMessage} Try again in ${LOCK_MINUTES} minutes.`, { locked: true, lockedUntil: new Date(e.lockedUntil).toISOString(), attemptsLeft: 0 });
    }
    const left = MAX_TRIES - e.fails;
    throw new SignInError(400, `${message} ${left} attempt${left === 1 ? "" : "s"} left.`, { attemptsLeft: left });
  };
  const failed = (r) => {
    const msg = r.json.msg || r.json.message || r.json.error_description || r.json.error || "";
    if (r.status === 429) throw new SignInError(429, "Too many requests to the sign-in service. Wait a minute and try again.");
    throw new SignInError(r.status >= 500 ? 502 : 400, msg || `Sign-in failed (${r.status}).`);
  };
  const session = (j) => ({ access_token: j.access_token, refresh_token: j.refresh_token });

  return {
    async password(rawEmail, password) {
      ready();
      const email = normal(rawEmail);
      if (!email || !password) throw new SignInError(400, "Enter your email and password.");
      const e = entry("password", email);
      checkLock(e, "Too many wrong passwords for this account.");
      const r = await call("/token?grant_type=password", { email, password });
      if (r.status === 200 && r.json.access_token) { clear("password", email); return { session: session(r.json) }; }
      const code = r.json.error_code || r.json.code || "";
      if (code === "email_not_confirmed" || /not confirmed/i.test(r.json.msg || r.json.error_description || "")) {
        throw new SignInError(403, "Confirm your email first. We sent you a code.", { unconfirmed: true });
      }
      if (code === "invalid_credentials" || r.json.error === "invalid_grant" || r.status === 400) {
        wrong(e, "Wrong email or password.", "Too many wrong passwords for this account.");
      }
      failed(r);
    },

    // The browser sent a code (sign-up, a new code, or a password reset); its 10 minutes start now
    codeSent(rawEmail, type) {
      const email = normal(rawEmail);
      if (!email || !CODE_TYPES.includes(type)) throw new SignInError(400, "Unknown code.");
      const e = entry(type, email);
      e.sentAt = now();
      return { expiresAt: new Date(e.sentAt + CODE_MINUTES * MINUTE).toISOString(), minutes: CODE_MINUTES };
    },

    async verifyCode(rawEmail, token, type) {
      ready();
      const email = normal(rawEmail);
      if (!email || !CODE_TYPES.includes(type)) throw new SignInError(400, "Unknown code.");
      if (!/^\d{4,10}$/.test(String(token || ""))) throw new SignInError(400, "Enter the code from the email.");
      const e = entry(type, email);
      checkLock(e, "Too many wrong codes.");
      if (e.sentAt && now() - e.sentAt > CODE_MINUTES * MINUTE) {
        throw new SignInError(410, `That code has expired. Codes work for ${CODE_MINUTES} minutes. Send a new code.`, { expired: true });
      }
      const r = await call("/verify", { type, email, token: String(token) });
      if (r.status === 200 && r.json.access_token) { clear(type, email); return { session: session(r.json) }; }
      const code = r.json.error_code || r.json.code || "";
      if (code === "otp_expired" || r.status === 403 || r.status === 400) {
        wrong(e, "That code is wrong or has expired.", "Too many wrong codes.");
      }
      failed(r);
    },
  };
}
