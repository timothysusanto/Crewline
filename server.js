"use strict";

/**
 * Crewline — webhook skeleton (build step 1 of backend-build-scope.md).
 *
 * Proves the pipe: WhatsApp message -> Meta Cloud API -> this webhook ->
 * sender lookup -> reply through the Send API. Nothing else.
 */

const express = require("express");
const crypto = require("crypto");
const path = require("path");
const { verifyMetaSignature } = require("./verifySignature");
const { sendText, sendButtons, setChannelResolver } = require("./whatsapp");
const { handleTelegramUpdate, verifyTelegramSecret } = require("./telegramWebhook");
const telegramClient = require("./telegramClient");
const { handleIncoming } = require("./router");
const payPrivacy = require("./payPrivacy");
const { buildStores } = require("./stores");
const { InMemoryPendingActions } = require("./pendingActions");
const { normalizeGeofence, slugifySiteId, MIN_RADIUS_METERS, MAX_RADIUS_METERS } = require("./siteStore");
const { verify: verifyLink, isConfigured: linksConfigured } = require("./signedLinks");
const { gridModel, nextWeekStart, notifyManagers, wantsAvailabilityPing } = require("./availabilityCapture");
const { normalizeDays, declaredCellCount, isSubmitted } = require("./availabilityStore");
const { weekStartOf, weekDates, BLOCKS, DAY_KEYS, normalizeBlocks } = require("./availabilityBlocks");

// Multi-venue: every dashboard request carries req.tenantId, resolved from
// the dashboard key by requireDashboardKey. MANAGER_DASHBOARD_PASSWORD is the
// admin key: it opens the original venue below AND the /api/admin routes that
// create new venues. Each new venue gets its own random key.
const ADMIN_TENANT_ID = process.env.ADMIN_TENANT_ID || "demo-venue";
const DEFAULT_STAFF_LIMIT = 15;

const app = express();
const {
  staffStore, tenantStore, siteStore, availabilityStore,
  shiftsStore, rosterStore, backend,
} = buildStores();
const pendingActions = new InMemoryPendingActions();
const deps = {
  staffStore, tenantStore, siteStore, availabilityStore,
  shiftsStore, rosterStore, pendingActions,
};

console.log(`[startup] data backend: ${backend}`);

// DEMO_SEED=1 with the in-memory backend fills a believable week so the pages
// can be looked at locally. Never runs against Firestore.
if (backend === "in-memory" && process.env.DEMO_SEED === "1") {
  require("./demoSeed").seedDemo({ staffStore, rosterStore, shiftsStore, tenantStore, siteStore })
    .then(() => console.log("[startup] demo data seeded"))
    .catch((err) => console.error("[startup] demo seed failed:", err));
}

// Telegram is the primary channel: any message addressed to a phone number goes
// to that person's linked Telegram chat; WhatsApp is only the fallback (see
// whatsapp.js). Bots can't initiate, so someone who hasn't linked yet is
// unreachable until they message the bot once.
// A made-up venue for sales demos, kept current (see demoCafe.js). Firestore only.
if (backend === "firestore") {
  const keepDemo = () => require("./demoCafe").ensureDemoCafe({ staffStore, rosterStore, tenantStore, db: require("./firebase").getFirestoreDb() })
    .then((r) => { if (r.shiftsAdded) console.log(`[demo] Demo Cafe refreshed: ${r.shiftsAdded} shifts added`); })
    .catch((err) => console.error("[demo] Demo Cafe not refreshed:", err.message));
  keepDemo();
  setInterval(keepDemo, 12 * 60 * 60 * 1000).unref();
}

setChannelResolver(async (phone) => (await staffStore.findByPhone(phone))?.telegramChatId || null);

// Weekly availability pings ("what can you work next week?") — checked hourly.
// This used to ride on the staffing-request engine's 30-second tick; hourly is
// plenty and keeps Firestore reads well inside the free tier.
const { sweepWeeklyPings } = require("./availabilityCapture");
if (process.env.AVAILABILITY_PINGS_DISABLED === "1") {
  console.warn("[startup] AVAILABILITY_PINGS_DISABLED=1 — weekly availability pings are off");
} else {
  const pingTick = async () => {
    try {
      for (const t of await tenantStore.listAll()) {
        if (t.isDemo === true) continue; // made-up crew: nobody to ask
        if (!pingTick.logged) console.log(`[startup] venue ${t.tenantId}: timezone ${(t.payroll && t.payroll.timezone) || "not set (defaults to Australia/Sydney)"}`);
        // "Wednesday 9am" means the venue's Wednesday, not the server's.
        const zone = (t.payroll && t.payroll.timezone) || process.env.TZ || undefined;
        let venueNow = new Date();
        try { if (zone) venueNow = new Date(new Date().toLocaleString("en-US", { timeZone: zone })); } catch { /* unknown zone: server time */ }
        await sweepWeeklyPings(t.tenantId, deps, {}, venueNow).catch((err) => console.error(`[pings] sweep failed for ${t.tenantId}:`, err.message));
      }
    } catch (err) { console.error("[pings] couldn't list venues:", err.message); }
    pingTick.logged = true;
  };
  setTimeout(pingTick, 60 * 1000);
  setInterval(pingTick, 60 * 60 * 1000).unref();
}

// Capture the raw body — Meta's signature is computed over raw bytes,
// so verification must happen against them, not the parsed object.
app.use(
  express.json({
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  })
);

/**
 * GET /webhook/whatsapp — Meta's one-time verification handshake.
 * Configured in the Meta App dashboard: Webhooks -> Callback URL + Verify Token.
 */
app.get("/webhook/whatsapp", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (mode === "subscribe" && token === process.env.WHATSAPP_VERIFY_TOKEN) {
    console.log("[webhook] verification handshake OK");
    return res.status(200).send(challenge);
  }
  console.warn("[webhook] verification handshake FAILED");
  return res.sendStatus(403);
});

/**
 * POST /webhook/whatsapp — all incoming events.
 * Always 200 fast; process asynchronously. Meta retries on non-2xx and
 * slow responses, which causes duplicate processing.
 */
