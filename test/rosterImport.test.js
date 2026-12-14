"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const R = require("../rosterImport");
const { buildStores } = require("../stores");
const { handleIncoming } = require("../router");

const staff = [
  { name: "Aarav Sharma", phone: "61400000001" }, { name: "Maria Gomez", phone: "61400000002" },
  { name: "Tim Susanto", phone: "61400000003" }, { name: "Jess Kim", phone: "61400000004" },
];
const fx = (f) => fs.readFileSync(path.join(__dirname, "fixtures", f));
const today = "2026-11-07";

test("times: 12h, 24h, bare and overnight", () => {
  const t = (s) => R.parseTimes(s).ranges.map((r) => `${r.start}-${r.end}`);
  assert.deepEqual(t("10am-6:30pm"), ["10:00-18:30"]);
  assert.deepEqual(t("7:00-15:30"), ["07:00-15:30"]);
  assert.deepEqual(t("7-3"), ["07:00-15:00"]);
  assert.deepEqual(t("5-11pm"), ["17:00-23:00"]);
  assert.deepEqual(t("10-6pm"), ["10:00-18:00"]);
  assert.deepEqual(t("22:00-02:00"), ["22:00-02:00"]);
  assert.deepEqual(t("10-2, 5-10pm"), ["10:00-14:00", "17:00-22:00"]);
  assert.deepEqual(t("OFF"), []);
});

test("Excel and PDF versions of the same roster give the same shifts", async () => {
  const x = await R.importRoster(fx("roster.xlsx"), { filename: "roster.xlsx", staff, today });
  const p = await R.importRoster(fx("roster.pdf"), { filename: "roster.pdf", staff, today });
  for (const r of [x, p]) {
    assert.equal(r.ok, true);
    assert.equal(r.weekStart, "2026-11-09");
    assert.equal(r.shifts.length, 19);
    assert.deepEqual(r.unmatched, [{ name: "Sam Unknown", count: 1 }]);
    assert.ok(r.shifts.find((s) => s.name === "Tim Susanto" && s.date === "2026-11-09" && s.start === "08:00" && s.end === "17:00"), "first-name match + 8-5");
    assert.ok(!r.shifts.find((s) => s.name === "Aarav Sharma" && s.date === "2026-11-10"), "OFF is not a shift");
  }
  const key = (r) => r.shifts.map((s) => `${s.workerId}|${s.date}|${s.start}|${s.end}`).sort().join();
  assert.equal(key(x), key(p));
});

test("weekday-only headers use the chosen week; days down the side also work", async () => {
  const csv = Buffer.from("Name,Mon,Tue,Wed\nJess Kim,9-5,,10am-4pm\nMaria,OFF,7-3,\n");
  const r = await R.importRoster(csv, { filename: "r.csv", staff, today, weekStart: "2026-11-16" });
  assert.equal(r.weekStart, "2026-11-16");
  assert.deepEqual(r.shifts.map((s) => `${s.name} ${s.date} ${s.start}-${s.end}`).sort(), ["Jess Kim 2026-11-16 09:00-17:00", "Jess Kim 2026-11-18 10:00-16:00", "Maria Gomez 2026-11-17 07:00-15:00"]);
  const side = Buffer.from("Day,Jess Kim,Maria Gomez\nMon,9-5,\nTue,,7-3\nWed,10-4,\n");
  const t = await R.importRoster(side, { filename: "r.csv", staff, today, weekStart: "2026-11-16" });
  assert.equal(t.shifts.length, 3);
});

test("a two-week roster with repeated weekdays counts forward", async () => {
  const csv = Buffer.from("Name,Mon,Tue,Mon,Tue\nJess Kim,9-5,9-5,9-5,9-5\n");
  const r = await R.importRoster(csv, { filename: "r.csv", staff, today, weekStart: "2026-11-09" });
  assert.deepEqual(r.shifts.map((s) => s.date), ["2026-11-09", "2026-11-10", "2026-11-16", "2026-11-17"]);
});

