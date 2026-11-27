import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { newCode, newId, hashKey } from "./seed/seed.js";
import { ensureModel, rank, priorWeight, learn, pretty, digitsOf, topConfusions, digitAccuracy, emptyModel } from "./intelligence/matcher.js";
import { trainTurnout, predictEvent, forecastNow, DEFAULT_RISK } from "./intelligence/forecast.js";
import { createAuth, emailList, SignInUnavailable, supabaseVerifier } from "./auth.js";
import { supabaseOrgAccounts } from "./orgAccounts.js";
import { createSignInLimits, SignInError } from "./signInLimits.js";

/* Logical layer */

const COLORS = ["gold", "blue", "green", "rose", "violet", "teal"];
export const CATEGORIES = ["Workshop", "Talk", "Hackathon", "Study jam", "Career", "Social", "Assembly", "Competition", "General"];
const MAX_PHOTOS = 60;
const IMAGE_TYPES = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
const SUFFIXES = ["", "Jr.", "Sr.", "II", "III", "IV"];
const STUDENT_ID = /^(\d{4})\s*-?\s*(\d{5})$/;
const TICKET = /^SELAE1:([a-z0-9-]+):([A-Z2-9]{10})$/;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const fail = (status, message) => { throw new HttpError(status, message); };

const FORWARDED_HEADERS = ["x-forwarded-for", "forwarded", "x-real-ip"];
// Requests through a tunnel or proxy reach us from loopback, but aren't local
const isLocal = (req) => ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress)
  && !FORWARDED_HEADERS.some((h) => req.headers[h]);

/* ---------- name standardization (Surname, Given M.) ---------- */
function tidyName(raw) {
  const s = String(raw || "").trim().replace(/\s+/g, " ");
  if (!s) return "";
  if (s !== s.toLowerCase() && s !== s.toUpperCase()) return s;
  return s.toLowerCase().replace(/(^|[\s-])(\p{L})/gu, (m, sep, ch) => sep + ch.toUpperCase());
}
function tidyInitial(raw) {
  const m = String(raw || "").trim().match(/\p{L}/u);
  return m ? m[0].toUpperCase() : "";
}

/* ---------- views ---------- */
function counts(data, eventId) {
  let going = 0, waitlist = 0, checkedIn = 0;
  for (const r of data.registrations) {
    if (r.eventId !== eventId) continue;
    if (r.status === "going") going++;
    else if (r.status === "waitlist") waitlist++;
    if (r.checkin) checkedIn++;
  }
  return { going, waitlist, checkedIn };
}
function canManage(req, event) {
  // Venue mode only: the laptop running SELAE manages every event
  if (req.isLaptop) return true;
  if (event.orgId && req.orgIds && req.orgIds.has(event.orgId)) return true;
  // Signed in, the account decides: its organization, or one where it's an officer. A host key left in
  // the browser by someone else must not hand a student the dashboard.
  if (req.user) return false;
  const key = req.headers["x-selae-host-key"];
  if (!key) return false;
  const keys = String(key).split(",").map((k) => k.trim());
  return keys.some((k) => hashKey(k) === event.hostKeyHash);
}
// Invited as an officer (who runs the org's events) or a member (who only belongs to it). Invitations made
// before there were members were all for officers.
export const isOfficer = (m) => m.role !== "member";
const roleWord = (m) => (isOfficer(m) ? "an officer" : "a member");

// The active orgs this person hosts events for: their org account's org, or where they're an officer
function hostOrgs(data, user, superadmins) {
  if (!user) return [];
  const active = (data.orgs || []).filter((o) => !o.disabled);
  const { role, org } = roleOf(data, user, superadmins);
  if (role === "org") return active.filter((o) => o.id === org.id);
  if (role !== "student") return [];
  const mine = new Set((data.orgMembers || []).filter((m) => m.email === user.email && m.status === "active" && isOfficer(m)).map((m) => m.orgId));
  return active.filter((o) => mine.has(o.id));
}

// superadmin (from .env), org (signed in with the org's official Gmail), or student
// A password sign-up alone doesn't prove the email, so the superadmin needs Google, and an org needs Google
// or the account the server made for it (whose password was emailed to the org)
function roleOf(data, user, superadmins) {
  if (user.viaGoogle && superadmins.includes(user.email)) return { role: "superadmin", org: null };
  const org = (data.orgs || []).find((o) => o.email === user.email && !o.disabled && (user.viaGoogle || user.orgId === o.id));
  if (org) return { role: "org", org: { id: org.id, name: org.name, type: org.type || null, logo: org.logo || null, cover: org.cover || null } };
  return { role: "student", org: null };
}

export const ORG_TYPES = { council: "Council", academic: "Academic org", nonacademic: "Non-academic org", religious: "Religious org" };
function publicEvent(data, req, e) {
  const c = counts(data, e.id);
  const { hostKeyHash, ...rest } = e;
  const isPast = Date.now() > new Date(e.endsAt).getTime();
  const org = e.orgId ? (data.orgs || []).find((o) => o.id === e.orgId) : null;
  return { ...rest, category: e.category || "General", coverImage: e.coverImage || null, photos: e.photos || [],
    hostName: org ? org.name : e.hostName || "", org: org ? { id: org.id, name: org.name } : null,
    counts: c, spotsLeft: Math.max(0, e.capacity - c.going), isPast,
    registrationOpen: e.registrationOpen && !isPast, checkoutAfterMinutes: checkoutMinutes(e), canManage: canManage(req, e) };
}
// Face data stays on the server
function noFace(s) {
  if (!s || !("faceDescriptor" in s)) return s;
  const { faceDescriptor, ...rest } = s;
  return rest;
}
function regView(r) {
  const { faceDescriptor, ...rest } = r;
  return { ...rest, student: noFace(rest.student) };
}

function ticketView(data, req, reg) {
  const event = data.events.find((e) => e.id === reg.eventId);
  const student = noFace(reg.student || data.directory[reg.studentId]);
  return {
    code: reg.code, status: reg.status, createdAt: reg.createdAt, checkin: reg.checkin, checkout: reg.checkout || null,
    student, event: event ? publicEvent(data, req, event) : null,
  };
}

/* ---------- validation ---------- */
function str(v, field, { max, required = true } = {}) {
  const s = String(v ?? "").trim();
  if (required && !s) fail(400, `${field} is required.`);
  if (max && s.length > max) fail(400, `${field} must be ${max} characters or fewer.`);
  return s;
}
function eventFields(body, existing = {}) {
  const has = (k) => body[k] !== undefined;
  const out = {};
  if (has("title") || !existing.title) out.title = str(body.title, "Title", { max: 120 });
  if (has("venue") || !existing.venue) out.venue = str(body.venue, "Venue", { max: 120 });
  if (has("description")) out.description = str(body.description, "Description", { max: 2000, required: false });
  if (has("hostName")) out.hostName = str(body.hostName, "Host name", { max: 80, required: false });
  if (has("capacity") || !existing.capacity) {
    const n = Number(body.capacity);
    if (!Number.isInteger(n) || n < 1 || n > 100000) fail(400, "Capacity must be a whole number from 1 to 100,000.");
    out.capacity = n;
  }
  for (const k of ["startsAt", "endsAt"]) {
    if (has(k) || !existing[k]) {
      const d = new Date(body[k]);
      if (Number.isNaN(d.getTime())) fail(400, `${k === "startsAt" ? "Start" : "End"} time is missing or invalid.`);
      out[k] = d.toISOString();
    }
  }
  const starts = new Date(out.startsAt || existing.startsAt), ends = new Date(out.endsAt || existing.endsAt);
  if (ends <= starts) fail(400, "The event has to end after it starts.");
  if (has("color")) { if (!COLORS.includes(body.color)) fail(400, "Unknown cover color."); out.color = body.color; }
  if (has("visibility")) { if (!["public", "unlisted"].includes(body.visibility)) fail(400, "Unknown visibility."); out.visibility = body.visibility; }
  if (has("registrationOpen")) out.registrationOpen = Boolean(body.registrationOpen);
  if (has("checkoutAfterMinutes")) {
    const n = Number(body.checkoutAfterMinutes);
    if (!CHECKOUT_CHOICES.includes(n)) fail(400, `Check-out wait must be one of ${CHECKOUT_CHOICES.join(", ")} minutes.`);
    out.checkoutAfterMinutes = n;
  }
  if (has("category") || !existing.category) out.category = CATEGORIES.includes(body.category) ? body.category : "General";
  return out;
}