app.post("/webhook/whatsapp", (req, res) => {
  const signature = req.get("X-Hub-Signature-256");
  const appSecret = process.env.META_APP_SECRET;

  if (!verifyMetaSignature(req.rawBody, signature, appSecret)) {
    console.warn("[webhook] BAD SIGNATURE — rejecting");
    return res.sendStatus(403);
  }

  // Acknowledge immediately.
  res.sendStatus(200);

  // Then process. WhatsApp payload shape:
  // { entry: [ { changes: [ { value: { messages?: [...], statuses?: [...] } } ] } ] }
  const entries = req.body?.entry ?? [];
  for (const entry of entries) {
    for (const change of entry.changes ?? []) {
      const value = change.value ?? {};

      // Delivery/read receipts arrive as `statuses` — ignore in the skeleton.
      if (value.statuses) continue;

      // Which WhatsApp number this message arrived on. In a single-venue
      // deployment this is irrelevant (everything uses the env-var number).
      // In a multi-tenant setup, this is how we know which venue owns the
      // conversation *before* even looking up the sender as staff.
      const incomingPhoneNumberId = value.metadata?.phone_number_id || null;

      for (const message of value.messages ?? []) {
        resolveTenantAndHandle(message, incomingPhoneNumberId).catch((err) =>
          console.error("[handler] error:", err)
        );
      }
    }
  }
});

/**
 * POST /webhook/telegram — Telegram bot updates.
 * Authenticated by the secret token registered with setWebhook, echoed back in
 * X-Telegram-Bot-Api-Secret-Token. Always 200 fast, then process.
 */
app.post("/webhook/telegram", (req, res) => {
  if (!verifyTelegramSecret(req.get("X-Telegram-Bot-Api-Secret-Token"))) {
    console.warn("[telegram] BAD SECRET — rejecting");
    return res.sendStatus(403);
  }
  res.sendStatus(200);
  handleTelegramUpdate(req.body, deps)
    .then((outcome) => console.log(`[telegram] update handled: ${outcome}`))
    .catch((err) => console.error("[telegram] handler error:", err));
});

/**
 * Resolves which venue (tenant) owns the WhatsApp number a message arrived
 * on, then hands off to the router with that context attached. If no
 * matching tenant is found (e.g. phoneNumberId is missing, or this tenant
 * hasn't been given its own number yet), tenantContext is null — router.js
 * and clockHandler.js then fall back to the single-venue env vars, exactly
 * as before this change. This makes multi-tenant support additive, not a
 * breaking change to the existing single-venue deployment.
 */
async function resolveTenantAndHandle(message, incomingPhoneNumberId) {
  let tenantContext = null;
  if (incomingPhoneNumberId) {
    const tenant = await tenantStore.findByPhoneNumberId(incomingPhoneNumberId);
    if (tenant) {
      tenantContext = {
        tenantId: tenant.tenantId,
        phoneNumberId: tenant.phoneNumberId,
        token: tenant.whatsappToken || null,
      };
    }
  }
  await handleIncoming(message, deps, tenantContext);
}

/**
 * Availability, rung 3 of the capture ladder (docs/agencymodelshape.md step 3).
 *
 * GET /a/:token — the 7 × 3 chip grid. Twenty seconds, no login, no password:
 * the signed link IS the credential. See signedLinks.js for what that token
 * does and does not grant.
 *
 * Deliberately NOT behind requireDashboardKey — the whole point is that a casual
 * can answer from a WhatsApp message without an account. The token restricts it
 * to one person, one week.
 */
app.get("/a/:token", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "availability.html"));
});

/**
 * GET /api/availability/:token — the week to render. The client fetches this
 * rather than having it templated in, so the page is a static file the CDN can
 * cache and the token is only ever validated server-side.
 */
app.get("/api/availability/:token", async (req, res) => {
  try {
    const check = verifyLink(req.params.token);
    if (!check.ok) return res.status(401).json({ error: linkError(check.reason) });
    const { tenantId, phone, weekStart, scope } = check.claims;
    if (scope !== "availability") return res.status(403).json({ error: "That link isn't for this page." });

    const [staff, doc] = await Promise.all([
      staffStore.findByPhone(phone),
      availabilityStore.findOrEmpty(tenantId, phone, weekStart),
    ]);
    if (!staff || staff.tenantId !== tenantId) {
      return res.status(404).json({ error: "We can't find your record — please ask your manager." });
    }

    res.json({ name: staff.name, ...gridModel(doc, weekStart) });
  } catch (err) {
    console.error("[availability] failed to load grid:", err);
    res.status(500).json({ error: "Couldn't load your week — please try again." });
  }
});

/**
 * POST /api/availability/:token — the grid submitting.
 * Body: { days: { "YYYY-MM-DD": ["AM","PM","NIGHT"] } }
 *
 * An empty `days` is a real answer, not a mistake: it means "I can't work next
 * week". The three-state model depends on that being distinguishable from never
 * having replied, which is why submitting always sets `submittedAt`.
 */
app.post("/api/availability/:token", async (req, res) => {
  try {
    const check = verifyLink(req.params.token);
    if (!check.ok) return res.status(401).json({ error: linkError(check.reason) });
    const { tenantId, phone, weekStart, scope } = check.claims;
    if (scope !== "availability") return res.status(403).json({ error: "That link isn't for this page." });

    const staff = await staffStore.findByPhone(phone);
    if (!staff || staff.tenantId !== tenantId) {
      return res.status(404).json({ error: "We can't find your record — please ask your manager." });
    }

    const body = req.body || {};
    const days = normalizeDays(body.days, weekStart);
    const none = !Object.keys(days).length;
    const doc = await availabilityStore.submit(tenantId, phone, weekStart, days, "grid", { maxHours: none ? null : body.maxHours, note: none ? null : body.note });
    res.json({ ok: true, cells: declaredCellCount(doc), submittedAt: doc.submittedAt });
    notifyManagers(staff, weekStart, doc, deps); // after replying: the page shouldn't wait on Telegram
  } catch (err) {
    console.error("[availability] failed to submit:", err);
    res.status(500).json({ error: "Couldn't save that — please try again." });
  }
});

/** Staff-facing wording for a link that didn't verify. */
function linkError(reason) {
  switch (reason) {
    case "EXPIRED":
      return "This link has expired. Message us and we'll send a fresh one.";
    case "NOT_CONFIGURED":
      return "Links aren't set up on this deployment yet — please tell your manager.";
    default:
      return "This link doesn't look right. Message us and we'll send a fresh one.";
  }
}