test("unreadable files fail kindly", async () => {
  assert.equal((await R.importRoster(Buffer.from("hello"), { filename: "x.txt", staff })).ok, false);
  assert.match((await R.importRoster(Buffer.from("a"), { filename: "old.xls", staff })).error, /xlsx/);
  assert.match((await R.importRoster(Buffer.from("Name,Notes\nJess,hi\n"), { filename: "r.csv", staff })).error, /days/);
});

test("commit saves drafts once; sending the same file twice adds nothing", async () => {
  const { rosterStore } = buildStores();
  const r = await R.importRoster(fx("roster.xlsx"), { filename: "r.xlsx", staff, today });
  const a = await R.commitShifts({ rosterStore, tenantId: "v", shifts: r.shifts });
  const b = await R.commitShifts({ rosterStore, tenantId: "v", shifts: r.shifts });
  assert.deepEqual([a.added, a.skipped, b.added, b.skipped], [19, 0, 0, 19]);
  assert.ok((await rosterStore.listByRange("v", "2026-11-09", "2026-11-15")).every((s) => s.published === false));
});

test("Telegram: a manager sends the file, replies ADD; a crew member is refused", async () => {
  const tg = require("../telegramClient");
    const sent = [];
  // The handler goes through ./whatsapp, which routes Telegram chats to telegramClient; stub that layer.
  const stores = buildStores();
  for (const s of staff) await stores.staffStore.upsert({ ...s, tenantId: "v", role: s.name === "Maria Gomez" ? "manager" : "staff", active: true });
  const orig = { send: tg.sendText, fetch: tg.fetchMediaBinary, btn: tg.sendButtons };
  const taps = [];
  tg.sendText = async (_c, body) => { sent.push(body); return { ok: true }; };
  tg.sendButtons = async (_c, body, rows) => { sent.push(body); taps.push(rows.flat().map((b) => b.data)); return { ok: true }; };
  tg.fetchMediaBinary = async () => ({ buffer: fx("roster.pdf"), mimeType: "application/pdf" });
  try {
    const ctx = { tenantId: "v", channel: "telegram", chatId: "1" };
    const doc = { type: "document", document: { id: "f1", name: "roster.pdf", mime: "application/pdf" }, caption: "" };
    await handleIncoming({ from: "61400000001", ...doc }, stores, ctx);
    assert.match(sent.pop(), /Only a manager/);
    await handleIncoming({ from: "61400000002", ...doc }, stores, ctx);
    assert.match(sent.join("\n"), /Found a roster: Mon 9 Nov – Sun 15 Nov/);
    assert.match(sent.join("\n"), /Tap Update roster/);
    assert.deepEqual(taps.pop(), ["add", "cancel"]); // the two buttons under the summary
    await handleIncoming({ from: "61400000002", type: "text", text: { body: "add" } }, stores, ctx);
    assert.match(sent.pop(), /Roster updated: 19 added/);
    assert.equal((await stores.rosterStore.listByRange("v", "2026-11-09", "2026-11-15")).length, 19);
  } finally { tg.sendText = orig.send; tg.fetchMediaBinary = orig.fetch; tg.sendButtons = orig.btn; }
});

test("compact 24-hour times (0530-1336, 1700-0000) and rows of RDO", async () => {
  const t = (s) => R.parseTimes(s).ranges.map((r) => `${r.start}-${r.end}`);
  assert.deepEqual(t("0530-1336"), ["05:30-13:36"]);
  assert.deepEqual(t("1700-0000"), ["17:00-00:00"]);
  assert.deepEqual(t("1430-2230"), ["14:30-22:30"]);
  assert.deepEqual(t("RDO"), []); assert.deepEqual(t("Requested Day Off"), []);
  assert.deepEqual(t("DDP 40 PAX + 25PAX"), []); assert.deepEqual(t("0/34"), []);
  const csv = Buffer.from("Date,Role,9-Nov-26,10-Nov-26,11-Nov-26\nDay,Role,Monday,Tuesday,Wednesday\nNitin D,CDP,RDO,0530-1336,1500-2230\nEvents,,374,409,419\n");
  const r = await R.importRoster(csv, { filename: "r.csv", staff: [{ name: "Nitin D", phone: "1" }], today: "2026-11-07" });
  assert.deepEqual(r.shifts.map((s) => `${s.date} ${s.start}-${s.end}`), ["2026-11-10 05:30-13:36", "2026-11-11 15:00-22:30"]);
  assert.deepEqual(r.unmatched, []);
});

