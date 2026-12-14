"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { buildStores } = require("../stores");
const { ensureDemoCafe, CREW } = require("../demoCafe");
const P = require("../payroll");

test("Demo Cafe: created once with made-up crew, rostered this week and next, never duplicated", async () => {
  const stores = buildStores();
  const r1 = await ensureDemoCafe({ ...stores, db: null });
  assert.equal(r1.created, true);
  assert.ok(r1.shiftsAdded > 40);
  const t = await stores.tenantStore.findById("demo-cafe");
  assert.equal(t.isDemo, true);
  assert.match(t.dashboardKey, /^demo-[\w-]{12}$/);
  const crew = await stores.staffStore.listByTenant("demo-cafe");
  assert.equal(crew.length, CREW.length);
  assert.ok(crew.every((c) => /^6149157\d{4}$/.test(c.phone) && !c.telegramChatId), "fictional numbers, nobody linked");
  const ws = P.weekStartFor(P.todayIn("Australia/Perth"), 1);
  const next = await stores.rosterStore.listByRange("demo-cafe", P.addDays(ws, 7), P.addDays(ws, 13));
  assert.ok(next.length > 20 && next.every((s) => !s.published));
  const r2 = await ensureDemoCafe({ ...stores, db: null });
  assert.equal(r2.shiftsAdded, 0);
});

test("Demo Cafe never touches a real venue that happens to use its id", async () => {
  const stores = buildStores();
  await stores.tenantStore.create("demo-cafe", { name: "A real cafe", active: true });
  const r = await ensureDemoCafe({ ...stores, db: null });
  assert.equal(r.created, false);
  assert.equal((await stores.staffStore.listByTenant("demo-cafe")).length, 0);
});