/**
 * GET /api/availability?week=YYYY-MM-DD — the supply side of the supply-vs-demand
 * grid: declared headcount per day-block for the whole tenant, plus who hasn't
 * answered. Shows you're twelve Night people short on Saturday before you fail
 * to fill it.
 */
app.get("/api/availability", requireDashboardKey, async (req, res) => {
  try {
    const weekStart = req.query.week
      ? weekStartOf(`${String(req.query.week)}T12:00:00`)
      : nextWeekStart();
    const [docs, everyone] = await Promise.all([
      availabilityStore.listByWeek(req.tenantId, weekStart),
      staffStore.listByTenant(req.tenantId),
    ]);
    const staff = everyone.filter(wantsAvailabilityPing); // only casuals are asked — managers and full-timers aren't "silent"

    const byPhone = new Map(docs.map((d) => [d.phone, d]));
    // 7 × 3 counts of people who said yes.
    const grid = {};
    for (const dateIso of weekDates(weekStart)) {
      grid[dateIso] = Object.fromEntries(BLOCKS.map((b) => [b, 0]));
    }
    for (const doc of docs) {
      if (!isSubmitted(doc)) continue;
      for (const [dateIso, blocks] of Object.entries(doc.days || {})) {
        if (!grid[dateIso]) continue;
        for (const block of blocks) if (grid[dateIso][block] !== undefined) grid[dateIso][block] += 1;
      }
    }

    // Three states, reported apart. Silence is not a no.
    const answered = staff.filter((s) => isSubmitted(byPhone.get(s.phone)));
    const silent = staff.filter((s) => !isSubmitted(byPhone.get(s.phone)));
    const unavailable = answered.filter((s) => declaredCellCount(byPhone.get(s.phone)) === 0);

    res.json({
      weekStart,
      grid,
      poolSize: staff.length,
      answered: answered.length,
      unavailable: unavailable.length,
      unknown: silent.map((s) => ({ phone: s.phone, name: s.name })),
      // Per person, for the roster grid: which blocks they said they can work each day ({} = can't work that week).
      people: Object.fromEntries(answered.map((s) => [s.phone, byPhone.get(s.phone).days || {}])),
      // Max hours and their own words ("only after 5pm"), for the roster page.
      extras: Object.fromEntries(answered.map((s) => [s.phone, { maxHours: byPhone.get(s.phone).maxHours || null, note: byPhone.get(s.phone).note || null }])),
    });
  } catch (err) {
    console.error("[availability] failed to load week:", err);
    res.status(500).json({ error: "Failed to load availability." });
  }
});

/**
 * Manager dashboard (build step 3) — a page served directly by this server,
 * reading real data through the same admin Firestore connection the bot
 * already uses. No separate client-side Firebase config or security rules
 * needed: the browser never talks to Firestore directly, only to this
 * server's own API, which is gated by a shared key below.
 */
app.get("/dashboard", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "dashboard.html"));
});

/**
 * Gate for everything under /api — requires a shared secret set as
 * MANAGER_DASHBOARD_PASSWORD in Railway's Variables tab. Accepts the key as
 * either a query param (?key=...) or an X-Dashboard-Key header.
 * If the env var isn't set at all, every request is rejected — safer than
 * silently allowing open access.
 */
const keyCache = new Map(); // key -> { tenantId, name, at }
const KEY_CACHE_MS = 60 * 1000;

async function requireDashboardKey(req, res, next) {
  const adminKey = process.env.MANAGER_DASHBOARD_PASSWORD;
  if (!adminKey) {
    return res.status(500).json({ error: "MANAGER_DASHBOARD_PASSWORD is not set on the server." });
  }
  const provided = req.query.key || req.get("X-Dashboard-Key");
  if (!provided) return res.status(401).json({ error: "Invalid or missing dashboard key." });

  if (provided === adminKey) {
    req.tenantId = ADMIN_TENANT_ID;
    req.isAdmin = true;
    return next();
  }
  try {
    const cached = keyCache.get(provided);
    if (cached && Date.now() - cached.at < KEY_CACHE_MS) {
      req.tenantId = cached.tenantId;
      req.tenantName = cached.name;
      req.isTeam = Boolean(cached.team);
      return next();
    }
    let tenant = await tenantStore.findByDashboardKey(provided);
    // A manager link: same venue, but salaries stay private and settings are locked
    // (see payPrivacy.js). Only keys this server issued ("team-…") are looked up.
    let team = false;
    if (!tenant && /^team-[A-Za-z0-9_-]{16,}$/.test(String(provided))) { tenant = await tenantStore.findByTeamKey(String(provided)); team = Boolean(tenant); }
    if (!tenant || tenant.active === false) {
      return res.status(401).json({ error: "Invalid or missing dashboard key." });
    }
    keyCache.set(provided, { tenantId: tenant.tenantId, name: tenant.name, team, at: Date.now() });
    req.tenantId = tenant.tenantId;
    req.tenantName = tenant.name;
    req.isTeam = team;
    return next();
  } catch (err) {
    console.error("[auth] key lookup failed:", err.message);
    return res.status(500).json({ error: "Couldn't verify the dashboard key — try again." });
  }
}

/**
 * Cross-venue guard for routes addressed by record id: a manager's key must
 * only ever touch records that belong to their venue. Responds 404 (not 403)
 * so an id from another venue looks the same as a missing one.
 */
async function owned(req, res, record) {
  if (record && record.tenantId === req.tenantId) return true;
  res.status(404).json({ error: "Not found." });
  return false;
}

/** Owner link only: a manager link (req.isTeam) can't change settings or see/alter the keys. */
function requireOwner(req, res, next) {
  if (req.isTeam) return res.status(403).json({ error: "Only the owner link can do that." });
  next();
}

/** Admin-only (the MANAGER_DASHBOARD_PASSWORD key). */
function requireAdmin(req, res, next) {
  if (!req.isAdmin) return res.status(403).json({ error: "Admin key required." });
  next();
}

/**
 * GET /api/dashboard — everything the dashboard page needs in one call:
 * the venue's staff list and every shift record for this tenant. Sorting
 * into "on shift now" / "needs review" / "history" happens client-side in
 * dashboard.html, not here — keeps this endpoint a single simple query per
 * collection (no compound Firestore indexes required).
 */