test("wrapped task notes: a cell that runs over several lines stays with its own person", () => {
  // Mia's Tue cell wraps over 2 lines with the first line ABOVE her name; Ben's cells wrap too.
  const c = (text, x) => ({ text, c: x });
  const row = (y, ...cells) => Object.assign(cells, { y });
  const rows = [
    row(700, c("Name", 40), c("Mon", 150), c("Tue", 250), c("Wed", 350)),
    row(600, c("1100-2000 Miss Mi", 250)),
    row(590, c("Mia Gomez", 40), c("RDO", 150), c("Lunch", 250), c("1500-2230 Fryer", 350)),
    row(560, c("0900-1500 Prep", 150)),
    row(550, c("Ben Kim", 40), c("Function + Sandwich", 150), c("RDO", 250), c("1330-1500 Bar &1800-", 350)),
    row(540, c("000 Bar+KS", 350)),
  ];
  const people = [{ name: "Mia Gomez", phone: "1" }, { name: "Ben Kim", phone: "2" }];
  const r = R.parseRows(rows, people, { today: "2026-11-20", weekStart: "2026-11-23" });
  const got = r.shifts.map((s) => `${s.name} ${s.date.slice(8)} ${s.start}-${s.end} [${s.role}]`).sort();
  assert.deepEqual(got, [
    "Ben Kim 23 09:00-15:00 [Prep Function + Sandwich]",
    "Ben Kim 25 13:30-15:00 [Bar & Bar+KS]",
    "Ben Kim 25 18:00-00:00 [Bar & Bar+KS]",
    "Mia Gomez 24 11:00-20:00 [Miss Mi Lunch]",
    "Mia Gomez 25 15:00-22:30 [Fryer]",
  ]);
});

test("a task word starting with p/a is not read as pm/am (\"1500-2100 Prep\")", () => {
  assert.deepEqual(R.parseTimes("0900-1500 Prep").ranges, [{ start: "09:00", end: "15:00" }]);
  assert.equal(R.parseTimes("0900-1500 Prep").rest, "Prep");
  assert.deepEqual(R.parseTimes("1500-2230 Larder").ranges, [{ start: "15:00", end: "22:30" }]);
  assert.deepEqual(R.parseTimes("9-5pm").ranges, [{ start: "09:00", end: "17:00" }]);
});

test("a lone start time such as 1100 is read as an 8-hour day (11:00-19:00) and reported as assumed", () => {
  const c = (text, x) => ({ text, c: x });
  const row = (y, ...cells) => Object.assign(cells, { y });
  const rows = [row(700, c("Name", 40), c("Mon", 150), c("Tue", 250), c("Wed", 350)), row(600, c("Tim Susanto", 40), c("RDO", 150), c("1100", 250), c("1100", 350))];
  const r = R.parseRows(rows, [{ name: "Tim Susanto", phone: "3" }], { today: "2026-11-20", weekStart: "2026-11-23" });
  assert.deepEqual(r.shifts.map((s) => `${s.date.slice(8)} ${s.start}-${s.end}`), ["24 11:00-19:00", "25 11:00-19:00"]);
  assert.equal(r.shifts[0].unpaidBreakMins, 30);
  assert.equal(r.assumed.length, 2);
});