function studentFields(b) {
  const m = String(b.studentId || "").trim().match(STUDENT_ID);
  if (!m) fail(400, "Student number should look like 2024-12345.");
  const first = tidyName(str(b.first, "Given name", { max: 60 }));
  const last = tidyName(str(b.last, "Surname", { max: 60 }));
  const middle = tidyInitial(b.middle);
  const suffix = SUFFIXES.includes(b.suffix) ? b.suffix : "";
  const section = str(b.section, "Section", { max: 30 }).toUpperCase().replace(/\s+/g, " ");
  return { id: `${m[1]}-${m[2]}`, last, first, middle, suffix, section };
}

// A 128-number face signature, or null when none was sent
function faceFrom(v) {
  if (v === undefined || v === null) return null;
  if (!Array.isArray(v) || v.length !== 128 || !v.every((x) => typeof x === "number" && Number.isFinite(x))) fail(400, "Invalid facial scan data.");
  return v;
}

function profileView(p) {
  if (!p) return null;
  const { faceDescriptor, ...rest } = p;
  return { ...rest, hasFace: Array.isArray(faceDescriptor) };
}

function addRegistration(d, event, student, extra = {}) {
  // The first entry stays; the name typed here only goes on this ticket
  if (!d.directory[student.id]) d.directory[student.id] = student;
  const going = counts(d, event.id).going;
  const reg = { id: newId(), eventId: event.id, code: newCode(), studentId: student.id, student, email: "", status: going < event.capacity ? "going" : "waitlist",
    createdAt: new Date().toISOString(), checkin: null, ...extra };
  d.registrations.push(reg);
  return reg;
}

/* ---------- check-in rules ---------- */
// A second scan this long after checking in checks the guest out; sooner, it's the same arrival seen twice.
// Each event's organizers pick the wait from CHECKOUT_CHOICES; events without one use the default.
export const CHECKOUT_AFTER_MINUTES = 30;
export const CHECKOUT_CHOICES = [15, 30, 45, 60, 90, 120];
export const CHECKOUT_AFTER_MS = CHECKOUT_AFTER_MINUTES * 60 * 1000;
const checkoutMinutes = (event) => (CHECKOUT_CHOICES.includes(event.checkoutAfterMinutes) ? event.checkoutAfterMinutes : CHECKOUT_AFTER_MINUTES);
function checkIn(data, event, body, canLearn) {
  const now = new Date().toISOString();
  const method = ["qr", "barcode", "ocr", "face", "confirmed", "manual"].includes(body.method) ? body.method : "manual";
  const confidence = typeof body.confidence === "number" ? Math.max(0, Math.min(1, body.confidence)) : null;
  const log = (outcome, studentId, extra = {}) =>
    data.logs.push({ uid: newId(), eventId: event.id, time: now, studentId: studentId || null, outcome, method, ...extra });

  let reg = null;
  let studentId = null;
  if (body.ticket) {
    const m = String(body.ticket).trim().match(TICKET);
    const found = m && data.registrations.find((r) => r.code === m[2]);
    if (!found) { log("unresolved", null); return { outcome: "unresolved", time: now }; }
    if (found.eventId !== event.id) {
      const other = data.events.find((e) => e.id === found.eventId);
      log("wrongevent", found.studentId);
      return { outcome: "wrongevent", time: now, student: noFace(data.directory[found.studentId]), otherEvent: other ? { id: other.id, title: other.title, startsAt: other.startsAt } : null };
    }
    reg = found;
    studentId = found.studentId;
  } else {
    const m = String(body.studentId || "").match(STUDENT_ID);
    if (!m) fail(400, "Send a ticket or a student number.");
    studentId = `${m[1]}-${m[2]}`;
    reg = data.registrations.find((r) => r.eventId === event.id && r.studentId === studentId && r.status !== "cancelled") || null;
  }

  const learned = resolveScan(data, event, body, method, studentId, canLearn);

  const student = noFace(data.directory[studentId]) || { id: studentId, last: "", first: "", middle: "", suffix: "", section: "" };
  if (!reg || reg.status === "cancelled") { log("notreg", studentId); return { outcome: "notreg", time: now, student }; }
  if (reg.status === "waitlist") { log("waitlist", studentId); return { outcome: "waitlist", time: now, student }; }
  if (reg.checkin) {
    // Scanned again: checks them out. Not within the first few minutes, so the same face or ID caught
    // twice at the gate isn't taken as leaving; and only once.
    if (reg.checkout) { log("dupout", studentId); return { outcome: "dupout", time: now, student, previous: reg.checkin, checkout: reg.checkout }; }
    const wait = checkoutMinutes(event);
    if (Date.parse(now) - Date.parse(reg.checkin.time) < wait * 60 * 1000) {
      log("dup", studentId);
      return { outcome: "dup", time: now, student, previous: reg.checkin, checkoutAfterMinutes: wait };
    }
    reg.checkout = { time: now, method };
    log("checkout", studentId);
    return { outcome: "checkout", time: now, student, checkin: reg.checkin, checkout: reg.checkout };
  }
  if (body.forceFull || counts(data, event.id).checkedIn >= event.capacity) { log("full", studentId); return { outcome: "full", time: now, student }; }
  reg.checkin = { time: now, method, confidence };
  log("approved", studentId, { confidence });
  return { outcome: "approved", time: now, student, checkin: reg.checkin, learned: Boolean(learned) };
}

/* ---------- OCR matching (see matcher.js) ---------- */
const MAX_SCANS = 3000;

function peopleFor(data, event) {
  const regs = new Map();
  for (const r of data.registrations) if (r.eventId === event.id && r.status !== "cancelled") regs.set(r.studentId, r);
  return Object.values(data.directory).map((s) => ({ id: s.id, weight: priorWeight(regs.get(s.id)), reg: regs.get(s.id) || null }));
}

function statusOf(reg) {
  if (!reg) return "notreg";
  if (reg.status === "waitlist") return "waitlist";
  return reg.checkout ? "out" : reg.checkin ? "inside" : "going";
}

function matchRead(data, event, body) {
  const read = digitsOf(body.read);
  if (!read.length || read.length > 20) fail(400, "Send the digits OCR read.");
  const conf = Array.isArray(body.conf) && body.conf.length === read.length && body.conf.every((c) => typeof c === "number")
    ? body.conf.map((c) => Math.max(0, Math.min(1, c))) : null;
  const model = ensureModel(data);
  const out = rank(peopleFor(data, event), read, conf, model);
  const scan = {
    id: newId(), eventId: event.id, time: new Date().toISOString(), read, conf, source: body.source === "demo" ? "demo" : "camera",
    decision: out.decision, pUnknown: out.pUnknown,
    candidates: out.candidates.map((c) => ({ id: c.id, p: c.p })),
    resolution: null, truth: null, rank: null, learned: null,
  };
  data.ocrScans.push(scan);
  if (data.ocrScans.length > MAX_SCANS) data.ocrScans.splice(0, data.ocrScans.length - MAX_SCANS);
  return {
    scanId: scan.id, read: pretty(read), decision: out.decision, pUnknown: out.pUnknown, thresholds: out.thresholds,
    candidates: out.candidates.map((c) => ({ p: c.p, status: statusOf(c.reg),
      student: noFace(data.directory[c.id]) || { id: c.id, last: "", first: "", middle: "", suffix: "", section: "" } })),
  };
}

// Euclidean distance matching helper
function euclideanDistance(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== 128 || b.length !== 128) return Infinity;
  let sum = 0;
  for (let i = 0; i < 128; i++) {
    const d = a[i] - b[i];
    sum += d * d;
  }
  return Math.sqrt(sum);
}

// Calibrated for selae_custom_face.onnx with face-test.html: same person up to 0.551, different people from 1.210
const FACE_AUTO_THRESHOLD = 0.70;
const FACE_CONFIRM_THRESHOLD = 0.90;

