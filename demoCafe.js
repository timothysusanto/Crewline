"use strict";

/**
 * demoCafe.js — a made-up venue ("Demo Cafe") to show Crewline to a prospect.
 *
 * It lives beside real venues as its own tenant, so a demo never shows a real venue's people or
 * pay. Its crew are invented and use the phone numbers ACMA reserves for fiction (0491 57x xxx),
 * so no real person can ever be messaged or matched. Nobody in it is connected to Telegram.
 *
 * ensureDemoCafe() is safe to call again and again: it creates the venue once, and keeps this
 * week's and next week's roster and sales forecast filled in so the demo always looks current.
 */

const crypto = require("crypto");
const P = require("./payroll");

const TENANT_ID = "demo-cafe";
const TZ = "Australia/Perth";
const SECTIONS = ["Management", "Kitchen", "Front of house", "Bar"];

const CREW = [
  { phone: "61491570006", name: "Sam Carter", title: "Owner", section: "Management", role: "owner", department: "service", employmentType: "fulltime", payType: "salary", annualSalary: 80000, level: "L6" },
  { phone: "61491570156", name: "Mei Tanaka", title: "Head Chef", section: "Kitchen", role: "manager", department: "kitchen", employmentType: "fulltime", level: "L5", hourlyRate: 34 },
  { phone: "61491570157", name: "Diego Alvarez", title: "Cook", section: "Kitchen", role: "staff", department: "kitchen", employmentType: "casual", level: "L3" },
  { phone: "61491570158", name: "Aroha Ngata", title: "Kitchen Hand", section: "Kitchen", role: "staff", department: "kitchen", employmentType: "casual", level: "L1" },
  { phone: "61491570159", name: "Chloe Martin", title: "Floor Supervisor", section: "Front of house", role: "staff", department: "service", employmentType: "parttime", level: "L3", contractHours: 30 },
  { phone: "61491570110", name: "Liam O'Brien", title: "Wait staff", section: "Front of house", role: "staff", department: "service", employmentType: "casual", level: "L2" },
  { phone: "61491571266", name: "Priya Nair", title: "Wait staff", section: "Front of house", role: "staff", department: "service", employmentType: "casual", level: "L2" },
  { phone: "61491571491", name: "Jack Wilson", title: "Barista", section: "Bar", role: "staff", department: "service", employmentType: "casual", level: "L2" },
];

// [day offset from Monday, start, end]
const PLAN = {
  "61491570006": [[1, "08:00", "16:00"], [2, "08:00", "16:00"], [3, "08:00", "16:00"], [4, "12:00", "21:00"], [5, "12:00", "21:00"]],
  "61491570156": [[1, "07:00", "15:30"], [2, "07:00", "15:30"], [3, "07:00", "15:30"], [4, "13:00", "21:30"], [5, "13:00", "21:30"]],
  "61491570157": [[3, "15:00", "21:30"], [4, "07:00", "13:00"], [5, "07:00", "13:00"], [6, "07:00", "15:00"]],
  "61491570158": [[4, "16:00", "22:00"], [5, "16:00", "22:00"], [6, "08:00", "14:00"]],
  "61491570159": [[1, "07:00", "13:00"], [2, "07:00", "13:00"], [3, "07:00", "13:00"], [4, "15:00", "21:00"], [5, "15:00", "21:00"]],
  "61491570110": [[4, "17:00", "22:00"], [5, "11:00", "17:00"], [6, "08:00", "14:00"]],
  "61491571266": [[2, "11:00", "15:00"], [5, "17:00", "22:00"], [6, "09:00", "15:00"]],
  "61491571491": [[1, "06:30", "12:30"], [2, "06:30", "12:30"], [3, "06:30", "12:30"], [4, "06:30", "12:30"], [5, "06:30", "12:30"], [6, "07:00", "13:00"]],
};
// Sales by weekday, Mon..Sun (closed Monday).
const SALES = [0, 2600, 2800, 3400, 5200, 6100, 4300];

async function ensureDemoCafe({ staffStore, rosterStore, tenantStore, db }) {
  let tenant = await tenantStore.findById(TENANT_ID);
  if (!tenant) {
    try {
      tenant = await tenantStore.create(TENANT_ID, {
        name: "Demo Cafe", plan: "demo", staffLimit: 15, active: true, isDemo: true,
        dashboardKey: "demo-" + crypto.randomBytes(9).toString("base64url"),
        ownerPhone: CREW[0].phone, ownerName: CREW[0].name, createdAt: new Date().toISOString(),
        sections: SECTIONS, fixedCosts: [],
        payroll: { weekStartsOn: 1, timezone: TZ, targets: { kitchenPct: 14, totalPct: 34 }, oncost: { include: false } },
      });
    } catch (e) { if (e.message !== "TENANT_EXISTS") throw e; tenant = await tenantStore.findById(TENANT_ID); }
    for (const [i, c] of CREW.entries()) {
      const existing = await staffStore.findByPhone(c.phone);
      if (existing && existing.tenantId && existing.tenantId !== TENANT_ID) continue; // never take over a real record
      await staffStore.upsert({ awardCode: "MA000009", ...c, tenantId: TENANT_ID, active: true, sortOrder: (i + 1) * 10 });
    }
  }
  if (!tenant || tenant.isDemo !== true) return { created: false, skipped: "not a demo venue" };

  // Keep this week and next week rostered, with a sales forecast.
  const thisWeek = P.weekStartFor(P.todayIn(TZ), 1);
  let added = 0;
  for (const ws of [thisWeek, P.addDays(thisWeek, 7)]) {
    const have = await rosterStore.listByRange(TENANT_ID, ws, P.addDays(ws, 6));
    if (!have.length) {
      for (const [workerId, days] of Object.entries(PLAN)) {
        for (const [off, start, end] of days) {
          await rosterStore.addShift({ tenantId: TENANT_ID, workerId, date: P.addDays(ws, off), start, end, role: null, unpaidBreakMins: 30, published: ws === thisWeek });
          added++;
        }
      }
    }
    if (db) {
      const ref = db.collection("tenants").doc(TENANT_ID).collection("payWeeks").doc(ws);
      const doc = await ref.get();
      if (!doc.exists) {
        const forecast = {};
        SALES.forEach((v, i) => { if (v) forecast[P.addDays(ws, i)] = v; });
        await ref.set({ weekStart: ws, forecast, actual: {}, updatedAt: new Date().toISOString() });
      }
    }
  }
  return { created: true, shiftsAdded: added, tenantId: TENANT_ID };
}

module.exports = { ensureDemoCafe, TENANT_ID, CREW };
