"use strict";

/**
 * payroll-routes.js — the Pay page's API. Mounted at /api/pay behind
 * requireDashboardKey (req.tenantId is set).
 *
 *   GET  /api/pay/week?start=YYYY-MM-DD      the week: budget, by day, by person, 152h cycle
 *   POST /api/pay/week/:start/revenue        { forecast?:{date:$}, actual?:{date:$}, weekTotal?:$ }
 *   GET  /api/pay/settings                   targets, week start, timezone, cycle, public holidays
 *   POST /api/pay/settings
 *   GET  /api/pay/export.csv?start=YYYY-MM-DD the pay run, one line per person per day
 *   GET  /api/pay/finance.xlsx?month=YYYY-MM  the month for finance: payroll per day, Casual / FT&PT (see financeReport.js)
 *   POST /api/pay/finance/import              finance's own "F&B Daily Payroll" workbook: actual revenue + their payroll actuals
 *   GET  /api/pay/report?month=YYYY-MM        numbers behind the animated report page (/report)
 *
 * Storage:
 *   tenants/{t}.payroll                      settings (on the tenant doc)
 *   tenants/{t}/payWeeks/{weekStart}         { forecast:{date:$}, actual:{date:$}, updatedAt }
 *   tenants/{t}/financeMonths/{YYYY-MM}      the last finance workbook imported for that month (days, budget lines)
 *   (in-memory twin when Firestore is absent, so the pages work locally)
 */

const express = require("express");
const P = require("./payroll");
const TF = require("./timesheetFixes");
const TR = require("./timesheetRequests");
const FR = require("./financeReport");
const PP = require("./payPrivacy");
const { sendText } = require("./whatsapp");