function matchFace(data, event, body) {
  const desc = body.descriptor;
  if (!Array.isArray(desc) || desc.length !== 128 || !desc.every((n) => typeof n === "number" && Number.isFinite(n))) {
    fail(400, "Send a valid 128-float face descriptor.");
  }

  const regs = new Map();
  for (const r of data.registrations) {
    if (r.eventId === event.id && r.status !== "cancelled") regs.set(r.studentId, r);
  }

  const scored = [];
  for (const s of Object.values(data.directory)) {
    const reg = regs.get(s.id) || null;
    const targetDesc = (reg && reg.faceDescriptor) || s.faceDescriptor;
    if (!targetDesc) continue;

    const dist = euclideanDistance(desc, targetDesc);
    // Convert distance [0, 1.0+] into a confidence score [0, 1]
    const p = Math.max(0, Math.min(1, 1 - dist / 1.0));
    scored.push({
      id: s.id,
      dist,
      p,
      status: statusOf(reg),
      student: s,
    });
  }

  scored.sort((a, b) => a.dist - b.dist);
  const candidates = scored.slice(0, 3);
  const top = candidates[0] || null;

  let decision = "reject";
  if (top) {
    if (top.dist <= FACE_AUTO_THRESHOLD) decision = "auto";
    else if (top.dist <= FACE_CONFIRM_THRESHOLD) decision = "confirm";
  }

  return {
    decision,
    candidates: candidates.map((c) => ({
      p: c.p,
      dist: Math.round(c.dist * 1000) / 1000,
      status: c.status,
      student: noFace(c.student),
    })),
  };
}

function resolveScan(data, event, body, method, studentId, canLearn) {
  if (!body.scanId) return null;
  const scan = (data.ocrScans || []).find((s) => s.id === body.scanId && s.eventId === event.id);
  if (!scan || (scan.resolution && scan.resolution !== "none")) return null;
  scan.resolution = method === "ocr" ? "auto" : method === "confirmed" ? "confirmed" : "manual";
  scan.truth = studentId;
  scan.rank = scan.candidates.findIndex((c) => c.id === studentId);
  // Demo reads are simulated, and the model is shared by every event, so only the venue laptop teaches it
  if (canLearn && scan.source !== "demo" && (method === "confirmed" || method === "manual")) scan.learned = learn(ensureModel(data), scan.read, studentId);
  return scan.learned;
}

function matcherSummary(data, eventId) {
  const model = ensureModel(data);
  const allScans = data.ocrScans.filter((s) => s.eventId === eventId);
  // Stats cover real reads only
  const scans = allScans.filter((s) => s.source !== "demo");
  const by = (k, v) => scans.filter((s) => s[k] === v).length;
  const labelled = scans.filter((s) => s.resolution === "confirmed" || s.resolution === "manual");
  return {
    corrections: model.corrections,
    updatedAt: model.updatedAt,
    thresholds: model.thresholds,
    digitAccuracy: { prior: digitAccuracy(null), now: digitAccuracy(model) },
    topConfusions: topConfusions(model),
    scans: {
      total: scans.length,
      auto: by("decision", "auto"), confirm: by("decision", "confirm"), reject: by("decision", "reject"),
      // Labelled reads
      labelled: labelled.length,
      top1: labelled.filter((s) => s.rank === 0).length,
      top3: labelled.filter((s) => s.rank >= 0).length,
      none: by("resolution", "none"),
      demo: allScans.length - scans.length,
    },
    recent: allScans.slice(-8).reverse().map((s) => ({ time: s.time, read: pretty(s.read), decision: s.decision, top: s.candidates[0] || null,
      resolution: s.resolution, truth: s.truth, learned: s.learned, demo: s.source === "demo" })),
  };
}

/* ---------- routing ---------- */
async function readBody(req) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > 64 * 1024) fail(413, "Request too large.");
    chunks.push(c);
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { fail(400, "Invalid JSON."); }
}

async function readImage(req, limit = 8 * 1024 * 1024) {
  const type = String(req.headers["content-type"] || "").split(";")[0].trim();
  if (!IMAGE_TYPES[type]) fail(415, "Upload a JPEG, PNG or WebP image.");
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > limit) fail(413, "That image is too large. Try one under 8 MB.");
    chunks.push(c);
  }
  const buf = Buffer.concat(chunks);
  const magic = buf.subarray(0, 12);
  const ok = (type === "image/jpeg" && magic[0] === 0xff && magic[1] === 0xd8)
    || (type === "image/png" && magic.toString("hex", 0, 8) === "89504e470d0a1a0a")
    || (type === "image/webp" && magic.toString("ascii", 0, 4) === "RIFF" && magic.toString("ascii", 8, 12) === "WEBP");
  if (!buf.length || !ok) fail(400, "That file isn't a readable image.");
  return { buf, ext: IMAGE_TYPES[type] };
}
const UPLOAD_NAME = /^[a-z0-9-]+\.(jpg|png|webp)$/;
const UPLOAD_TYPES = { jpg: "image/jpeg", png: "image/png", webp: "image/webp" };

function lanUrls(req) {
  const port = (req.headers.host || "").split(":")[1] || "";
  const urls = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === "IPv4" && !a.internal) urls.push(`http://${a.address}${port ? ":" + port : ""}`);
  }
  return urls;
}

/* ---------- notifications ---------- */
const MAX_NOTICES = 2000;
const DAY_MS = 86400000;
// A deactivated organization is deleted this many days later
export const DEACTIVATED_DAYS = 30;
function addNotice(d, to, item) {
  d.notices = d.notices || [];
  d.notices.push({ id: newId(), to: String(to).toLowerCase(), time: new Date().toISOString(), ...item });
  if (d.notices.length > MAX_NOTICES) d.notices.splice(0, d.notices.length - MAX_NOTICES);
}
// "Reyes, Ana" from their student profile, or their email
function personName(data, email) {
  const p = Object.values(data.profiles || {}).find((x) => x.email === email);
  return p ? `${p.first} ${p.last}` : email;
}