app.get("/api/dashboard", requireDashboardKey, async (req, res) => {
  try {
    // Scale discipline: never ship the whole shift history to the browser.
    // The dashboard only renders open shifts + a recent window (history table
    // caps at 25, hours/variance use 7 days), so 14 days covers everything.
    const since = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString();
    const [staff, openShifts, recentShifts, venue, sites] = await Promise.all([
      staffStore.listByTenant(req.tenantId),
      shiftsStore.listOpenByTenant(req.tenantId),
      shiftsStore.listRecentByTenant(req.tenantId, since),
      tenantStore.findById(req.tenantId),
      siteStore.listByTenant(req.tenantId, { includeInactive: true }),
    ]);
    const seen = new Set();
    const shifts = [...openShifts, ...recentShifts].filter((s) => {
      if (seen.has(s.shiftId)) return false;
      seen.add(s.shiftId);
      return true;
    });
    if (req.isTeam) {
      // Manager link: no salaries, and never the venue's keys or tokens.
      const { dashboardKey, teamKey, whatsappToken, ...safeVenue } = venue || {};
      return res.json({ staff: staff.map(payPrivacy.redactWorker), shifts, venue: safeVenue, sites });
    }
    res.json({ staff, shifts, venue, sites });
  } catch (err) {
    console.error("[dashboard] failed to load data:", err);
    res.status(500).json({ error: "Failed to load dashboard data." });
  }
});

/**
 * POST /api/shifts/:id/review — Approve or Deny a flagged out-of-radius
 * clock-in. Body: { approve: boolean }.
 */
app.post("/api/shifts/:id/review", requireDashboardKey, async (req, res) => {
  try {
    const approve = Boolean(req.body?.approve);
    if (!(await owned(req, res, await shiftsStore.findById(req.params.id)))) return;
    const updated = await shiftsStore.reviewFlaggedShift(req.params.id, approve);
    res.json({ ok: true, shift: updated });
  } catch (err) {
    console.error("[dashboard] failed to review shift:", err);
    res.status(500).json({ error: "Failed to update that shift." });
  }
});

/**
 * POST /api/staff — add or update a staff member for this venue.
 * Body: { phone, name, role, department }. `phone` is the Firestore
 * document ID (international format, no "+"), same convention as manual
 * setup — this just does it through the dashboard instead of by hand.
 */
app.post("/api/staff", requireDashboardKey, async (req, res) => {
  try {
    const { phone, name, role, department } = req.body || {};
    if (!phone || !name) {
      return res.status(400).json({ error: "phone and name are required." });
    }
    if (!["owner", "manager", "staff"].includes(role)) {
      return res.status(400).json({ error: 'role must be "owner", "manager", or "staff".' });
    }
    // Pay details. `hourlyRate` is what the venue pays (above-award allowed);
    // `wageRate` is the older name for the same field.
    const rateRaw = req.body.hourlyRate != null ? req.body.hourlyRate : req.body.wageRate;
    const hourlyRate = rateRaw != null && rateRaw !== "" ? Number(rateRaw) : null;
    if (hourlyRate != null && (!isFinite(hourlyRate) || hourlyRate < 0)) {
      return res.status(400).json({ error: "hourlyRate must be a non-negative number." });
    }
    const dept = department ? String(department).trim().toLowerCase() : null;
    if (dept && !["kitchen", "service"].includes(dept)) {
      return res.status(400).json({ error: 'department must be "kitchen" or "service".' });
    }
    const employmentType = req.body.employmentType;
    if (employmentType && !["casual", "parttime", "fulltime"].includes(employmentType)) {
      return res.status(400).json({ error: 'employmentType must be "casual", "parttime" or "fulltime".' });
    }
    const payType = req.body.payType === "salary" ? "salary" : req.body.payType ? "hourly" : undefined;
    if (payType === "salary" && employmentType !== "fulltime") {
      return res.status(400).json({ error: "Only full-time staff can be salaried." });
    }
    const annualSalary = req.body.annualSalary != null && req.body.annualSalary !== "" ? Number(req.body.annualSalary) : null;
    if (annualSalary != null && (!isFinite(annualSalary) || annualSalary < 0)) {
      return res.status(400).json({ error: "annualSalary must be a non-negative number (per year, before super)." });
    }

    // The jobs this person can be sent to do — matched against a request's role.
    // Distinct from `role` above, which is their access level.
    const roles = Array.isArray(req.body.roles)
      ? [...new Set(req.body.roles.map((r) => String(r).trim().toLowerCase()).filter(Boolean))]
      : undefined;

    // Rung 2 of the capture ladder: "normally free AM Mon–Fri", captured once,
    // which turns the weekly ping into confirm-or-amend.
    let standingPattern;
    if (req.body.standingPattern && typeof req.body.standingPattern === "object") {
      standingPattern = {};
      for (const day of DAY_KEYS) {
        const blocks = normalizeBlocks(req.body.standingPattern[day]);
        if (blocks.length) standingPattern[day] = blocks;
      }
    }

    const cleanPhone = String(phone).replace(/\D/g, "");
    if (!cleanPhone) return res.status(400).json({ error: "phone must be digits, international format (e.g. 61412345678)." });
    const existing = await staffStore.findByPhone(cleanPhone);
    if (req.isTeam && payPrivacy.touchesSalary(existing, req.body)) return res.status(403).json({ error: payPrivacy.LOCKED });
    if (existing && existing.tenantId && existing.tenantId !== req.tenantId) {
      return res.status(409).json({ error: "That number is already registered at another venue." });
    }
    if (!existing) {
      const tenant = await tenantStore.findById(req.tenantId);
      const limit = (tenant && tenant.staffLimit) || DEFAULT_STAFF_LIMIT;
      const current = (await staffStore.listByTenant(req.tenantId)).filter((p) => p.active !== false && p.role !== "owner").length;
      if (current >= limit) {
        return res.status(402).json({ error: `Your plan includes ${limit} staff. Deactivate someone or upgrade to add more.` });
      }
    }

    await staffStore.upsert({
      phone: cleanPhone,
      tenantId: req.tenantId,
      name: String(name).trim(),
      role,
      department: dept,
      hourlyRate,
      ...(employmentType ? { employmentType } : {}),
      ...(payType ? { payType } : {}),
      ...(req.body.annualSalary !== undefined ? { annualSalary } : {}),
      ...(req.body.level ? { level: String(req.body.level) } : {}),
      ...(req.body.awardCode ? { awardCode: String(req.body.awardCode) } : {}),
      ...(roles ? { roles } : {}),
      ...(standingPattern ? { standingPattern } : {}),
    });
    res.json({ ok: true });
  } catch (err) {
    console.error("[dashboard] failed to add staff:", err);
    res.status(500).json({ error: "Failed to add staff member." });
  }
});


