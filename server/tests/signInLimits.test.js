import { test } from "node:test";
import assert from "node:assert/strict";
import { CODE_MINUTES, createSignInLimits, LOCK_MINUTES, MAX_TRIES } from "../signInLimits.js";

const MIN = 60_000;
// A stand-in for Supabase Auth: one account, ana@gmail.com / right-password, whose emailed code is 123456
function fakeSupabase() {
  const calls = [];
  const call = async (path, body) => {
    calls.push(path);
    if (path.startsWith("/token")) {
      if (body.email === "new@gmail.com") return { status: 400, json: { error_code: "email_not_confirmed", msg: "Email not confirmed" } };
      return body.email === "ana@gmail.com" && body.password === "right-password"
        ? { status: 200, json: { access_token: "a", refresh_token: "r" } }
        : { status: 400, json: { error_code: "invalid_credentials", msg: "Invalid login credentials" } };
    }
    if (path === "/verify") {
      return body.token === "123456" ? { status: 200, json: { access_token: "a", refresh_token: "r" } }
        : { status: 403, json: { error_code: "otp_expired", msg: "Token has expired or is invalid" } };
    }
    return { status: 404, json: {} };
  };
  return { call, calls };
}
const clock = () => { let t = Date.parse("2026-11-27T08:00:00Z"); const now = () => t; now.add = (ms) => { t += ms; }; return now; };
const rejects = async (p, status, re) => {
  try { await p; } catch (e) { assert.equal(e.status, status, e.message); if (re) assert.match(e.message, re); return e; }
  assert.fail("expected an error");
};

test("a right password signs in and returns the session", async () => {
  const limits = createSignInLimits({ ...fakeSupabase(), now: clock() });
  const ok = await limits.password("Ana@Gmail.com", "right-password");
  assert.deepEqual(ok.session, { access_token: "a", refresh_token: "r" });
});

test(`${MAX_TRIES} wrong passwords lock the account for ${LOCK_MINUTES} minutes, even for the right one`, async () => {
  const sb = fakeSupabase();
  const now = clock();
  const limits = createSignInLimits({ call: sb.call, now });
  for (let i = 1; i < MAX_TRIES; i++) {
    const e = await rejects(limits.password("ana@gmail.com", "nope"), 400, new RegExp(`${MAX_TRIES - i} attempts? left`));
    assert.equal(e.extra.attemptsLeft, MAX_TRIES - i);
  }
  const locked = await rejects(limits.password("ana@gmail.com", "nope"), 429, /Try again in 15 minutes/);
  assert.equal(locked.extra.locked, true);
  // Locked: Supabase isn't even asked, so the right password doesn't get through either
  const asked = sb.calls.length;
  await rejects(limits.password("ana@gmail.com", "right-password"), 429, /Try again in 15 minutes/);
  assert.equal(sb.calls.length, asked);
  // Another email isn't affected
  await rejects(limits.password("ben@gmail.com", "nope"), 400, /4 attempts left/);
  // After the lock, it works again and the count starts over
  now.add(LOCK_MINUTES * MIN);
  assert.ok((await limits.password("ana@gmail.com", "right-password")).session);
  await rejects(limits.password("ana@gmail.com", "nope"), 400, /4 attempts left/);
});

test("a right password clears the wrong tries before it", async () => {
  const limits = createSignInLimits({ ...fakeSupabase(), now: clock() });
  for (let i = 0; i < MAX_TRIES - 1; i++) await rejects(limits.password("ana@gmail.com", "nope"), 400);
  await limits.password("ana@gmail.com", "right-password");
  await rejects(limits.password("ana@gmail.com", "nope"), 400, /4 attempts left/);
});

test("an unconfirmed email isn't counted as a wrong password", async () => {
  const limits = createSignInLimits({ ...fakeSupabase(), now: clock() });
  for (let i = 0; i < MAX_TRIES + 2; i++) {
    const e = await rejects(limits.password("new@gmail.com", "whatever"), 403, /Confirm your email/);
    assert.equal(e.extra.unconfirmed, true);
  }
});

test(`${MAX_TRIES} wrong codes lock the code check`, async () => {
  const now = clock();
  const limits = createSignInLimits({ ...fakeSupabase(), now });
  limits.codeSent("ana@gmail.com", "email");
  for (let i = 1; i < MAX_TRIES; i++) await rejects(limits.verifyCode("ana@gmail.com", "000000", "email"), 400, /wrong or has expired/);
  await rejects(limits.verifyCode("ana@gmail.com", "000000", "email"), 429, /Too many wrong codes/);
  await rejects(limits.verifyCode("ana@gmail.com", "123456", "email"), 429);
  // The reset-password code is counted on its own
  limits.codeSent("ana@gmail.com", "recovery");
  assert.ok((await limits.verifyCode("ana@gmail.com", "123456", "recovery")).session);
  now.add(LOCK_MINUTES * MIN);
  limits.codeSent("ana@gmail.com", "email");
  assert.ok((await limits.verifyCode("ana@gmail.com", "123456", "email")).session);
});

test(`a code stops working ${CODE_MINUTES} minutes after it was sent`, async () => {
  const now = clock();
  const limits = createSignInLimits({ ...fakeSupabase(), now });
  const sent = limits.codeSent("ana@gmail.com", "email");
  assert.equal(Date.parse(sent.expiresAt) - now(), CODE_MINUTES * MIN);
  now.add(CODE_MINUTES * MIN + 1000);
  const e = await rejects(limits.verifyCode("ana@gmail.com", "123456", "email"), 410, /expired/);
  assert.equal(e.extra.expired, true);
  // A new code starts a new 10 minutes
  limits.codeSent("ana@gmail.com", "email");
  assert.ok((await limits.verifyCode("ana@gmail.com", "123456", "email")).session);
});

test("without Supabase the routes say sign-in isn't set up", async () => {
  const limits = createSignInLimits({ call: null, now: clock() });
  await rejects(limits.password("ana@gmail.com", "x"), 503);
  await rejects(limits.verifyCode("ana@gmail.com", "123456", "email"), 503);
});