// For the signed-in account: its tickets, officer invitations, its orgs' events and officers, and followed calendars
function notificationsFor(data, req, body, role) {
  if (!req.user) return [];
  const now = Date.now();
  const DAY = 86400000;
  const items = [];
  const add = (time, item) => { const t = new Date(time).getTime(); if (t <= now && t > now - 30 * DAY) items.push({ time: new Date(t).toISOString(), ...item }); };
  const eventById = new Map(data.events.map((e) => [e.id, e]));
  const brief = (e) => ({ eventId: e.id, title: e.title });

  // This account's tickets
  for (const r of data.registrations) {
    if (r.userId !== req.user.id) continue;
    const e = eventById.get(r.eventId);
    if (!e) continue;
    const start = new Date(e.startsAt).getTime(), end = new Date(e.endsAt).getTime();
    if (r.status === "going" && r.promotedAt) add(r.promotedAt, { kind: "promoted", ...brief(e), code: r.code, text: `You're in! You moved off the waitlist for ${e.title}.` });
    else if (r.status === "going") add(r.createdAt, { kind: "registered", ...brief(e), code: r.code, text: `You're going to ${e.title}. Show your student ID at the entrance.` });
    else if (r.status === "waitlist") add(r.createdAt, { kind: "waitlist", ...brief(e), code: r.code, text: `You're on the waitlist for ${e.title}.` });
    if (r.status === "going" && !r.checkin && start > now && start - now < DAY) add(start - DAY, { kind: "soon", ...brief(e), code: r.code, text: `${e.title} starts within a day. Keep your student ID handy.` });
    if (r.checkin) add(r.checkin.time, { kind: "checkin", ...brief(e), code: r.code, text: `Checked in at ${e.title}. Enjoy!` });
    const photos = e.photos || [];
    if (r.checkin && photos.length && end < now) add(photos[photos.length - 1].uploadedAt, { kind: "photos", ...brief(e), text: photos.length === 1 ? `A photo from ${e.title} is up.` : `${photos.length} photos from ${e.title} are up.` });
  }

  // Officer invitations and roles, from orgs that are still active
  const orgById = new Map((data.orgs || []).filter((o) => !o.disabled).map((o) => [o.id, o]));
  for (const m of data.orgMembers || []) {
    const org = orgById.get(m.orgId);
    if (!org) continue;
    if (m.email === req.user.email && role.role === "student") {
      if (m.status === "invited") add(m.invitedAt, { kind: "invite", orgId: org.id, text: `${org.name} invited you to be ${roleWord(m)}${isOfficer(m) && m.position ? ` (${m.position})` : ""}. Open your profile to accept or decline.` });
      else if (m.acceptedAt) add(m.acceptedAt, { kind: "officer", orgId: org.id, text: isOfficer(m)
        ? `You're now an officer of ${org.name}. You can create and manage its events.` : `You're now a member of ${org.name}.` });
    }
    // The org account hears who accepted
    if (role.role === "org" && role.org.id === org.id && m.status === "active" && m.acceptedAt) {
      add(m.acceptedAt, { kind: "accepted", orgId: org.id, text: `${personName(data, m.email)} accepted your invitation and is now ${roleWord(m)}.` });
    }
  }

  // Notices sent to this account
  for (const n of data.notices || []) {
    if (n.to !== req.user.email) continue;
    const { id, to, time, ...item } = n;
    add(time, item);
  }

  // Events of the orgs this account runs or is an officer of
  for (const e of data.events) {
    if (!e.orgId || !req.orgIds.has(e.orgId) || e.simulated) continue;
    // A teammate created an event for the org
    if (e.createdBy && e.createdBy !== req.user.email && e.createdAt) {
      add(e.createdAt, { kind: "orgEvent", ...brief(e), host: true, text: `${personName(data, e.createdBy)} created ${e.title} for ${e.hostName}.` });
    }
    const regs = data.registrations.filter((r) => r.eventId === e.id && r.status !== "cancelled");
    const end = new Date(e.endsAt).getTime();
    if (regs.length && end > now) {
      const latest = regs.reduce((a, r) => (r.createdAt > a ? r.createdAt : a), regs[0].createdAt);
      const going = regs.filter((r) => r.status === "going").length, wait = regs.length - going;
      add(latest, { kind: "registrations", ...brief(e), host: true,
        text: `${e.title}: ${going} going${wait ? `, ${wait} on the waitlist` : ""}.` });
    }
    if (end < now && end > now - 7 * DAY && !(e.photos || []).length) add(end, { kind: "photosPrompt", ...brief(e), host: true, text: `${e.title} has ended. Add photos from the event for your guests.` });
  }

  // Calendars (hosts) this device follows
  const follows = new Set((Array.isArray(body.follow) ? body.follow : []).slice(0, 50).map((x) => String(x).toLowerCase()));
  for (const e of data.events) {
    if (e.visibility !== "public" || !e.hostName || !follows.has(e.hostName.toLowerCase())) continue;
    if (new Date(e.endsAt).getTime() < now) continue;
    add(e.createdAt, { kind: "newEvent", ...brief(e), text: `${e.hostName} posted ${e.title}.` });
  }

  return items.sort((a, b) => b.time.localeCompare(a.time)).slice(0, 40);
}

/* ---------- turnout forecast (see forecast.js) ---------- */
function historyKey(data, now) {
  const past = new Set(data.events.filter((e) => new Date(e.endsAt) < now).map((e) => e.id));
  let regs = 0, came = 0;
  for (const r of data.registrations) if (past.has(r.eventId)) { regs += r.status === "going"; came += Boolean(r.checkin); }
  return `${[...past].sort().join(",")}|${regs}|${came}`;
}