module.exports = function payrollRoutes({ db, staffStore, tenantStore, shiftsStore, rosterStore }) {
  const router = express.Router();
  const memWeeks = new Map(); // `${tenantId}|${weekStart}` → doc (no-Firestore mode)

  // ---------- storage helpers ----------
  async function readWeeks(tenantId, from, to) {
    if (db) {
      const snap = await db.collection("tenants").doc(tenantId).collection("payWeeks")
        .where("weekStart", ">=", from).where("weekStart", "<=", to).get();
      return snap.docs.map((d) => ({ weekStart: d.id, ...d.data() }));
    }
    return [...memWeeks.entries()]
      .filter(([k]) => k.startsWith(tenantId + "|"))
      .map(([, v]) => v)
      .filter((w) => w.weekStart >= from && w.weekStart <= to);
  }
  async function readWeek(tenantId, weekStart) {
    const rows = await readWeeks(tenantId, weekStart, weekStart);
    return rows[0] || { weekStart, forecast: {}, actual: {} };
  }
  async function writeWeek(tenantId, weekStart, doc) {
    const data = { weekStart, forecast: doc.forecast || {}, actual: doc.actual || {}, updatedAt: new Date().toISOString() };
    if (db) await db.collection("tenants").doc(tenantId).collection("payWeeks").doc(weekStart).set(data, { merge: true });
    else memWeeks.set(`${tenantId}|${weekStart}`, data);
    return data;
  }

  async function loadSettings(req) {
    const tenant = (await tenantStore.findById(req.tenantId)) || {};
    const s = { ...P.DEFAULT_SETTINGS, ...(tenant.payroll || {}) };
    s.targets = { ...P.DEFAULT_SETTINGS.targets, ...((tenant.payroll || {}).targets || {}) };
    s.oncost = { ...P.DEFAULT_SETTINGS.oncost, ...((tenant.payroll || {}).oncost || {}) };
    s.closures = s.closures && typeof s.closures === "object" ? s.closures : {};
    s.publicHolidays = Array.isArray(s.publicHolidays) ? s.publicHolidays : [];
    // Legacy: public holidays entered on the old cost-settings panel.
    if (!s.publicHolidays.length && tenant.penaltyRules && Array.isArray(tenant.penaltyRules.publicHolidays)) {
      s.publicHolidays = tenant.penaltyRules.publicHolidays;
    }
    if (!s.cycleAnchor) {
      // First look: the 4-week cycle starts this week. Persist so it stays put.
      s.cycleAnchor = P.weekStartFor(P.todayIn(s.timezone), s.weekStartsOn);
      await tenantStore.updateSettings(req.tenantId, { payroll: { ...(tenant.payroll || {}), cycleAnchor: s.cycleAnchor } }).catch(() => {});
    }
    return { settings: s, tenant };
  }

  async function rosterInRange(tenantId, from, to) {
    if (!rosterStore || !rosterStore.listByRange) return [];
    const rows = await rosterStore.listByRange(tenantId, from, to);
    return rows.map((s) => ({ id: s.id, workerId: s.workerId, date: s.date, start: s.start, end: s.end, unpaidBreakMins: s.unpaidBreakMins || 0, role: s.role || null, published: Boolean(s.published) }));
  }

  // ---------- the week ----------
  async function buildWeekFor(req, weekStart) {
    const { settings } = await loadSettings(req);
    const today = P.todayIn(settings.timezone);
    const cycle = P.cycleFor(weekStart, settings);
    const weekEnd = P.addDays(weekStart, 6);
    const from = cycle.start < weekStart ? cycle.start : weekStart;
    const to = cycle.end > weekEnd ? cycle.end : weekEnd;

    const [workers, roster, attendanceRaw, weekDoc, history] = await Promise.all([
      staffStore.listByTenant(req.tenantId),
      rosterInRange(req.tenantId, from, to),
      shiftsStore.listRecentByTenant(req.tenantId, new Date(new Date(from + "T00:00:00Z").getTime() - 36 * 3600 * 1000).toISOString()),
      readWeek(req.tenantId, weekStart),
      readWeeks(req.tenantId, P.addDays(weekStart, -8 * 7), P.addDays(weekStart, -7)),
    ]);
    const attendance = attendanceRaw.filter((r) => r.clockOut && !r.clockOut.denied);
    const workersWithId = workers.map((w) => ({ ...w, id: w.phone }));

    const cycleHours = {};
    for (const w of workersWithId) {
      if (w.employmentType !== "fulltime") continue;
      cycleHours[w.id] = P.cycleHoursOutsideWeek({ workerId: w.id, weekStart, cycle, today, rosterShifts: roster, attendance, timezone: settings.timezone });
    }

    const week = P.buildWeek({
      weekStart, settings, today, workers: workersWithId,
      rosterShifts: roster.filter((s) => s.date >= weekStart && s.date <= weekEnd),
      attendance, revenue: { forecast: weekDoc.forecast || {}, actual: weekDoc.actual || {} }, cycleHours,
    });
    week.revenue = { forecast: weekDoc.forecast || {}, actual: weekDoc.actual || {}, suggested: P.suggestForecast(weekStart, history) };
    week.lastWeek = history.find((h) => h.weekStart === P.addDays(weekStart, -7)) || null;
    return week;
  }
  /** What the browser gets: a manager link (req.isTeam) never receives individual salaries. */
  const forViewer = (req, week) => (req.isTeam ? PP.redactWeek(week) : week);

  router.get("/week", async (req, res) => {
    try {
      const { settings } = await loadSettings(req);
      const raw = String(req.query.start || "");
      const weekStart = /^\d{4}-\d{2}-\d{2}$/.test(raw)
        ? P.weekStartFor(raw, settings.weekStartsOn)
        : P.weekStartFor(P.todayIn(settings.timezone), settings.weekStartsOn);
      res.json(forViewer(req, await buildWeekFor(req, weekStart)));
    } catch (e) { err(res, e); }
  });

  router.post("/week/:start/revenue", async (req, res) => {
    try {
      const { settings } = await loadSettings(req);
      const weekStart = String(req.params.start || "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(weekStart) || P.weekStartFor(weekStart, settings.weekStartsOn) !== weekStart) {
        return res.status(400).json({ error: "start must be the first day of a pay week (YYYY-MM-DD)." });
      }
      const dates = new Set(P.weekDates(weekStart));
      const cur = await readWeek(req.tenantId, weekStart);
      const body = req.body || {};
      const clean = (obj) => {
        const out = {};
        for (const [d, v] of Object.entries(obj || {})) {
          if (!dates.has(d)) continue;
          if (v === null || v === "") { out[d] = null; continue; }
          const n = Number(v);
          if (!isFinite(n) || n < 0 || n > 10000000) throw Object.assign(new Error(`${d}: amount must be a number ≥ 0`), { status: 400 });
          out[d] = Math.round(n);
        }
        return out;
      };
      const forecast = { ...(cur.forecast || {}) }, actual = { ...(cur.actual || {}) };
      if (body.weekTotal != null && body.weekTotal !== "") {
        const total = Number(body.weekTotal);
        if (!isFinite(total) || total < 0) return res.status(400).json({ error: "weekTotal must be a number ≥ 0." });
        const history = await readWeeks(req.tenantId, P.addDays(weekStart, -8 * 7), P.addDays(weekStart, -7));
        const pattern = P.suggestForecast(weekStart, history);
        Object.assign(forecast, P.spreadWeekTotal(weekStart, Math.round(total), pattern));
      }
      for (const [d, v] of Object.entries(clean(body.forecast))) { if (v == null) delete forecast[d]; else forecast[d] = v; }
      for (const [d, v] of Object.entries(clean(body.actual))) { if (v == null) delete actual[d]; else actual[d] = v; }
      await writeWeek(req.tenantId, weekStart, { forecast, actual });
      res.json(forViewer(req, await buildWeekFor(req, weekStart)));
    } catch (e) { err(res, e); }
  });

  // ---------- settings ----------
  router.get("/settings", async (req, res) => {
    try {
      const { settings } = await loadSettings(req);
      res.json({ settings, timezones: TIMEZONES, awards: require("./award-engine").listAwards() });
    } catch (e) { err(res, e); }
  });

  router.post("/settings", async (req, res) => {
    try {
      if (req.isTeam) return res.status(403).json({ error: "Only the owner link can change pay settings." });
      const { settings: cur } = await loadSettings(req);
      const b = req.body || {};
      const next = { ...cur };
      if (b.weekStartsOn != null) {
        const n = Number(b.weekStartsOn);
        if (!(n >= 0 && n <= 6)) return res.status(400).json({ error: "weekStartsOn must be 0 (Sunday) to 6 (Saturday)." });
        next.weekStartsOn = n;
      }
      if (b.timezone) {
        try { new Intl.DateTimeFormat("en", { timeZone: b.timezone }); } catch { return res.status(400).json({ error: "Unknown timezone." }); }
        next.timezone = b.timezone;
      }
      if (b.targets) {
        const k = Number(b.targets.kitchenPct), t = Number(b.targets.totalPct);
        if (!(k >= 0 && k <= 100) || !(t >= 0 && t <= 100)) return res.status(400).json({ error: "Targets must be between 0 and 100." });
        if (k > t) return res.status(400).json({ error: "Kitchen % can't be more than the total payroll %." });
        next.targets = { kitchenPct: Math.round(k * 10) / 10, totalPct: Math.round(t * 10) / 10 };
      }
      if (b.cycleAnchor) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(b.cycleAnchor)) return res.status(400).json({ error: "cycleAnchor must be YYYY-MM-DD." });
        next.cycleAnchor = P.weekStartFor(b.cycleAnchor, next.weekStartsOn);
      }
      if (b.oncost) {
        const c = Number(b.oncost.casualPct), p = Number(b.oncost.permanentPct);
        if (!(c >= 0 && c <= 60) || !(p >= 0 && p <= 60)) return res.status(400).json({ error: "On-cost % must be between 0 and 60." });
        next.oncost = { include: Boolean(b.oncost.include), casualPct: Math.round(c * 100) / 100, permanentPct: Math.round(p * 100) / 100 };
      }
      if (Array.isArray(b.publicHolidays)) {
        next.publicHolidays = [...new Set(b.publicHolidays.map(String).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)))].sort().slice(0, 60);
      }
      if (b.reportHost !== undefined) next.reportHost = FR.HOSTS.includes(b.reportHost) ? b.reportHost : "auto";
      if (b.closures && typeof b.closures === "object") {
        const out = {};
        for (const [team, c] of Object.entries(b.closures).slice(0, 6)) {
          if (!/^[a-z]{2,12}$/.test(team) || !c) continue;
          out[team] = {
            weekdays: [...new Set((c.weekdays || []).map(Number).filter((n) => n >= 0 && n <= 6))],
            dates: [...new Set((c.dates || []).map(String).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)))].sort().slice(0, 120),
            publicHolidays: Boolean(c.publicHolidays),
          };
        }
        next.closures = out;
      }
      // Anchor must sit on the (possibly new) week start day.
      next.cycleAnchor = P.weekStartFor(next.cycleAnchor || P.todayIn(next.timezone), next.weekStartsOn);
      const payroll = {
        weekStartsOn: next.weekStartsOn, timezone: next.timezone, targets: next.targets,
        cycleAnchor: next.cycleAnchor, cycleWeeks: 4, publicHolidays: next.publicHolidays, oncost: next.oncost, closures: next.closures || {}, reportHost: next.reportHost || "auto",
      };
      await tenantStore.updateSettings(req.tenantId, { payroll });
      // The roster page's award costing reads public holidays from here.
      if (db) await db.collection("tenants").doc(req.tenantId).collection("settings").doc("publicHolidays").set({ dates: payroll.publicHolidays }, { merge: true });
      res.json({ ok: true, settings: payroll });
    } catch (e) { err(res, e); }
  });

  // ---------- export ----------
  router.get("/export.csv", async (req, res) => {
    try {
      const { settings } = await loadSettings(req);
      const raw = String(req.query.start || "");
      const weekStart = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? P.weekStartFor(raw, settings.weekStartsOn) : P.weekStartFor(P.todayIn(settings.timezone), settings.weekStartsOn);
      const week = forViewer(req, await buildWeekFor(req, weekStart));
      const rows = [["Name", "Department", "Type", "Level", "Rate", "Date", "Day", "Start", "End", "UnpaidBreakMins", "PaidHours", "Multiplier", "LoadingAmt", "OTHours", "Wage", "Note"]];
      if (week.salaried) rows.push([`Salaried staff (${week.salaried.headcount})`, "", "Salaried", "", "", "", "", "", "", "", "", "", "", "", week.salaried.wages.toFixed(2), "combined for the week; individual salaries are private on a manager link"]);
      for (const c of week.crew) {
        if (c.payHidden) continue;
        for (const d of c.days) {
          if (c.payType === "salary") {
            if (d.rosteredCost > 0) rows.push([c.name, c.department || "", "Salaried", "", (c.weeklySalary || 0).toFixed(2) + "/wk", d.date, dayName(d.date), "", "", "", d.workedHours || "", "", "", "", d.rosteredCost.toFixed(2), "salary posted daily"]);
            continue;
          }
          for (const l of d.lines) {
            rows.push([c.name, c.department || "", c.typeLabel, c.level, c.hourlyRate.toFixed(2), l.date, l.dayType, l.start, l.end, l.unpaidBreakMins, l.hours, l.multiplier,
              (l.loadings || []).reduce((t, x) => t + x.amount, 0).toFixed(2), l.otHours || 0, l.wage.toFixed(2), [l.amended ? "amended" : "", l.forcedByManager ? "closed by manager" : ""].filter(Boolean).join("; ")]);
          }
        }
        if (c.cycle && c.cycle.overtimePremium) rows.push([c.name, c.department || "", c.typeLabel, c.level, c.hourlyRate.toFixed(2), "", "", "", "", "", "", "", "", c.cycle.overtimeHoursThisWeek, c.cycle.overtimePremium.toFixed(2), "152h cycle overtime premium"]);
      }
      rows.push([]);
      rows.push(["Totals", "", "", "", "", "", "", "", "", "", week.totals.hours, "", "", "", week.totals.projected.toFixed(2), week.totals.inOncost ? `week ${week.weekStart} to ${week.weekEnd}; in on-cost (wages ${week.totals.wages.toFixed(2)} + on-costs ${week.totals.oncost.toFixed(2)})` : `week ${week.weekStart} to ${week.weekEnd}; wages only (on-costs not included)`]);
      for (const k of ["kitchen", "service", "total"]) {
        const d = week.departments[k];
        rows.push([k, "", "", "", "", "", "", "", "", "", d.hours, "", "", "", d.projected.toFixed(2), d.budget != null ? `budget ${d.budget.toFixed(2)} (${d.targetPct}% of ${week.totals.expectedRevenue}); ${d.pct}%` : "no revenue forecast"]);
      }
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename=crewline_pay_${weekStart}.csv`);
      res.send("﻿" + rows.map((r) => r.map(csvCell).join(",")).join("\n"));
    } catch (e) { err(res, e); }
  });


  // ---------- outlook: last 2 weeks (what happened) + this week and next (forecast) ----------
  // One simple answer per week: revenue, kitchen payroll, its % and the budget.
  // Revenue: the day's actual if known, else the forecast typed in, else last 4 weeks' same weekday.
  // Kitchen payroll: finance's own figure for days in an imported workbook, else Crewline's
  // (clock-ins for days past, the roster for days ahead).
  router.get("/outlook", async (req, res) => {
    try {
      const { settings } = await loadSettings(req);
      const today = P.todayIn(settings.timezone);
      const thisWeek = P.weekStartFor(today, settings.weekStartsOn);
      const starts = [-14, -7, 0, 7].map((n) => P.addDays(thisWeek, n));
      const months = [...new Set(starts.flatMap((w) => [w.slice(0, 7), P.addDays(w, 6).slice(0, 7)]))];
      const fin = new Map();
      for (const m of months) { const f = await readFinance(req.tenantId, m); for (const d of (f && f.days) || []) if (d.revenue > 0 || d.kitchenInc > 0) fin.set(d.date, d); }
      const target = Number(settings.targets.kitchenPct) || 0;
      const weeks = [];
      for (const ws of starts) {
        const wk = await buildWeekFor(req, ws);
        let revenue = 0, kitchen = 0, guessed = 0, fromFinance = 0, closed = 0;
        const days = wk.days.map((d) => {
          const f = fin.get(d.date);
          const sug = wk.revenue.suggested ? wk.revenue.suggested[d.date] : null;
          const isClosed = Boolean(settings.closures && settings.closures[d.date]);
          let rev = f && f.revenue > 0 ? f.revenue : d.actual != null ? d.actual : d.forecast != null ? d.forecast : sug;
          const revSource = f && f.revenue > 0 ? "actual" : d.actual != null ? "actual" : d.forecast != null ? "forecast" : sug != null ? "guess" : "none";
          if (revSource === "guess") guessed++;
          if (isClosed) closed++;
          const kit = f && f.kitchenInc > 0 ? f.kitchenInc : d.kitchen;
          if (f && f.kitchenInc > 0) fromFinance++;
          revenue += rev || 0; kitchen += kit || 0;
          return { date: d.date, revenue: Math.round(rev || 0), revSource, kitchen: Math.round(kit || 0), past: d.date < today };
        });
        const pct = revenue > 0 ? Math.round((kitchen / revenue) * 1000) / 10 : null;
        const budget = Math.round(revenue * target / 100);
        const done = days.every((d) => d.past);
        weeks.push({ weekStart: ws, weekEnd: P.addDays(ws, 6), kind: done ? "actual" : ws === thisWeek ? "this" : ws < thisWeek ? "actual" : "next",
          revenue: Math.round(revenue), kitchen: Math.round(kitchen), pct, target, budget, variance: budget - Math.round(kitchen),
          guessedDays: guessed, financeDays: fromFinance, days });
      }
      res.json({ today, target, weeks });
    } catch (e) { err(res, e); }
  });

  // ---------- finance: month export, import of their workbook, animated report ----------
  const memFinance = new Map(); // `${tenantId}|${month}` → doc (no-Firestore mode)
  async function readFinance(tenantId, month) {
    if (db) { const d = await db.collection("tenants").doc(tenantId).collection("financeMonths").doc(month).get(); return d.exists ? d.data() : null; }
    return memFinance.get(`${tenantId}|${month}`) || null;
  }
  /** Store a finance month and post its revenue as each day's actual revenue (what the Pay page compares payroll to). */
  async function saveFinance(tenantId, doc, weekStartsOn = 1) {
    if (db) await db.collection("tenants").doc(tenantId).collection("financeMonths").doc(doc.month).set(doc);
    else memFinance.set(`${tenantId}|${doc.month}`, doc);
    const byWeek = {};
    for (const d of doc.days || []) if (d.revenue > 0) (byWeek[P.weekStartFor(d.date, weekStartsOn)] = byWeek[P.weekStartFor(d.date, weekStartsOn)] || {})[d.date] = Math.round(d.revenue);
    for (const [ws, days] of Object.entries(byWeek)) {
      const cur = await readWeek(tenantId, ws);
      await writeWeek(tenantId, ws, { forecast: cur.forecast || {}, actual: { ...(cur.actual || {}), ...days } });
    }
    return { days: (doc.days || []).length, revenueDays: Object.values(byWeek).reduce((t, w) => t + Object.keys(w).length, 0) };
  }
  /**
   * Load finance's payroll workbook for a venue: from the Pay page upload, or a
   * manager attaching the file to the bot. Returns { ok:false, error } when the
   * file isn't that workbook, else what was loaded plus the report built from it.
   */
  async function importFinance(tenantId, buffer, fileName) {
    const parsed = await FR.parseFinanceWorkbook(buffer);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    const req = { tenantId };
    const { settings, tenant } = await loadSettings(req);
    const doc = FR.toStored(parsed, { fileName: String(fileName || "").slice(0, 120) || null });
    const saved = await saveFinance(tenantId, doc, settings.weekStartsOn);
    const report = FR.buildReport({ venue: venueName(tenant, tenantId), month: doc.month, today: P.todayIn(settings.timezone),
      collected: await collectFor(req, doc.month, settings), oncost: settings.oncost, targets: settings.targets, finance: doc, host: settings.reportHost });
    return { ok: true, month: doc.month, monthLabel: FR.monthLabel(doc.month), through: doc.through, days: saved.days, revenue: doc.totals.revenue, kitchen: doc.totals.kitchenInc, venue: doc.venue, report };
  }
  function monthOf(req, settings) {
    const raw = String(req.query.month || "");
    return /^\d{4}-(0[1-9]|1[0-2])$/.test(raw) ? raw : P.todayIn(settings.timezone).slice(0, 7);
  }
  async function collectFor(req, month, settings) {
    const dates = FR.monthDates(month);
    const weeks = [];
    for (let ws = P.weekStartFor(dates[0], settings.weekStartsOn); ws <= dates[dates.length - 1]; ws = P.addDays(ws, 7)) weeks.push(await buildWeekFor(req, ws));
    return FR.collectMonth(weeks, month, P.todayIn(settings.timezone));
  }

  // A venue still carrying its placeholder name reports under the name on its finance workbook, if one is loaded.
  const venueName = (tenant, id) => (tenant.name && tenant.name !== id && !/^demo venue$/i.test(tenant.name) ? tenant.name : "");

  router.get("/finance.xlsx", async (req, res) => {
    try {
      const { settings, tenant } = await loadSettings(req);
      const month = monthOf(req, settings);
      const all = await collectFor(req, month, settings);
      const collected = req.isTeam ? PP.redactPeople(all) : all;
      const fin = await readFinance(req.tenantId, month);
      const wb = FR.buildWorkbook({ venue: venueName(tenant, req.tenantId) || (fin && fin.venue) || tenant.name || "", month, collected, oncost: settings.oncost });
      res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      res.setHeader("Content-Disposition", `attachment; filename=payroll_${month}.xlsx`);
      res.send(Buffer.from(await wb.xlsx.writeBuffer()));
    } catch (e) { err(res, e); }
  });

  router.post("/finance/import", express.raw({ type: () => true, limit: "15mb" }), async (req, res) => {
    try {
      if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: "No file received." });
      const r = await importFinance(req.tenantId, req.body, req.query.filename);
      if (!r.ok) return res.status(422).json({ error: r.error });
      res.json({ ok: true, month: r.month, monthLabel: r.monthLabel, through: r.through, days: r.days, revenue: r.revenue, kitchen: r.kitchen, venue: r.venue });
    } catch (e) { console.error("[pay] finance import failed:", e); res.status(500).json({ error: "Couldn't read that file." }); }
  });

  router.get("/report", async (req, res) => {
    try {
      const { settings, tenant } = await loadSettings(req);
      const month = monthOf(req, settings);
      const [collected, finance] = await Promise.all([collectFor(req, month, settings), readFinance(req.tenantId, month)]);
      const host = FR.HOSTS.includes(String(req.query.host)) ? String(req.query.host) : settings.reportHost;
      res.json(FR.buildReport({ venue: venueName(tenant, req.tenantId), month, today: P.todayIn(settings.timezone), collected, oncost: settings.oncost, targets: settings.targets, finance, host }));
    } catch (e) { err(res, e); }
  });

  // Used by the one-off venue setup (bootstrap.js) to load revenue forecasts.

  // ---------- timesheet fix-ups (one tap) ----------
  const WINDOW_DAYS = 3;
  async function currentFixes(req) {
    const { settings } = await loadSettings(req);
    const today = P.todayIn(settings.timezone);
    const windowStart = P.addDays(today, -WINDOW_DAYS);
    const [staff, roster, attendance] = await Promise.all([
      staffStore.listByTenant(req.tenantId),
      rosterInRange(req.tenantId, windowStart, P.addDays(today, 1)),
      shiftsStore.listRecentByTenant(req.tenantId, new Date(Date.now() - (WINDOW_DAYS + 2) * 86400000).toISOString()),
    ]);
    const out = TF.detect({ roster, attendance, staff, now: new Date(), timezone: settings.timezone, windowStart });
    const requests = (await TR.listPending(req.tenantId).catch(() => [])).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    // A person who asked for a fix for that day: show their request, not the guess.
    const asked = new Set(requests.map((q) => `${q.workerId}|${q.date}`));
    out.fixes = out.fixes.filter((f) => !asked.has(`${f.workerId}|${f.date}`));
    return { ...out, requests, staff, settings };
  }

  router.get("/timesheet/fixes", async (req, res) => {
    try {
      const { active, fixes, requests } = await currentFixes(req);
      res.json({ active: active || requests.length > 0, fixes, requests });
    } catch (e) { console.error("[pay] fixes failed:", e); res.status(500).json({ error: "Couldn't check timesheets." }); }
  });

  // Body: { keys: [..], overrides?: { [key]: { in, out, breakMins } } }. The fix is recomputed here, never trusted from the client.
  router.post("/timesheet/fix", async (req, res) => {
    try {
      const keys = Array.isArray(req.body && req.body.keys) ? req.body.keys.slice(0, 200) : [];
      const overrides = (req.body && req.body.overrides) || {};
      if (!keys.length) return res.status(400).json({ error: "Nothing to fix." });
      const cur = await currentFixes(req);
      const done = [], failed = [];
      for (const key of keys) {
        const fix = cur.fixes.find((f) => f.key === key);
        if (!fix) { failed.push({ key, error: "Already fixed." }); continue; }
        try {
          done.push(await TF.apply(fix, overrides[key], { shiftsStore }, { tenantId: req.tenantId, timezone: cur.settings.timezone, staff: cur.staff, by: "manager" }));
        } catch (e) { failed.push({ key, error: e.message }); }
      }
      const after = await currentFixes(req);
      res.json({ ok: !failed.length, done, failed, fixes: after.fixes, requests: after.requests });
    } catch (e) { console.error("[pay] apply fix failed:", e); res.status(500).json({ error: "Couldn't apply that fix." }); }
  });

  // A staff request from the bot. Body: { action: "approve"|"decline", date?, in?, out?, breakMins?, note? }
  router.post("/timesheet/request/:id", async (req, res) => {
    try {
      const q = await TR.getRequest(req.tenantId, req.params.id);
      if (!q) return res.status(404).json({ error: "Request not found." });
      if (q.status !== "pending") return res.status(409).json({ error: `Already ${q.status}.` });
      const b = req.body || {};
      const { settings } = await loadSettings(req);
      const staff = await staffStore.listByTenant(req.tenantId);
      const when = (d) => new Date(d + "T12:00:00Z").toLocaleDateString("en-AU", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
      if (b.action === "decline") {
        await TR.updateRequest(req.tenantId, q.id, { status: "declined", decidedAt: new Date().toISOString(), note: String(b.note || "").slice(0, 200) });
        await sendText(String(q.workerId), `Your timesheet fix for ${when(q.date)} wasn't approved.${b.note ? ` ${b.note}` : ""} Talk to your manager if it's not right.`).catch(() => {});
      } else if (b.action === "approve") {
        const t = { workerId: q.workerId, date: /^\d{4}-\d{2}-\d{2}$/.test(b.date || "") ? b.date : q.date, in: b.in || q.in, out: b.out || q.out, breakMins: b.breakMins != null && b.breakMins !== "" ? Number(b.breakMins) : q.breakMins };
        if (!/^\d{2}:\d{2}$/.test(t.in || "") || !/^\d{2}:\d{2}$/.test(t.out || "")) return res.status(400).json({ error: "Set the start and finish times first." });
        if (!isFinite(t.breakMins) || t.breakMins < 0 || t.breakMins > 240) return res.status(400).json({ error: "Break must be 0–240 minutes." });
        await TF.applyTimes(t, { shiftsStore }, { tenantId: req.tenantId, timezone: settings.timezone, staff, by: "manager" });
        await TR.updateRequest(req.tenantId, q.id, { status: "approved", decidedAt: new Date().toISOString(), applied: t });
        await sendText(String(q.workerId), `✅ Timesheet fixed: ${when(t.date)}, ${t.in}–${t.out}, ${t.breakMins ? `${t.breakMins} min break` : "no break"}.`).catch(() => {});
      } else return res.status(400).json({ error: "Approve or decline." });
      const after = await currentFixes(req);
      res.json({ ok: true, fixes: after.fixes, requests: after.requests });
    } catch (e) { console.error("[pay] request decision failed:", e); res.status(500).json({ error: e.message || "Couldn't update that request." }); }
  });

  /** This week's and next week's flags (the "Worth a look" notes) — used by the one-off venue setup to log before/after. */
  router.weekFlags = async (tenantId) => {
    const req = { tenantId };
    const { settings } = await loadSettings(req);
    const ws = P.weekStartFor(P.todayIn(settings.timezone), settings.weekStartsOn);
    const out = [];
    for (const start of [ws, P.addDays(ws, 7)]) for (const f of (await buildWeekFor(req, start)).flags || []) out.push({ week: start, text: f.text });
    return out;
  };
  router.readWeek = readWeek;
  router.writeWeek = writeWeek;
  router.saveFinance = saveFinance;
  router.importFinance = importFinance;
  return router;
};

const TIMEZONES = ["Australia/Sydney", "Australia/Melbourne", "Australia/Brisbane", "Australia/Adelaide", "Australia/Perth", "Australia/Hobart", "Australia/Darwin", "Pacific/Auckland"];

function dayName(d) { return new Date(d + "T12:00:00Z").toLocaleDateString("en-AU", { weekday: "short", timeZone: "UTC" }); }
function csvCell(v) { const s = String(v == null ? "" : v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }
function err(res, e) {
  if (e && e.status) return res.status(e.status).json({ error: e.message });
  console.error("[pay]", e);
  res.status(500).json({ error: e.message || "Payroll failed." });
}