test("sending an adjusted roster again changes the shifts in place (no duplicates) and takes off days now off, published or not", async () => {
  const { InMemoryRosterStore } = require("../rosterStore");
  const store = new InMemoryRosterStore();
  const today = "2026-11-20";
  const sh = (workerId, date, start, end, role) => ({ workerId, date, start, end, role: role || null, unpaidBreakMins: 30 });
  const first = [sh("1", "2026-11-24", "15:00", "22:30"), sh("1", "2026-11-25", "15:00", "22:30"), sh("1", "2026-11-26", "15:00", "22:30"), sh("2", "2026-11-24", "07:00", "12:00")];
  assert.equal((await R.commitShifts({ rosterStore: store, tenantId: "v", shifts: first, replace: true, today })).added, 4);
  // publish worker 1's Thursday, then send an adjusted file without it
  const all = await store.listByRange("v", "2026-11-23", "2026-11-29");
  await store.update("v", all.find((s) => s.workerId === "1" && s.date === "2026-11-26").id, { published: true });
  const second = [sh("1", "2026-11-24", "17:00", "22:30", "Fryer"), sh("1", "2026-11-25", "15:00", "22:30"), sh("2", "2026-11-24", "07:00", "12:00"), sh("3", "2026-11-25", "09:00", "15:00"), sh("2", "2026-11-27", "07:00", "12:00")];
  const r = await R.commitShifts({ rosterStore: store, tenantId: "v", shifts: second, replace: true, today });
  assert.deepEqual([r.updated, r.added, r.removed, r.skipped], [1, 2, 1, 2]);
  assert.deepEqual(r.removedFor, ["1"]);
  const now = (await store.listByRange("v", "2026-11-23", "2026-11-29")).map((s) => `${s.workerId} ${s.date.slice(8)} ${s.start}-${s.end}${s.role ? " " + s.role : ""}`).sort();
  assert.deepEqual(now, ["1 24 17:00-22:30 Fryer", "1 25 15:00-22:30", "2 24 07:00-12:00", "2 27 07:00-12:00", "3 25 09:00-15:00"]);
  // default (bootstrap/setup) mode is still add-only
  const a = await R.commitShifts({ rosterStore: store, tenantId: "v", shifts: [sh("1", "2026-11-24", "10:00", "11:00")] });
  assert.equal(a.added, 1);
});

test("someone listed on the file with an empty row loses their shifts for those days; past days are kept", async () => {
  const { InMemoryRosterStore } = require("../rosterStore");
  const store = new InMemoryRosterStore();
  const sh = (workerId, date, start, end) => ({ workerId, date, start, end, role: null, unpaidBreakMins: 30 });
  await R.commitShifts({ rosterStore: store, tenantId: "v", shifts: [sh("9", "2026-11-30", "15:00", "22:30"), sh("9", "2026-12-02", "15:00", "22:30"), sh("9", "2026-12-04", "15:00", "22:30"), sh("8", "2026-12-08", "15:00", "22:30")], replace: true, today: "2026-11-29" });
  for (const s of await store.listByRange("v", "2026-11-30", "2026-12-08")) await store.update("v", s.id, { published: true });
  const dates = ["2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06"];
  const r = await R.commitShifts({ rosterStore: store, tenantId: "v", shifts: [sh("1", "2026-12-01", "05:30", "13:30")], listed: [{ workerId: "1", name: "A" }, { workerId: "9", name: "Drina C" }], dates, replace: true, today: "2026-12-02" });
  const left = (await store.listByRange("v", "2026-11-30", "2026-12-08")).map((s) => `${s.workerId} ${s.date.slice(5)}`).sort();
  assert.deepEqual(left, ["1 12-01", "8 12-08", "9 11-30"]); // Mon already happened; Wed + Fri gone; worker 8 isn't on this file and is untouched
  assert.equal(r.removed, 2);
  assert.deepEqual(r.removedFor, ["9"]);
});

test("the grid reports everyone listed (even empty rows), the file's dates, and a written break", () => {
  const c = (text, x) => ({ text, c: x });
  const row = (y, ...cells) => Object.assign(cells, { y });
  const rows = [row(700, c("Name", 40), c("Mon", 150), c("Tue", 250), c("Wed", 350)),
    row(600, c("Ilaria", 40), c("RDO", 150), c("1100-2100 Grill 1Hr BrEAK", 250), c("1500-2230 Grill", 350)),
    row(500, c("Drina C", 40)),
    row(400, c("Joanalyn S", 40), c("Request OFF", 250))];
  const staff = [{ name: "Ilaria", phone: "1" }, { name: "Drina C", phone: "2" }, { name: "Joanalyn S", phone: "3" }];
  const r = R.parseRows(rows, staff, { today: "2026-11-29", weekStart: "2026-11-30" });
  assert.deepEqual(r.listed.map((x) => x.name).sort(), ["Drina C", "Ilaria", "Joanalyn S"]);
  assert.deepEqual(r.dates, ["2026-11-30", "2026-12-01", "2026-12-02"]);
  const tue = r.shifts.find((s) => s.date === "2026-12-01");
  assert.equal(tue.unpaidBreakMins, 60);
  assert.equal(tue.role, "Grill");
});