/**
 * Sites — the buildings staff get sent to, and where the clock-in geofence
 * now lives (docs/agencymodelshape.md, build order step 1).
 *
 * GET /api/sites — every site for this tenant, inactive ones included so the
 * dashboard can show them greyed rather than silently losing them. Also
 * reports whether the tenant is still leaning on its pre-sites `geofence`
 * field, which is the one thing an operator needs prompting to fix.
 */
app.get("/api/sites", requireDashboardKey, async (req, res) => {
  try {
    const [sites, venue] = await Promise.all([
      siteStore.listByTenant(req.tenantId, { includeInactive: true }),
      tenantStore.findById(req.tenantId),
    ]);
    res.json({
      sites,
      // True while clock-ins are still being checked against the tenant-level
      // radius because no site exists yet — see siteResolver.js step 4.
      usingLegacyTenantGeofence: sites.length === 0 && Boolean(venue && venue.geofence),
      legacyTenantGeofence: (venue && venue.geofence) || null,
    });
  } catch (err) {
    console.error("[sites] failed to list:", err);
    res.status(500).json({ error: "Failed to load sites." });
  }
});

/**
 * POST /api/sites — create or update a site.
 * Body: { siteId?, name, address?, geofence: {lat, lng, radiusMeters},
 *       }
 *
 * `siteId` is a slug derived from the name when not supplied, so it reads
 * usefully on a shift record. It is never regenerated on update — renaming
 * "Hilton Sydney" must not orphan the shifts that reference hilton-sydney.
 */
app.post("/api/sites", requireDashboardKey, async (req, res) => {
  try {
    const body = req.body || {};
    const name = String(body.name || "").trim();
    if (!name) return res.status(400).json({ error: "name is required." });

    // Site ids are global, so a new site's id is prefixed with the venue id —
    // two venues can both have a "Main Kitchen" without colliding. Editing an
    // existing site keeps its id (and must belong to this venue).
    let siteId;
    if (body.siteId) {
      siteId = slugifySiteId(body.siteId);
      const existing = siteId ? await siteStore.findById(siteId) : null;
      if (existing && existing.tenantId !== req.tenantId) return res.status(404).json({ error: "Not found." });
      if (!existing) siteId = `${req.tenantId}-${siteId}`;
    } else {
      const slug = slugifySiteId(name);
      siteId = slug ? `${req.tenantId}-${slug}` : null;
    }
    if (!siteId) {
      return res.status(400).json({ error: "name must contain at least one letter or number." });
    }

    // A site without coordinates can't validate a clock-in, so refuse the
    // half-configured version rather than storing a site that silently flags
    // everyone sent to it.
    const geofence = normalizeGeofence(body.geofence);
    if (!geofence) {
      return res.status(400).json({
        error:
          "geofence must be {lat, lng, radiusMeters} with a valid latitude and longitude. " +
          `radiusMeters is clamped to ${MIN_RADIUS_METERS}-${MAX_RADIUS_METERS}m.`,
      });
    }


    const site = await siteStore.upsert(siteId, {
      tenantId: req.tenantId,
      name,
      address: body.address,
      geofence,
      active: body.active !== false,
    });
    res.json({ ok: true, site });
  } catch (err) {
    console.error("[sites] failed to save:", err);
    res.status(500).json({ error: "Failed to save site." });
  }
});

/**
 * POST /api/sites/:id/active — deactivate or reactivate a site.
 * Body: { active: boolean }. Sites are never hard-deleted: shifts reference
 * them by id, and an invoice from three months ago still has to name the
 * building it was worked at.
 */
app.post("/api/sites/:id/active", requireDashboardKey, async (req, res) => {
  try {
    if (!(await owned(req, res, await siteStore.findById(req.params.id)))) return;
    const site = await siteStore.setActive(req.params.id, Boolean(req.body?.active));
    res.json({ ok: true, site });
  } catch (err) {
    if (err.message === "SITE_NOT_FOUND") {
      return res.status(404).json({ error: "No site with that id." });
    }
    console.error("[sites] failed to change active state:", err);
    res.status(500).json({ error: "Failed to update site." });
  }
});

/**
 * POST /api/shifts/:id/close — manager force clock-out for forgotten
 * "out" texts (a nightly reality in kitchens). Closes the shift now with
 * no location, marked forcedByManager so reports can tell it apart.
 */
app.post("/api/shifts/:id/close", requireDashboardKey, async (req, res) => {
  try {
    if (!(await owned(req, res, await shiftsStore.findById(req.params.id)))) return;
    const updated = await shiftsStore.closeShift(req.params.id, {
      time: new Date().toISOString(),
      forcedByManager: true,
    });
    res.json({ ok: true, shift: updated });
  } catch (err) {
    console.error("[dashboard] failed to force-close shift:", err);
    res.status(500).json({ error: "Failed to close that shift." });
  }
});


/**
 * POST /api/shifts/:id/amend — timesheet correction with audit trail.
 * Body: { clockInTime, clockOutTime, breakMinutes } (ISO strings / number).
 * Originals stay untouched on the shift document; reports flag amended
 * rows and include the original values.
 */
app.post("/api/shifts/:id/amend", requireDashboardKey, async (req, res) => {
  try {
    const { clockInTime, clockOutTime, breakMinutes } = req.body || {};
    const validIso = (v) => !v || !isNaN(new Date(v).getTime());
    if (!validIso(clockInTime) || !validIso(clockOutTime)) {
      return res.status(400).json({ error: "clockInTime/clockOutTime must be valid times." });
    }
    const bm = breakMinutes != null ? Number(breakMinutes) : null;
    if (bm != null && (!isFinite(bm) || bm < 0 || bm > 1440)) {
      return res.status(400).json({ error: "breakMinutes must be 0–1440." });
    }
    if (!(await owned(req, res, await shiftsStore.findById(req.params.id)))) return;
    const updated = await shiftsStore.amendShift(req.params.id, {
      clockInTime, clockOutTime, breakMinutes: bm,
    });
    res.json({ ok: true, shift: updated });
  } catch (err) {
    console.error("[dashboard] failed to amend shift:", err);
    res.status(500).json({ error: "Failed to amend that shift." });
  }
});

