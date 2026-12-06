"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { InMemoryStaffStore } = require("../store");
const { InMemoryAvailabilityStore } = require("../availabilityStore");
const { setChannelResolver } = require("../whatsapp");
const cap = require("../availabilityCapture");

process.env.TELEGRAM_BOT_TOKEN = "123:test";

function stub(fn) {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, o) => { calls.push({ method: String(url).split("/").pop(), body: JSON.parse(o.body) }); return { ok: true, json: async () => ({ ok: true, result: {} }) }; };
  return Promise.resolve(fn(calls)).finally(() => { globalThis.fetch = real; setChannelResolver(null); });
}
function deps() {
  const staffStore = new InMemoryStaffStore();
  staffStore.upsert({ phone: "611", tenantId: "v", name: "Jane A", role: "staff", employmentType: "casual", telegramChatId: "1" });
  staffStore.upsert({ phone: "612", tenantId: "v", name: "Drina C", role: "staff", employmentType: "casual", telegramChatId: "2" });
  staffStore.upsert({ phone: "613", tenantId: "v", name: "Nitin D", role: "staff", employmentType: "fulltime", telegramChatId: "3" });
  staffStore.upsert({ phone: "619", tenantId: "v", name: "Mothy", role: "manager", telegramChatId: "9" });
  setChannelResolver(async (p) => (await staffStore.findByPhone(p))?.telegramChatId || null);
  return { staffStore, availabilityStore: new InMemoryAvailabilityStore() };
}
const now = new Date("2026-12-02T10:00:00"); // a Wednesday; next week = 7 Dec
const jane = { phone: "611", tenantId: "v", name: "Jane A", role: "staff", employmentType: "casual" };

test("the manager is told the moment a casual answers, with max hours and note", () =>
  stub(async (calls) => {
    const d = deps();
    const doc = await d.availabilityStore.submit("v", "611", "2026-12-07", { "2026-12-07": ["PM", "NIGHT"], "2026-12-09": ["AM", "PM", "NIGHT"] }, "grid", { maxHours: "24", note: "Mon only from 5pm" });
    assert.equal(doc.maxHours, 24);
    await cap.notifyManagers(jane, "2026-12-07", doc, d);
    const toBoss = calls.filter((c) => c.body.chat_id === "9");
    assert.equal(toBoss.length, 1);
    assert.match(toBoss[0].body.text, /Jane A — 7–13 Dec: Mon PM\/Night, Wed all day · max 24 hrs · "Mon only from 5pm"/);
  }));

test("can't work tells the manager too", () =>
  stub(async (calls) => {
    const d = deps();
    await cap.handleNotAvailable("611", jane, d, { channel: "telegram", chatId: "1" }, now);
    assert.ok(calls.some((c) => c.body.chat_id === "9" && /Jane A — 7–13 Dec: can't work/.test(c.body.text)));
  }));

test("who's free lists answers and the casuals still silent (not full-timers), and Remind pings only them", () =>
  stub(async (calls) => {
    const d = deps();
    await d.availabilityStore.submit("v", "611", "2026-12-07", { "2026-12-13": ["AM"] }, "grid", { maxHours: 24 });
    const boss = { phone: "619", tenantId: "v", name: "Mothy", role: "manager" };
    await cap.handleWhosFree("619", boss, d, { channel: "telegram", chatId: "9" }, now);
    const msg = calls.at(-1).body;
    assert.match(msg.text, /1 of 2 casuals answered/);
    assert.match(msg.text, /✅ Jane A: Sun AM · max 24 hrs/);
    assert.match(msg.text, /No answer yet: Drina C$/);
    assert.equal(msg.reply_markup.inline_keyboard[0][0].callback_data, "nudge");
    calls.length = 0;
    await cap.handleNudge("619", boss, d, { channel: "telegram", chatId: "9" }, now);
    assert.deepEqual(calls.filter((c) => c.body.chat_id !== "9").map((c) => c.body.chat_id), ["2"]);
    assert.match(calls.at(-1).body.text, /Reminder sent to Drina C/);
  }));

test("Friday afternoon digest goes to managers once", () =>
  stub(async (calls) => {
    const d = deps();
    const fri = new Date("2026-12-04T15:00:00");
    await cap.sweepWeeklyPings("v", d, {}, fri);
    await cap.sweepWeeklyPings("v", d, {}, new Date("2026-12-04T16:00:00"));
    const digests = calls.filter((c) => c.body.chat_id === "9" && /casuals answered/.test(c.body.text));
    assert.equal(digests.length, 1);
    assert.match(digests[0].body.text, /0 of 2 casuals answered/);
  }));

test("a ping that can't be delivered isn't marked as asked, and the list says who isn't on Telegram", () =>
  stub(async (calls) => {
    const d = deps();
    d.staffStore.upsert({ phone: "614", tenantId: "v", name: "Sally R", role: "staff", employmentType: "casual" }); // not linked
    const r = await cap.sweepWeeklyPings("v", d, {}, new Date("2026-12-02T10:00:00"));
    assert.equal(r.asked, 2); // Jane and Drina; Sally couldn't be reached
    const doc = await d.availabilityStore.find("v", "614", "2026-12-07");
    assert.ok(!doc || !doc.askedAt);
    const s = await cap.availabilitySummary("v", d, now);
    assert.match(s.text, /Not on Telegram yet, so they can't be asked: Sally R/);
    assert.deepEqual(s.waiting.map((p) => p.name).sort(), ["Drina C", "Jane A"]);
  }));

test("a failed WhatsApp send reports ok:false so it is never counted as delivered", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 400, json: async () => ({ error: { message: "nope" } }) });
  try {
    const r = await require("../whatsappCloudApi").sendText("61400000000", "hi", { phoneNumberId: "1", token: "t" });
    assert.equal(r.ok, false);
  } finally { globalThis.fetch = real; }
});