test("the file sets crew order, job titles and a guessed section for people not placed yet", async () => {
  const c = (text, x) => ({ text, c: x });
  const row = (y, ...cells) => Object.assign(cells, { y });
  const rows = [row(900, c("Name", 40), c("Role", 120), c("Mon", 200), c("Tue", 300), c("Wed", 400)),
    row(800, c("Timothy Susanto", 40), c("Exec Chef", 120), c("1100", 200), c("1100", 300)),
    row(700, c("Nitin D", 40), c("CDP", 120), c("0530-1336", 200), c("0530-1336", 300)),
    row(600, c("Prasanth D", 40), c("CDP", 120), c("1500-2230 Fryer", 300), c("1500-2230 Fryer", 400)),
    row(500, c("Rafael M", 40), c("Commis", 120), c("1500-2230", 300), c("1500-2230 IRD/BAR", 400)),
    row(400, c("Susanti F", 40), c("KS", 120), c("1700-0000", 200)),
    row(300, c("Drina C", 40), c("Commis", 120))];
  const staff = ["Timothy Susanto", "Nitin D", "Prasanth D", "Rafael M", "Susanti F", "Drina C"].map((name, i) => ({ name, phone: String(i + 1) }));
  const r = R.parseRows(rows, staff, { today: "2026-11-29", weekStart: "2026-11-30" });
  const by = Object.fromEntries(r.listed.map((p) => [p.name, p]));
  assert.deepEqual(r.listed.map((p) => p.name), ["Timothy Susanto", "Nitin D", "Prasanth D", "Rafael M", "Susanti F", "Drina C"]);
  assert.equal(by["Timothy Susanto"].title, "Exec Chef");
  assert.deepEqual(r.listed.map((p) => p.section), ["Management", "Breakfast & C&E", "Miss Mi", "IRD & Bar", "Kitchen Steward", null]);

  const { InMemoryStaffStore } = require("../store");
  const store = new InMemoryStaffStore();
  staff.forEach((s) => store.upsert({ ...s, tenantId: "v" }));
  await store.updateFields("3", { section: "IRD & Bar" }); // set by hand: kept
  await R.applyCrewLayout(store, "v", r.listed);
  const prasanth = await store.findByPhone("3");
  assert.equal(prasanth.section, "IRD & Bar");
  assert.equal(prasanth.sortOrder, 20);
  assert.equal((await store.findByPhone("1")).section, "Management");
  assert.equal((await store.findByPhone("6")).section, undefined);
});

test("sections fit the venue: a new venue gets its own generic groups, not the first venue's", () => {
  assert.deepEqual(R.sectionsFor(null, "harbour-cafe"), ["Management", "Kitchen", "Front of house", "Bar"]);
  assert.deepEqual(R.sectionsFor({ sections: ["Floor", "Pastry", "Floor"] }, "harbour-cafe"), ["Floor", "Pastry"]);
  assert.ok(R.sectionsFor(null, "demo-venue").includes("Miss Mi"));
  const gen = R.DEFAULT_SECTIONS;
  assert.equal(R.fitSection("Miss Mi", "CDP", gen), "Kitchen");
  assert.equal(R.fitSection("Management", "Exec Chef", gen), "Management");
  assert.equal(R.fitSection("IRD & Bar", "Bartender", gen), "Bar");
  assert.equal(R.fitSection(null, "Wait staff", gen), "Front of house");
  assert.equal(R.fitSection(null, "Pastry chef", ["Floor", "Pastry"]), "Pastry");
  assert.equal(R.fitSection("Miss Mi", "CDP", R.SECTIONS), "Miss Mi");
  assert.equal(R.fitSection(null, "", gen), null);
});