/** GET /api/me — which venue this key opens (the pages show the name). */
app.get("/api/me", requireDashboardKey, async (req, res) => {
  try {
    const tenant = await tenantStore.findById(req.tenantId);
    res.json({ sections: rosterImport.sectionsFor(tenant, req.tenantId), hasClosures: Boolean(tenant && tenant.payroll && tenant.payroll.closures && Object.keys(tenant.payroll.closures).length),
      tenantId: req.tenantId, name: (tenant && tenant.name) || req.tenantId, isAdmin: Boolean(req.isAdmin), isTeam: Boolean(req.isTeam), staffLimit: (tenant && tenant.staffLimit) || DEFAULT_STAFF_LIMIT,
      ...(req.isTeam ? {} : { teamKey: (tenant && tenant.teamKey) || null }) });
  } catch (err) {
    res.status(500).json({ error: "Couldn't load venue." });
  }
});

/**
 * POST /api/team-link — the manager link: a second key for a sous chef or 2IC.
 * It opens the same venue, but salaried pay is never sent to that browser and
 * settings are locked. Body: { action: "create" | "off" }. "create" also replaces
 * an existing link (the old one stops working). Owner link only.
 */
app.post("/api/team-link", requireDashboardKey, requireOwner, async (req, res) => {
  try {
    const action = (req.body || {}).action;
    if (!["create", "off"].includes(action)) return res.status(400).json({ error: 'action must be "create" or "off".' });
    if (!(await tenantStore.findById(req.tenantId))) await tenantStore.create(req.tenantId, { name: req.tenantId, active: true, createdAt: new Date().toISOString() });
    const teamKey = action === "create" ? "team-" + require("crypto").randomBytes(15).toString("base64url") : null;
    await tenantStore.updateSettings(req.tenantId, { teamKey });
    keyCache.clear(); // an old link must stop working now, not in a minute
    res.json({ ok: true, teamKey });
  } catch (err) {
    console.error("[team-link] failed:", err);
    res.status(500).json({ error: "Couldn't update the manager link." });
  }
});

/** POST /api/venue — rename this venue (what the pages and the bot call it). */
app.post("/api/venue", requireDashboardKey, requireOwner, async (req, res) => {
  try {
    const name = String((req.body || {}).name || "").trim().slice(0, 60);
    if (!name) return res.status(400).json({ error: "A venue name is needed." });
    await tenantStore.updateSettings(req.tenantId, { name });
    res.json({ ok: true, name });
  } catch (err) {
    res.status(500).json({ error: "Couldn't rename the venue." });
  }
});

/**
 * Venue provisioning — admin key only. This is what happens when a Pro
 * member joins: one call creates their venue, their owner login for the bot,
 * a dashboard key of their own, and returns the welcome text to send them.
 *
 * POST /api/admin/tenants
 * Body: { name, ownerName, ownerPhone, ownerEmail?, staffLimit? }
 */
app.post("/api/admin/tenants", requireDashboardKey, requireAdmin, async (req, res) => {
  try {
    const { name, ownerName, ownerEmail, staffLimit } = req.body || {};
    let ownerPhone = String((req.body || {}).ownerPhone || "").replace(/\D/g, "");
    if (/^0\d{9}$/.test(ownerPhone)) ownerPhone = "61" + ownerPhone.slice(1); // 04… → 614…, the form Telegram shares
    if (!name || !ownerName || !ownerPhone) {
      return res.status(400).json({ error: "name, ownerName and ownerPhone are required." });
    }
    const existingOwner = await staffStore.findByPhone(ownerPhone);
    if (existingOwner && existingOwner.tenantId) {
      return res.status(409).json({ error: `${ownerPhone} is already registered at venue "${existingOwner.tenantId}".` });
    }
    const base = slugifySiteId(name) || "venue";
    let tenantId = base;
    for (let n = 2; await tenantStore.findById(tenantId); n++) tenantId = `${base}-${n}`;
    const dashboardKey = crypto.randomBytes(12).toString("base64url");

    const tenant = await tenantStore.create(tenantId, {
      name: String(name).trim(),
      plan: "pro",
      staffLimit: Number(staffLimit) > 0 ? Number(staffLimit) : DEFAULT_STAFF_LIMIT,
      dashboardKey,
      ownerPhone,
      ownerName: String(ownerName).trim(),
      ownerEmail: ownerEmail || null,
      active: true,
      createdAt: new Date().toISOString(),
      fixedCosts: [],
    });
    await staffStore.upsert({
      phone: ownerPhone, tenantId, name: String(ownerName).trim(), role: "owner",
      department: null, wageRate: null, active: true, createdAt: new Date().toISOString(),
    });

    const base_url = process.env.PUBLIC_BASE_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : `${req.protocol}://${req.get("host")}`);
    const bot = process.env.TELEGRAM_BOT_USERNAME || "CrewLine_SuperApps_bot";
    const welcome =
      `Hi ${String(ownerName).trim()}, your Crewline venue "${String(name).trim()}" is ready.\n\n` +
      `1. Roster + crew list: ${base_url}/roster?key=${dashboardKey}\n` +
      `2. Dashboard (who's on, sites, crew): ${base_url}/dashboard?key=${dashboardKey}\n` +
      `   Pay (this week's payroll vs budget, pay-run CSV): ${base_url}/pay?key=${dashboardKey}\n` +
      `   Your dashboard key is ${dashboardKey} — keep it private, it's your login.\n` +
      `3. Add your staff on the Roster page with the mobile they use on Telegram (up to ${tenant.staffLimit}).\n` +
      `4. Everyone (you too) opens Telegram, messages @${bot}, taps "Share my phone number" — done. ` +
      `From then on: "in"/"out" to clock in, "break"/"back" for breaks, "roster" to see shifts.\n` +
      `5. On the Dashboard, add your site (address + radius) so clock-ins are location-checked.\n\n` +
      `Reply to this message if anything is unclear.`;

    console.log(`[admin] venue created: ${tenantId} (${tenant.name}) owner=${ownerPhone}`);
    res.json({ ok: true, tenantId, name: tenant.name, dashboardKey, ownerPhone, rosterUrl: `${base_url}/roster?key=${dashboardKey}`, dashboardUrl: `${base_url}/dashboard?key=${dashboardKey}`, welcome });
  } catch (err) {
    console.error("[admin] failed to create venue:", err);
    res.status(500).json({ error: "Failed to create the venue." });
  }
});