// venueLaptop: an offline venue laptop (SELAE_VENUE_LAPTOP=1) manages every event from localhost
// orgAccounts: makes the org's sign-in account and emails its temporary password (see orgAccounts.js)
export function createApi(store, { verify = supabaseVerifier(), superadmins = process.env.SELAE_SUPERADMINS,
  venueLaptop = process.env.SELAE_VENUE_LAPTOP === "1", orgAccounts = supabaseOrgAccounts(), signInLimits = createSignInLimits() } = {}) {
  const userFor = createAuth(verify);
  const admins = emailList(superadmins);
  let turnout = null, turnoutKey = "";
  const turnoutModel = () => {
    const now = new Date();
    const key = historyKey(store.data, now);
    if (!turnout || key !== turnoutKey) { turnout = trainTurnout(store.data, now); turnoutKey = key; }
    return turnout;
  };
  const forecastFor = (event, risk = DEFAULT_RISK) => {
    const model = turnoutModel();
    const regs = store.data.registrations.filter((r) => r.eventId === event.id);
    return forecastNow({ capacity: event.capacity, startsAt: event.startsAt, endsAt: event.endsAt, regs,
      preds: predictEvent(model, store.data, event), arrival: model.arrival, spread: model.spread, now: new Date(), risk });
  };
  const forecastSummary = (event) => {
    const m = turnoutModel();
    return {
      model: { ready: m.ready, trainedAt: m.trainedAt, events: m.events, examples: m.examples, simulated: m.simulated,
        baseRate: m.baseRate, holdout: m.holdout, weights: m.weights, spread: m.spread },
      arrival: m.arrival,
      spread: m.spread,
      preds: predictEvent(m, store.data, event),
      defaultRisk: DEFAULT_RISK,
    };
  };
  const findEvent = (id) => store.data.events.find((e) => e.id === id) || fail(404, "Event not found.");
  const saveUpload = (prefix, { buf, ext }) => {
    const name = `${prefix}-${newId()}.${ext}`.toLowerCase().replace(/[^a-z0-9.-]/g, "-");
    return store.putUpload(name, buf, UPLOAD_TYPES[ext]);
  };
  const removeUpload = (url) => {
    const name = String(url || "").split("/").pop();
    if (UPLOAD_NAME.test(name)) store.removeUpload(name);
  };
  /* A deactivated organization can't sign in or manage events, and is deleted, with its officers,
     DEACTIVATED_DAYS after it was deactivated unless the superadmin reactivates it. Its events stay. */
  const purgeDeactivated = (now = Date.now()) => {
    const orgs = store.data.orgs || [];
    // Deactivated before the countdown existed: the 30 days start now
    if (orgs.some((o) => o.disabled && !o.disabledAt)) {
      store.mutate(() => { for (const o of orgs) if (o.disabled && !o.disabledAt) o.disabledAt = new Date(now).toISOString(); });
    }
    const due = orgs.filter((o) => o.disabled && o.disabledAt && now - Date.parse(o.disabledAt) >= DEACTIVATED_DAYS * DAY_MS);
    if (!due.length) return [];
    const ids = new Set(due.map((o) => o.id));
    store.mutate((d) => {
      d.orgs = d.orgs.filter((o) => !ids.has(o.id));
      d.orgMembers = (d.orgMembers || []).filter((m) => !ids.has(m.orgId));
    });
    for (const o of due) {
      removeUpload(o.logo);
      removeUpload(o.cover);
      if (orgAccounts) orgAccounts.release({ email: o.email, orgId: o.id }).catch((e) => console.error("SELAE: couldn't release a deleted org's account.", e.message));
      console.log(`SELAE: deleted ${o.name}, deactivated ${DEACTIVATED_DAYS} days ago.`);
    }
    return [...ids];
  };
  const purgeLater = () => { try { purgeDeactivated(); } catch (e) { console.error("SELAE: couldn't delete deactivated organizations.", e.message); } };
  setTimeout(purgeLater, 1000).unref();
  setInterval(purgeLater, 3600e3).unref();

  const requireUser = (req) => req.user || fail(401, "Sign in first.");
  const requireSuperadmin = (req) => {
    const user = requireUser(req);
    if (roleOf(store.data, user, admins).role !== "superadmin") fail(403, "Only the superadmin can do that.");
    return user;
  };
  const requireOrg = (req) => {
    const user = requireUser(req);
    const { role, org } = roleOf(store.data, user, admins);
    if (role !== "org") fail(403, "Only organization accounts can do that.");
    return store.data.orgs.find((o) => o.id === org.id);
  };
  // Who the officer is, from their student profile when they have one
  const memberView = (m) => {
    const p = Object.values(store.data.profiles || {}).find((x) => x.email === m.email);
    return { id: m.id, email: m.email, status: m.status, role: isOfficer(m) ? "officer" : "member", position: isOfficer(m) ? m.position || "" : "",
      invitedAt: m.invitedAt, acceptedAt: m.acceptedAt || null,
      name: p ? `${p.last}, ${p.first}${p.middle ? ` ${p.middle}.` : ""}` : null, section: p ? p.section : null };
  };
  const membersOf = (orgId) => (store.data.orgMembers || []).filter((m) => m.orgId === orgId).map(memberView)
    .sort((a, b) => (a.status === b.status ? a.email.localeCompare(b.email) : a.status === "active" ? -1 : 1));
  const orgFields = (b) => {
    const name = str(b.name, "Organization name", { max: 80 }).replace(/\s+/g, " ");
    const email = str(b.email, "Official email", { max: 120 }).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, "That email address doesn't look right.");
    if (admins.includes(email)) fail(400, "That email belongs to a superadmin. Use the organization's own email.");
    if (Object.values(store.data.profiles || {}).some((p) => p.email === email)) {
      fail(409, "That email already has a student account. Use the organization's own email.");
    }
    if (b.type !== undefined && !ORG_TYPES[b.type]) fail(400, "Choose the kind of organization.");
    return { name, email, ...(b.type !== undefined ? { type: b.type } : {}) };
  };
  // Where the emailed sign-in link points
  const appUrl = (req) => process.env.SELAE_APP_URL || req.headers.origin || `http://${req.headers.host || "localhost:5173"}`;
  // A fresh temporary password, emailed to the org (or shown once to the superadmin when email can't be sent)
  const sendCredentials = async (req, org) => {
    if (!orgAccounts) return { emailed: false, reason: "Sign-in isn't set up on this server (Supabase in .env)." };
    return orgAccounts.provision({ email: org.email, orgId: org.id, orgName: org.name, appUrl: appUrl(req) });
  };
  const checkOrgUnique = ({ name, email }, exceptId = null) => {
    for (const o of store.data.orgs || []) {
      if (o.id === exceptId) continue;
      if (o.email === email) fail(409, `${o.name} already uses that email.`);
      if (o.name.toLowerCase() === name.toLowerCase()) fail(409, "An organization with that name already exists.");
    }
  };
  const requireManage = (req, event) => { if (!canManage(req, event)) fail(403, "Only this event's hosts can do that."); };

  const routes = [
    ["GET", /^\/api\/info$/, (req) => ({ isLocal: isLocal(req), lanUrls: lanUrls(req) })],

    // Before an account is made: is this student number still free? Answers only yes or no, never whose it is
    ["GET", /^\/api\/student-numbers\/([^/]+)$/, (req, [raw]) => {
      let typed = "";
      try { typed = decodeURIComponent(raw); } catch { /* bad encoding: fails the format check */ }
      const m = typed.trim().match(STUDENT_ID);
      if (!m) fail(400, "Student number should look like 2024-12345.");
      const id = `${m[1]}-${m[2]}`;
      const taken = Object.values(store.data.profiles || {}).some((p) => p.studentId === id && (!req.user || p.userId !== req.user.id));
      return { available: !taken };
    }],

    /* ---------- signing in with a password or an emailed code, at most 5 wrong tries (signInLimits.js) ---------- */
    ["POST", /^\/api\/auth\/password$/, async (req) => {
      const b = await readBody(req);
      return signInLimits.password(b.email, typeof b.password === "string" ? b.password : "");
    }],
    ["POST", /^\/api\/auth\/code-sent$/, async (req) => {
      const b = await readBody(req);
      return signInLimits.codeSent(b.email, b.type);
    }],
    ["POST", /^\/api\/auth\/verify-code$/, async (req) => {
      const b = await readBody(req);
      return signInLimits.verifyCode(b.email, b.code, b.type);
    }],

    ["GET", /^\/api\/me$/, (req) => {
      if (!req.user) return { user: null };
      const profile = (store.data.profiles || {})[req.user.id];
      const role = roleOf(store.data, req.user, admins);
      // Officer roles and open invitations, from organizations that are still active
      const orgById = new Map((store.data.orgs || []).filter((o) => !o.disabled).map((o) => [o.id, o]));
      const mine = role.role === "student"
        ? (store.data.orgMembers || []).filter((m) => m.email === req.user.email && orgById.has(m.orgId)) : [];
      const brief = (m) => ({ id: orgById.get(m.orgId).id, name: orgById.get(m.orgId).name });
      return { user: { ...req.user, ...role, profile: profileView(profile), mustChangePassword: req.user.tempPassword,
        hostsFor: hostOrgs(store.data, req.user, admins).map((o) => ({ id: o.id, name: o.name })),
        // This account's own tickets, newest first, so a shared browser never shows someone else's
        tickets: store.data.registrations.filter((r) => r.userId === req.user.id)
          .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
          .map((r) => ({ code: r.code, eventId: r.eventId })),
        // Events this account was checked in at (the simulated history isn't anyone's)
        eventsAttended: store.data.registrations.filter((r) => r.userId === req.user.id && r.checkin).length,
        officerOf: mine.filter((m) => m.status === "active" && isOfficer(m)).map((m) => ({ ...brief(m), position: m.position || "" })),
        memberOf: mine.filter((m) => m.status === "active" && !isOfficer(m)).map(brief),
        invites: mine.filter((m) => m.status === "invited").map((m) => ({ id: m.id, org: brief(m), role: isOfficer(m) ? "officer" : "member", position: m.position || "" })) } };
    }],

    // The events this account was checked in at, newest first: for the profile's "Events attended" tab
    ["GET", /^\/api\/me\/attended$/, (req) => {
      const user = requireUser(req);
      const byId = new Map(store.data.events.map((e) => [e.id, e]));
      const orgName = new Map((store.data.orgs || []).map((o) => [o.id, o.name]));
      const events = store.data.registrations
        .filter((r) => r.userId === user.id && r.checkin && byId.has(r.eventId))
        .map((r) => {
          const e = byId.get(r.eventId);
          return { eventId: e.id, title: e.title, category: e.category || "General", venue: e.venue || "", startsAt: e.startsAt, endsAt: e.endsAt,
            hostName: (e.orgId && orgName.get(e.orgId)) || e.hostName || "", coverImage: e.coverImage || null,
            code: r.code, checkedInAt: r.checkin.time, method: r.checkin.method, walkIn: Boolean(r.walkIn) };
        })
        .sort((a, b) => String(b.startsAt).localeCompare(String(a.startsAt)));
      return { total: events.length, events };
    }],

    // Sets the signed-in person's own password, which also ends a temporary one
    ["POST", /^\/api\/me\/password$/, async (req) => {
      const user = requireUser(req);
      if (!orgAccounts) fail(503, "Sign-in isn't set up on this server.");
      const { password } = await readBody(req);
      if (typeof password !== "string" || password.length < 8) fail(400, "Use at least 8 characters.");
      if (password.length > 72) fail(400, "Use 72 characters or fewer.");
      if (!/[A-Za-z]/.test(password) || !/\d/.test(password)) fail(400, "Use both letters and numbers.");
      try { await orgAccounts.setPassword(user.id, password); } catch (e) { fail(400, e.message); }
      userFor.forget(req);
      return { ok: true };
    }],

    // The signed-in student's own details, filled in once and reused for every event
    ["PUT", /^\/api\/me\/profile$/, async (req) => {
      const user = requireUser(req);
      // Only students have one; the school admin and org accounts are staff
      if (roleOf(store.data, user, admins).role !== "student") fail(403, "Only student accounts have a student profile.");
      const b = await readBody(req);
      const student = studentFields(b);
      const face = faceFrom(b.faceDescriptor);
      // A new face scan needs the data privacy consent (RA 10173); when it was given is kept as the record
      if (face && b.faceConsent !== true) fail(400, "Agree to the data privacy notice before saving your face scan.");
      const taken = Object.values(store.data.profiles || {}).find((p) => p.studentId === student.id && p.userId !== user.id);
      if (taken) fail(409, "Another account already uses this student number. If it's yours, ask an organizer for help.");
      return store.mutate((d) => {
        d.profiles = d.profiles || {};
        const before = d.profiles[user.id];
        const { id: studentId, ...name } = student;
        const now = new Date().toISOString();
        // signInWith: how the account signed in when it saved the profile ("google" or "email"), for the records
        d.profiles[user.id] = { id: user.id, userId: user.id, email: user.email, signInWith: user.viaGoogle ? "google" : "email", studentId, ...name,
          faceDescriptor: face || (before && before.faceDescriptor) || null,
          faceConsentAt: face ? now : (before && before.faceConsentAt) || null, updatedAt: now };
        if (face) {
          const ended = new Set(d.events.filter((e) => Date.now() > new Date(e.endsAt).getTime()).map((e) => e.id));
          for (const r of d.registrations) if (r.userId === user.id && !ended.has(r.eventId)) r.faceDescriptor = face;
        }
        return { profile: profileView(d.profiles[user.id]) };
      });
    }],

    /* ---------- org account: profile photo and cover ---------- */
    ["POST", /^\/api\/org\/image\/(logo|cover)$/, async (req, [kind]) => {
      const org = requireOrg(req);
      const url = await saveUpload(`org-${org.id}-${kind}`, await readImage(req));
      const old = org[kind];
      store.mutate(() => { org[kind] = url; });
      removeUpload(old);
      return { org: { id: org.id, name: org.name, logo: org.logo || null, cover: org.cover || null } };
    }],
    ["DELETE", /^\/api\/org\/image\/(logo|cover)$/, (req, [kind]) => {
      const org = requireOrg(req);
      const old = org[kind];
      store.mutate(() => { delete org[kind]; });
      removeUpload(old);
      return { org: { id: org.id, name: org.name, logo: org.logo || null, cover: org.cover || null } };
    }],

    /* ---------- org account: officers ---------- */
    ["GET", /^\/api\/org\/members$/, (req) => {
      const org = requireOrg(req);
      return { org: { id: org.id, name: org.name }, members: membersOf(org.id) };
    }],

    ["POST", /^\/api\/org\/members$/, async (req) => {
      const org = requireOrg(req);
      const b = await readBody(req);
      const email = str(b.email, "Email", { max: 120 }).toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, "That email address doesn't look right.");
      if (email === org.email) fail(400, "That's this organization's own account.");
      if (admins.includes(email) || (store.data.orgs || []).some((o) => o.email === email)) fail(400, "That email is an admin or organization account, not a student.");
      const existing = (store.data.orgMembers || []).find((m) => m.orgId === org.id && m.email === email);
      if (!["officer", "member"].includes(b.role)) fail(400, "Choose Officer or Member.");
      const position = b.role === "officer" ? str(b.position, "Position", { max: 60 }).replace(/\s+/g, " ") : "";
      if (existing) fail(409, existing.status === "active" ? `That student is already ${roleWord(existing)}.` : "That student already has an invitation.");
      return store.mutate((d) => {
        d.orgMembers = d.orgMembers || [];
        const member = { id: newId(), orgId: org.id, email, status: "invited", role: b.role, position, invitedAt: new Date().toISOString() };
        d.orgMembers.push(member);
        return { member: memberView(member) };
      });
    }],

    // Removes an officer or member, or takes back an invitation
    ["DELETE", /^\/api\/org\/members\/([\w-]+)$/, (req, [id]) => {
      const org = requireOrg(req);
      const member = (store.data.orgMembers || []).find((m) => m.id === id && m.orgId === org.id) || fail(404, "That person isn't in this organization.");
      return store.mutate((d) => {
        d.orgMembers = d.orgMembers.filter((m) => m !== member);
        if (member.status === "active") addNotice(d, member.email, { kind: "removed", orgId: org.id, text: `${org.name} removed you as ${roleWord(member)}.` });
        return { removed: true };
      });
    }],

    // The invited student answers
    ["POST", /^\/api\/me\/invites\/([\w-]+)\/(accept|decline)$/, (req, [id, answer]) => {
      const user = requireUser(req);
      const member = (store.data.orgMembers || []).find((m) => m.id === id && m.email === user.email && m.status === "invited")
        || fail(404, "That invitation is no longer open.");
      if (roleOf(store.data, user, admins).role !== "student") fail(403, "Only student accounts can join an organization.");
      return store.mutate((d) => {
        if (answer === "accept") Object.assign(member, { status: "active", userId: user.id, acceptedAt: new Date().toISOString() });
        else {
          d.orgMembers = d.orgMembers.filter((m) => m !== member);
          const org = d.orgs.find((o) => o.id === member.orgId);
          if (org) addNotice(d, org.email, { kind: "declined", orgId: org.id, text: `${personName(d, user.email)} declined your invitation to be ${roleWord(member)}.` });
        }
        return { ok: true };
      });
    }],

    /* ---------- superadmin: organizations report ---------- */
    // Every real event (not the simulated history) that starts between from and to, with its counts only:
    // no student names or details leave the server for this. The page and the PDF do the totals.
    ["GET", /^\/api\/admin\/report$/, (req, _m, url) => {
      requireSuperadmin(req);
      const from = Date.parse(url.searchParams.get("from") || ""), to = Date.parse(url.searchParams.get("to") || "");
      if (Number.isNaN(from) || Number.isNaN(to) || to < from) fail(400, "Choose a start and an end date.");
      if (to - from > 3 * 366 * DAY_MS) fail(400, "Choose a period of three years or less.");
      const d = store.data;
      const now = Date.now();
      const byEvent = new Map();
      for (const r of d.registrations) {
        const c = byEvent.get(r.eventId) || { registered: 0, going: 0, waitlist: 0, cancelled: 0, attended: 0, walkIns: 0 };
        if (r.status === "cancelled") c.cancelled++;
        else { c.registered++; if (r.status === "going") c.going++; else if (r.status === "waitlist") c.waitlist++; }
        if (r.checkin) c.attended++;
        if (r.walkIn) c.walkIns++;
        byEvent.set(r.eventId, c);
      }
      const events = d.events
        .filter((e) => !e.simulated && Date.parse(e.startsAt) >= from && Date.parse(e.startsAt) <= to)
        .map((e) => ({
          id: e.id, orgId: e.orgId || null, hostName: e.hostName || null, title: e.title, category: e.category || "General",
          startsAt: e.startsAt, endsAt: e.endsAt, capacity: e.capacity, isPast: Date.parse(e.endsAt) < now,
          ...(byEvent.get(e.id) || { registered: 0, going: 0, waitlist: 0, cancelled: 0, attended: 0, walkIns: 0 }),
        }))
        .sort((a, b) => a.startsAt.localeCompare(b.startsAt));
      const orgs = (d.orgs || []).map((o) => ({ id: o.id, name: o.name, type: o.type || null, disabled: Boolean(o.disabled), disabledAt: o.disabledAt || null }));
      // Who made it, printed on the PDF (taken from the sign-in, not from anything the page sends)
      const generatedBy = { name: req.user.name || "", email: req.user.email, role: "Superadmin" };
      return { from: new Date(from).toISOString(), to: new Date(to).toISOString(), generatedAt: new Date(now).toISOString(), generatedBy, orgs, events };
    }],

    /* ---------- superadmin: organizations ---------- */
    ["GET", /^\/api\/admin\/orgs$/, (req) => {
      requireSuperadmin(req);
      const d = store.data;
      const now = Date.now();
      return { orgs: [...(d.orgs || [])].sort((a, b) => (Boolean(a.disabled) - Boolean(b.disabled)) || a.name.localeCompare(b.name)).map((o) => ({ ...o,
        events: d.events.filter((e) => e.orgId === o.id).length,
        upcoming: d.events.filter((e) => e.orgId === o.id && new Date(e.endsAt).getTime() > now).length,
        officers: (d.orgMembers || []).filter((m) => m.orgId === o.id && m.status === "active" && isOfficer(m)).length })) };
    }],

    ["POST", /^\/api\/admin\/orgs$/, async (req) => {
      const user = requireSuperadmin(req);
      const b = await readBody(req);
      if (b.type === undefined) fail(400, "Choose the kind of organization.");
      const fields = orgFields(b);
      checkOrgUnique(fields);
      const org = { id: newId(), ...fields, disabled: false, createdAt: new Date().toISOString(), createdBy: user.email };
      let credentials;
      try { credentials = await sendCredentials(req, org); } catch (e) { fail(502, e.message); }
      store.mutate((d) => { d.orgs = d.orgs || []; d.orgs.push(org); });
      return { org, credentials };
    }],

    // Rename, change the official Gmail (new officers), or disable and enable
    ["PATCH", /^\/api\/admin\/orgs\/([\w-]+)$/, async (req, [id]) => {
      requireSuperadmin(req);
      const org = (store.data.orgs || []).find((o) => o.id === id) || fail(404, "Organization not found.");
      const b = await readBody(req);
      const sameEmail = !b.email || String(b.email).trim().toLowerCase() === org.email;
      const fields = sameEmail ? { ...orgFields({ name: org.name, ...b, email: "x@x.x" }), email: org.email } : orgFields({ name: org.name, ...b });
      checkOrgUnique(fields, id);
      let credentials = null;
      if (!sameEmail) {
        const before = org.email;
        try { credentials = await sendCredentials(req, { ...org, ...fields }); } catch (e) { fail(502, e.message); }
        if (orgAccounts) orgAccounts.release({ email: before, orgId: org.id }).catch((e) => console.error("SELAE: couldn't release the old org account.", e.message));
      }
      store.mutate(() => {
        Object.assign(org, fields, { updatedAt: new Date().toISOString() });
        if (typeof b.disabled === "boolean" && b.disabled !== Boolean(org.disabled)) {
          org.disabled = b.disabled;
          // The countdown to deletion starts on deactivating and stops on reactivating
          if (b.disabled) org.disabledAt = new Date().toISOString();
          else delete org.disabledAt;
        }
      });
      return { org, credentials };
    }],

    // A new temporary password for an org that lost theirs
    ["POST", /^\/api\/admin\/orgs\/([\w-]+)\/password$/, async (req, [id]) => {
      requireSuperadmin(req);
      const org = (store.data.orgs || []).find((o) => o.id === id) || fail(404, "Organization not found.");
      try { return { credentials: await sendCredentials(req, org) }; } catch (e) { fail(502, e.message); }
    }],

    ["GET", /^\/api\/events$/, (req) => {
      const d = store.data;
      return d.events
        .filter((e) => e.visibility === "public" || canManage(req, e))
        .map((e) => publicEvent(d, req, e))
        .sort((a, b) => (a.isPast - b.isPast) || (a.isPast ? b.startsAt.localeCompare(a.startsAt) : a.startsAt.localeCompare(b.startsAt)));
    }],

    ["POST", /^\/api\/events$/, async (req) => {
      const user = requireUser(req);
      const orgs = hostOrgs(store.data, user, admins);
      if (!orgs.length) fail(403, "Only organizations and their officers can create events.");
      const body = await readBody(req);
      const org = body.orgId ? orgs.find((o) => o.id === body.orgId) || fail(403, "You can't host events for that organization.")
        : orgs.length === 1 ? orgs[0] : fail(400, "Choose which organization hosts this event.");
      const { hostName, ...fields } = eventFields(body);
      const hostKey = newCode(16);
      const event = store.mutate((d) => {
        const e = { id: newId(), description: "", color: "gold", visibility: "public", registrationOpen: true,
          ...fields, orgId: org.id, hostName: org.name, createdBy: user.email,
          hostKeyHash: hashKey(hostKey), createdAt: new Date().toISOString() };
        d.events.push(e);
        return e;
      });
      return { event: { ...publicEvent(store.data, req, event), canManage: true }, hostKey };
    }],

    ["GET", /^\/api\/events\/([\w-]+)$/, (req, [id]) => publicEvent(store.data, req, findEvent(id))],

    ["PATCH", /^\/api\/events\/([\w-]+)$/, async (req, [id]) => {
      const event = findEvent(id);
      requireManage(req, event);
      const fields = eventFields(await readBody(req), event);
      if (event.orgId) delete fields.hostName;
      const going = counts(store.data, id).going;
      if (fields.capacity !== undefined && fields.capacity < going) fail(409, `${going} people are already going, so capacity can't be lower than that.`);
      store.mutate(() => Object.assign(event, fields));
      return publicEvent(store.data, req, event);
    }],

    // Cover photo
    ["POST", /^\/api\/events\/([\w-]+)\/cover$/, async (req, [id]) => {
      const event = findEvent(id);
      requireManage(req, event);
      const url = await saveUpload(`${id}-cover`, await readImage(req));
      const old = event.coverImage;
      store.mutate(() => { event.coverImage = url; });
      removeUpload(old);
      return publicEvent(store.data, req, event);
    }],
    ["DELETE", /^\/api\/events\/([\w-]+)\/cover$/, (req, [id]) => {
      const event = findEvent(id);
      requireManage(req, event);
      const old = event.coverImage;
      store.mutate(() => { delete event.coverImage; });
      removeUpload(old);
      return publicEvent(store.data, req, event);
    }],

    // Event photos
    ["POST", /^\/api\/events\/([\w-]+)\/photos$/, async (req, [id]) => {
      const event = findEvent(id);
      requireManage(req, event);
      if (Date.now() < new Date(event.endsAt).getTime()) fail(409, "Photos open once the event has ended.");
      if ((event.photos || []).length >= MAX_PHOTOS) fail(409, `An event can have up to ${MAX_PHOTOS} photos.`);
      const url = await saveUpload(`${id}-photo`, await readImage(req));
      const photo = { id: newId(), url, uploadedAt: new Date().toISOString() };
      store.mutate(() => { event.photos = [...(event.photos || []), photo]; });
      return photo;
    }],
    ["DELETE", /^\/api\/events\/([\w-]+)\/photos\/([\w-]+)$/, (req, [id, photoId]) => {
      const event = findEvent(id);
      requireManage(req, event);
      const photo = (event.photos || []).find((p) => p.id === photoId) || fail(404, "Photo not found.");
      store.mutate(() => { event.photos = event.photos.filter((p) => p.id !== photoId); });
      removeUpload(photo.url);
      return { ok: true };
    }],

    // Notifications
    ["POST", /^\/api\/notifications$/, async (req) => {
      const b = await readBody(req);
      return { now: new Date().toISOString(), items: notificationsFor(store.data, req, b, req.user ? roleOf(store.data, req.user, admins) : null) };
    }],

    ["POST", /^\/api\/events\/([\w-]+)\/register$/, async (req, [id]) => {
      const event = findEvent(id);
      const pub = publicEvent(store.data, req, event);
      if (!pub.registrationOpen) fail(409, pub.isPast ? "This event has already ended." : "Registration is closed for this event.");
      // A signed-in student, with the details and face from their profile
      const user = requireUser(req);
      if (roleOf(store.data, user, admins).role !== "student") fail(403, "Sign in with a student account to register.");
      const profile = (store.data.profiles || {})[user.id] || fail(409, "Set up your student profile first.");
      if (!Array.isArray(profile.faceDescriptor)) fail(409, "Scan your face in your profile first.");
      const { id: _pid, userId: _uid, email: _email, signInWith: _via, studentId, faceDescriptor, faceConsentAt: _consent, updatedAt: _at, ...name } = profile;
      const student = { id: studentId, ...name };

      const existing = store.data.registrations.find((r) => r.eventId === id && r.studentId === studentId && r.status !== "cancelled");
      if (existing) {
        // Their own ticket comes back on any device; nobody else's does
        if (existing.userId !== user.id) fail(409, "This student number is already registered for this event. Ask the organizer at the gate.");
        return { existing: true, ticket: ticketView(store.data, req, existing) };
      }

      return store.mutate((d) => {
        const reg = addRegistration(d, event, student, { email: user.email, userId: user.id, faceDescriptor: faceDescriptor || null });
        return { existing: false, ticket: ticketView(d, req, reg) };
      });
    }],

    // Student added at the gate, even after registration closes
    ["POST", /^\/api\/events\/([\w-]+)\/walkin$/, async (req, [id]) => {
      const event = findEvent(id);
      requireManage(req, event);
      const b = await readBody(req);
      const student = studentFields(b);
      return store.mutate((d) => {
        const known = d.registrations.some((r) => r.eventId === id && r.studentId === student.id && r.status !== "cancelled");
        if (!known) addRegistration(d, event, student, { walkIn: true });
        return { ...checkIn(d, event, { studentId: student.id, method: "manual", scanId: b.scanId }, isLocal(req)), added: !known };
      });
    }],

    ["GET", /^\/api\/tickets\/([A-Z2-9]{10})$/, (req, [code]) => {
      const reg = store.data.registrations.find((r) => r.code === code) || fail(404, "Ticket not found.");
      return ticketView(store.data, req, reg);
    }],

    ["POST", /^\/api\/tickets\/([A-Z2-9]{10})\/cancel$/, (req, [code]) => {
      const reg = store.data.registrations.find((r) => r.code === code) || fail(404, "Ticket not found.");
      if (reg.status === "cancelled") return ticketView(store.data, req, reg);
      if (reg.checkin) fail(409, "You've already checked in, so this registration can't be cancelled.");
      return store.mutate((d) => {
        const wasGoing = reg.status === "going";
        reg.status = "cancelled";
        const event = d.events.find((e) => e.id === reg.eventId);
        // Promote from waitlist
        if (wasGoing && event && Date.now() <= new Date(event.endsAt).getTime() && counts(d, reg.eventId).going < event.capacity) {
          const next = d.registrations
            .filter((r) => r.eventId === reg.eventId && r.status === "waitlist")
            .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
          if (next) { next.status = "going"; next.promotedAt = new Date().toISOString(); next.promotedBy = "cancellation"; }
        }
        return ticketView(d, req, reg);
      });
    }],

    ["GET", /^\/api\/events\/([\w-]+)\/manage$/, (req, [id], url) => {
      const event = findEvent(id);
      requireManage(req, event);
      const d = store.data;
      if (url.searchParams.get("rev") === String(d.rev)) return { unchanged: true, rev: d.rev, now: new Date().toISOString() };
      const regs = d.registrations.filter((r) => r.eventId === id);
      return {
        rev: d.rev,
        now: new Date().toISOString(),
        event: publicEvent(d, req, event),
        registrations: regs.map(regView),
        logs: d.logs.filter((l) => l.eventId === id).sort((a, b) => b.time.localeCompare(a.time)),
        directory: Object.values(d.directory).map(noFace),
        matcher: matcherSummary(d, id),
        forecast: forecastSummary(event),
      };
    }],

    ["POST", /^\/api\/events\/([\w-]+)\/checkin$/, async (req, [id]) => {
      const event = findEvent(id);
      requireManage(req, event);
      const body = await readBody(req);
      return store.mutate((d) => checkIn(d, event, body, isLocal(req)));
    }],

    ["POST", /^\/api\/events\/([\w-]+)\/log$/, async (req, [id]) => {
      const event = findEvent(id);
      requireManage(req, event);
      const b = await readBody(req);
      if (b.outcome !== "unresolved") fail(400, "Only unreadable scans can be logged directly.");
      store.mutate((d) => {
        d.logs.push({ uid: newId(), eventId: id, time: new Date().toISOString(), studentId: null, outcome: "unresolved",
          method: ["qr", "barcode", "ocr", "face"].includes(b.method) ? b.method : "ocr" });
        const scan = b.scanId && (d.ocrScans || []).find((s) => s.id === b.scanId && s.eventId === id);
        if (scan && !scan.resolution) scan.resolution = "none";
      });
      return { ok: true };
    }],

    // OCR match
    ["POST", /^\/api\/events\/([\w-]+)\/match$/, async (req, [id]) => {
      const event = findEvent(id);
      requireManage(req, event);
      const body = await readBody(req);
      return store.mutate((d) => matchRead(d, event, body));
    }],

    // Face match
    ["POST", /^\/api\/events\/([\w-]+)\/match-face$/, async (req, [id]) => {
      const event = findEvent(id);
      requireManage(req, event);
      const body = await readBody(req);
      return matchFace(store.data, event, body);
    }],

    // Reset matcher
    ["POST", /^\/api\/matcher\/reset$/, (req) => {
      const admin = req.user && roleOf(store.data, req.user, admins).role === "superadmin";
      if (!req.isLaptop && !admin) fail(403, "Only the superadmin can reset the matcher.");
      store.mutate((d) => { const t = d.matcher ? d.matcher.thresholds : undefined; d.matcher = emptyModel(); if (t) d.matcher.thresholds = t; });
      return { ok: true };
    }],

    ["POST", /^\/api\/events\/([\w-]+)\/registrations\/([\w-]+)\/promote$/, async (req, [id, regId]) => {
      const event = findEvent(id);
      requireManage(req, event);
      const reg = store.data.registrations.find((r) => r.id === regId && r.eventId === id) || fail(404, "Registration not found.");
      if (reg.status !== "waitlist") fail(409, "Only waitlisted guests can be moved to going.");
      const b = await readBody(req);
      if (!b.force && counts(store.data, id).going >= event.capacity) fail(409, "This event is full. Confirm to go over capacity.");
      store.mutate(() => { reg.status = "going"; reg.promotedAt = new Date().toISOString(); reg.promotedBy = "organizer"; });
      return { ok: true };
    }],

    // Waitlist release
    ["POST", /^\/api\/events\/([\w-]+)\/release$/, async (req, [id]) => {
      const event = findEvent(id);
      requireManage(req, event);
      const b = await readBody(req);
      const risk = typeof b.risk === "number" && b.risk > 0 && b.risk < 0.5 ? b.risk : DEFAULT_RISK;
      const f = forecastFor(event, risk);
      const k = Number.isInteger(b.count) ? Math.min(b.count, f.release) : f.release;
      if (k < 1) fail(409, f.ended ? "This event has already ended." : "The forecast doesn't leave room for anyone else at that risk.");
      const ids = new Set(f.waitlistOrder.slice(0, k));
      const now = new Date().toISOString();
      store.mutate((d) => {
        for (const r of d.registrations) if (ids.has(r.id) && r.status === "waitlist") {
          r.status = "going"; r.promotedAt = now; r.promotedBy = "forecast";
        }
      });
      return { released: ids.size, overflow: f.steps[k].overflow, empty: f.steps[k].empty };
    }],
  ];

  // The tests run the deletion of deactivated organizations themselves, at a time they choose
  handle.purgeDeactivated = purgeDeactivated;
  return handle;
  async function handle(req, res, next) {
    const url = new URL(req.url, "http://x");
    const upload = url.pathname.match(/^\/uploads\/([^/]+)$/);
    if (upload && req.method === "GET") {
      let name = "";
      try { name = decodeURIComponent(upload[1]); } catch { /* bad encoding: 404 below */ }
      if (!UPLOAD_NAME.test(name)) { res.statusCode = 404; res.end(); return true; }
      if (!store.uploadsDir) { res.statusCode = 302; res.setHeader("Location", store.uploadUrl(name)); res.end(); return true; }
      const file = path.join(store.uploadsDir, name);
      if (!fs.existsSync(file)) { res.statusCode = 404; res.end(); return true; }
      res.setHeader("Content-Type", UPLOAD_TYPES[name.split(".").pop()]);
      res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      fs.createReadStream(file).on("error", () => { if (!res.headersSent) res.statusCode = 500; res.end(); }).pipe(res);
      return true;
    }
    if (!url.pathname.startsWith("/api/")) return next ? next() : false;
    const send = (status, payload) => {
      res.statusCode = status;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.end(JSON.stringify(payload));
    };
    try {
      req.isLaptop = venueLaptop && isLocal(req);
      const user = await userFor(req);
      req.user = user && user.tempPassword && !/^\/api\/me(\/password)?$/.test(url.pathname) ? null : user;
      req.orgIds = new Set(hostOrgs(store.data, req.user, admins).map((o) => o.id));
      for (const [method, re, fn] of routes) {
        const m = url.pathname.match(re);
        if (!m) continue;
        if (req.method !== method) continue;
        send(200, await fn(req, m.slice(1), url));
        return true;
      }
      send(404, { error: "Not found." });
    } catch (e) {
      if (e instanceof HttpError) send(e.status, { error: e.message });
      else if (e instanceof SignInError) send(e.status, { error: e.message, ...e.extra });
      else if (e instanceof SignInUnavailable) send(503, { error: e.message });
      else { console.error(e); send(500, { error: "Something went wrong on the server." }); }
    }
    return true;
  };
}