/** GET /api/admin/tenants — every venue, with staff counts. Admin key only. */
app.get("/api/admin/tenants", requireDashboardKey, requireAdmin, async (_req, res) => {
  try {
    const tenants = await tenantStore.listAll();
    const out = [];
    for (const t of tenants) {
      const staff = await staffStore.listByTenant(t.tenantId);
      out.push({
        tenantId: t.tenantId, name: t.name, plan: t.plan || null, active: t.active !== false,
        staffLimit: t.staffLimit || DEFAULT_STAFF_LIMIT, staff: staff.filter((p) => p.active !== false).length,
        linked: staff.filter((p) => p.telegramChatId).length, ownerPhone: t.ownerPhone || null, createdAt: t.createdAt || null,
        demoKey: t.isDemo === true ? t.dashboardKey || null : null, // the demo venue's key, so the admin can open it
      });
    }
    res.json({ tenants: out });
  } catch (err) {
    console.error("[admin] failed to list venues:", err);
    res.status(500).json({ error: "Failed to list venues." });
  }
});

/** POST /api/admin/tenants/:id/active — pause or resume a venue (e.g. subscription lapsed). */
app.post("/api/admin/tenants/:id/active", requireDashboardKey, requireAdmin, async (req, res) => {
  try {
    const t = await tenantStore.findById(req.params.id);
    if (!t) return res.status(404).json({ error: "No venue with that id." });
    await tenantStore.updateSettings(req.params.id, { active: Boolean(req.body?.active) });
    keyCache.clear();
    res.json({ ok: true, tenantId: req.params.id, active: Boolean(req.body?.active) });
  } catch (err) {
    res.status(500).json({ error: "Failed to update the venue." });
  }
});

// Simple liveness probe for the host / uptime checks.
app.get("/health", (_req, res) => res.json({ ok: true, service: "crewline", step: 2, backend }));

const PORT = process.env.PORT || 3000;

// ---------------------------------------------------------------------------
// Core OS (Deskless Workforce OS) — Phase 1: rostering v2 with award-engine
// costing, credential wallet + roster guard, payroll CSV and compliance-pack
// exports. Mounted under /api/core so it can't collide with the existing
// /api/roster endpoint above. Gated by the same dashboard key as everything
// else. Uses the admin Firestore connection directly (null-safe: returns 503
// until FIREBASE_SERVICE_ACCOUNT_JSON is set).
// A crew member's Telegram profile picture, fetched once and cached for an hour.
// 404 when they have none (the page then shows an illustrated face or initials).
const avatarCache = new Map(); // phone -> { at, photo|null }
app.get("/api/avatar/:phone", requireDashboardKey, async (req, res) => {
  try {
    // People with no picture are remembered for 10 minutes — the pages ask for every crew member's
    // face on every load, and each miss was a database read.
    const missKey = `${req.tenantId}|${String(req.params.phone).replace(/\D/g, "")}`;
    const miss = avatarCache.get(missKey);
    if (miss && Date.now() - miss.at < 10 * 60 * 1000) { res.set("Cache-Control", "private, max-age=600"); return res.status(404).end(); }
    const staff = await staffStore.findByPhone(String(req.params.phone).replace(/\D/g, ""));
    if (!staff || staff.tenantId !== req.tenantId || !staff.telegramChatId) { avatarCache.set(missKey, { at: Date.now() }); res.set("Cache-Control", "private, max-age=600"); return res.status(404).end(); }
    let hit = avatarCache.get(staff.phone);
    if (!hit || Date.now() - hit.at > 60 * 60 * 1000) {
      hit = { at: Date.now(), photo: await require("./telegramClient").fetchProfilePhoto(staff.telegramChatId) };
      avatarCache.set(staff.phone, hit);
    }
    if (!hit.photo) { avatarCache.set(missKey, { at: Date.now() }); res.set("Cache-Control", "private, max-age=600"); return res.status(404).end(); }
    res.set({ "Content-Type": hit.photo.mimeType, "Cache-Control": "private, max-age=3600" });
    res.send(hit.photo.buffer);
  } catch (e) { res.status(404).end(); }
});

// Roster import: upload an Excel / CSV / PDF roster, see what was found, then
// save it as draft shifts. Same reader as the Telegram bot (rosterImport.js).
const rosterImport = require("./rosterImport");
app.post("/api/roster-import", requireDashboardKey, express.raw({ type: () => true, limit: "10mb" }), async (req, res) => {
  try {
    if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: "No file received." });
    const weekStart = /^\d{4}-\d{2}-\d{2}$/.test(req.query.weekStart || "") ? rosterImport.mondayOf(req.query.weekStart) : undefined;
    const crew = (await staffStore.listByTenant(req.tenantId)).filter((s) => s.active !== false);
    const r = await rosterImport.importRoster(req.body, { filename: String(req.query.filename || ""), mime: req.get("content-type") || "", staff: crew, weekStart });
    if (!r.ok) return res.status(422).json({ error: r.error });
    res.json(r);
  } catch (e) { console.error("[roster-import]", e); res.status(500).json({ error: "Couldn't read that file." }); }
});
app.post("/api/roster-import/commit", requireDashboardKey, async (req, res) => {
  try {
    const crew = new Set((await staffStore.listByTenant(req.tenantId)).map((s) => String(s.phone)));
    const ok = (req.body.shifts || []).filter((s) => crew.has(String(s.workerId)) && /^\d{4}-\d{2}-\d{2}$/.test(s.date) && /^\d{2}:\d{2}$/.test(s.start) && /^\d{2}:\d{2}$/.test(s.end))
      .map((s) => ({ workerId: String(s.workerId), date: s.date, start: s.start, end: s.end, role: s.role || null, unpaidBreakMins: Math.max(0, parseInt(s.unpaidBreakMins, 10) || 0) }));
    const listed = (req.body.listed || []).filter((p) => p && crew.has(String(p.workerId))).map((p) => ({
      workerId: String(p.workerId), name: String(p.name || ""),
      title: typeof p.title === "string" ? p.title.slice(0, 40) : null,
      order: Number.isFinite(Number(p.order)) ? Number(p.order) : null,
      section: typeof p.section === "string" ? p.section.slice(0, 40) : null,
    }));
    const dates = (req.body.dates || []).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
    if (!ok.length && !listed.length) return res.status(400).json({ error: "No shifts to add." });
    const result = await rosterImport.commitShifts({ rosterStore, tenantId: req.tenantId, shifts: ok, listed, dates, actor: "dashboard-import", replace: true });
    try { result.crewArranged = await rosterImport.applyCrewLayout(staffStore, req.tenantId, listed, rosterImport.sectionsFor(await tenantStore.findById(req.tenantId), req.tenantId)); } catch (e) { console.error("[import] crew order/sections not saved:", e.message); }
    res.json({ ok: true, ...result });
  } catch (e) { console.error("[roster-import]", e); res.status(500).json({ error: "Couldn't save the shifts." }); }
});

const coreOSRoutes = require("./core-os-routes");
const { getFirestoreDb } = require("./firebase");
app.use("/api/core", requireDashboardKey, coreOSRoutes({
  db: getFirestoreDb(),
  staffStore,
  tenantStore,
  sendMessage: (phone, text, buttons) => (buttons ? sendButtons(phone, text, buttons) : sendText(phone, text)),
}));
app.get("/roster", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "roster.html"));
});

// The Pay page: this week's payroll against the revenue budget, HIGA costing,
// the 152-hour cycle for full-timers, and the Monday pay-run CSV.
const payrollRoutes = require("./payroll-routes");
const payRouter = payrollRoutes({ db: getFirestoreDb(), staffStore, tenantStore, shiftsStore, rosterStore });
deps.importFinance = payRouter.importFinance; // a manager can attach finance's payroll workbook to the bot
app.use("/api/pay", requireDashboardKey, payRouter);

// One-off venue setup from the BOOTSTRAP_VENUE variable (see bootstrap.js). Runs once per config id.
require("./bootstrap").runBootstrap({ staffStore, tenantStore, rosterStore }, ADMIN_TENANT_ID, undefined, console, {
  readWeek: payRouter.readWeek,
  writeWeek: payRouter.writeWeek,
  saveFinance: payRouter.saveFinance,
  weekFlags: payRouter.weekFlags,
  // The roster page's award costing reads public holidays from this doc.
  writeHolidays: async (tenantId, dates) => {
    const db = getFirestoreDb();
    if (db) await db.collection("tenants").doc(tenantId).collection("settings").doc("publicHolidays").set({ dates }, { merge: true });
  },
}).catch((err) => console.error("[bootstrap] failed:", err));
app.get("/pay", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "pay.html"));
});
app.get("/report/print", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "report-print.html"));
});
app.get("/report", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "report.html"));
});
app.get("/more", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "more.html"));
});
app.use("/static", express.static(path.join(__dirname, "public", "static"), { maxAge: "1h" }));

// Credential expiry nudges (Phase 2) — 60/30/7-day and expired reminders to
// workers on WhatsApp. No-ops without Firestore; WALLET_NUDGES_DISABLED=1 off.
const { startWalletNudges } = require("./walletNudges");
startWalletNudges({
  db: getFirestoreDb(),
  listTenantIds: async () => (await tenantStore.listAll()).map((t) => t.tenantId),
  send: (phone, text) => sendText(phone, text),
});

// Fail fast on missing configuration rather than failing weirdly later.
// Telegram is the primary channel; the WhatsApp variables are only needed if
// you also want the WhatsApp fallback.
const telegramRequired = ["TELEGRAM_BOT_TOKEN", "TELEGRAM_WEBHOOK_SECRET"];
const telegramMissing = telegramRequired.filter((k) => !process.env[k]);
if (telegramMissing.length) {
  console.warn(`[startup] WARNING — missing env vars: ${telegramMissing.join(", ")}`);
  console.warn("[startup] The Telegram channel will not work until these are set.");
}
const whatsappVars = ["WHATSAPP_TOKEN", "WHATSAPP_PHONE_NUMBER_ID", "WHATSAPP_VERIFY_TOKEN", "META_APP_SECRET"];
if (whatsappVars.every((k) => !process.env[k])) {
  console.log("[startup] WhatsApp not configured — running Telegram-only (this is fine).");
}
if (!process.env.MANAGER_DASHBOARD_PASSWORD) {
  console.warn("[startup] MANAGER_DASHBOARD_PASSWORD is not set — /dashboard will load but its data API will reject all requests until it's set.");
}

app.listen(PORT, () => {
  console.log(`Crewline listening on :${PORT}`);
  console.log(`Webhook URL paths: /webhook/telegram (primary), /webhook/whatsapp (optional)`);
  console.log(`[startup] server timezone: ${Intl.DateTimeFormat().resolvedOptions().timeZone} (local time now ${new Date().toTimeString().slice(0, 5)})`);

  // Create any missing Firestore composite indexes (firestore.indexes.json).
  // Without them the dashboard reads the whole attendance collection per load.
  // Retries every 30 minutes while any index is still missing (e.g. until the
  // service account is granted "Cloud Datastore Index Admin"), then stops.
  const { getServiceAccount } = require("./firebase");
  if (getServiceAccount()) {
    const { ensureIndexes } = require("./ensureIndexes");
    const tryIndexes = async () => {
      try {
        const r = await ensureIndexes({ serviceAccount: getServiceAccount() });
        if (r.failed.length) setTimeout(tryIndexes, 30 * 60 * 1000).unref();
      } catch (err) {
        console.error("[indexes] failed:", err.message);
        setTimeout(tryIndexes, 30 * 60 * 1000).unref();
      }
    };
    tryIndexes();
  }

  // Self-register the Telegram webhook so there is no manual setWebhook step.
  // PUBLIC_BASE_URL wins; on Railway RAILWAY_PUBLIC_DOMAIN is provided automatically.
  const base =
    process.env.PUBLIC_BASE_URL ||
    (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : null);
  if (!telegramMissing.length && base) {
    const url = `${base.replace(/\/+$/, "")}/webhook/telegram`;
    telegramClient
      .setWebhook(url, process.env.TELEGRAM_WEBHOOK_SECRET)
      .then((r) => console.log(`[startup] Telegram webhook ${r && r.ok ? "registered" : "registration FAILED"}: ${url}`))
      .then(() => telegramClient.setCommands())
      .catch((err) => console.error("[startup] Telegram webhook registration error:", err.message));
  } else if (!telegramMissing.length) {
    console.warn("[startup] Set PUBLIC_BASE_URL (or deploy on Railway with a public domain) to auto-register the Telegram webhook.");
  }
});
