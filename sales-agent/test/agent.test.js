'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { load } = require('../src/config');
const { Store } = require('../src/store');
const { normalise, keep } = require('../src/leads');
const { normaliseCreator, keepCreator } = require('../src/creators');
const { writeDraft, OPT_OUT } = require('../src/drafts');
const { ideaFor, writePost } = require('../src/content');
const { createBot } = require('../src/bot');
const { createScheduler, localParts } = require('../src/scheduler');

function setup(env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-'));
  const cfg = load({ OWNER_SETUP_CODE: 'abc123', SENDER_PHONE: '0400 000 000', ...env });
  const store = new Store(dir);
  const sent = [];
  const tg = {
    send: async (chatId, text, buttons) => { sent.push({ chatId, text, buttons }); return {}; },
    editButtons: async () => ({}),
    answer: async () => ({}),
  };
  const venues = [
    normalise({ placeId: 'p1', title: 'Little Fish', categoryName: 'Cafe', neighborhood: 'Leederville', reviewsCount: 400, totalScore: 4.6, website: 'https://lf.example', url: 'https://maps.example/p1' }),
    normalise({ placeId: 'p2', title: 'Big Grill', categoryName: 'Restaurant', city: 'Perth', reviewsCount: 900, phone: '08 9000 0000' }),
  ];
  const creators = [normaliseCreator({ authorMeta: { name: 'trucktalk', nickName: 'Truck Talk', fans: 15000, region: 'US' } })];
  const bot = createBot({ store, tg, cfg, deps: { findLeads: async () => ({ leads: venues, errors: [] }), findCreators: async () => ({ leads: creators, errors: [] }) } });
  return { cfg, store, sent, bot, dir };
}

const msg = (text, chatId = 42) => ({ message: { chat: { id: chatId }, text } });
const cb = (data, chatId = 42) => ({ callback_query: { id: 'q', data, message: { chat: { id: chatId }, message_id: 7 } } });

test('only the setup code links the owner', async () => {
  const { bot, store, sent } = setup();
  await bot.handleUpdate(msg('/start wrong'));
  assert.strictEqual(store.ownerChatId, null);
  await bot.handleUpdate(msg('/start abc123'));
  assert.strictEqual(store.ownerChatId, 42);
  await bot.handleUpdate(msg('/venue', 99));
  assert.match(sent.at(-1).text, /private/);
});

test('lead filter drops chains, closed and quiet venues', () => {
  const cfg = load({});
  assert.ok(keep(normalise({ placeId: 'a', title: 'Mary Street Bakery', reviewsCount: 500 }), cfg));
  assert.ok(!keep(normalise({ placeId: 'b', title: "McDonald's Perth", reviewsCount: 5000 }), cfg));
  assert.ok(!keep(normalise({ placeId: 'c', title: 'Tiny Cafe', reviewsCount: 10 }), cfg));
  assert.ok(!keep(normalise({ placeId: 'd', title: 'Gone Bar', reviewsCount: 500, permanentlyClosed: true }), cfg));
  assert.ok(!keep(normalise({ placeId: 'e', title: 'Novotel Perth Langley', reviewsCount: 900 }), cfg));
});

test('creator filter keeps US micro-creators only', () => {
  const cfg = load({});
  assert.ok(keepCreator(normaliseCreator({ authorMeta: { name: 'a', fans: 10000, region: 'US' } }), cfg));
  assert.ok(!keepCreator(normaliseCreator({ authorMeta: { name: 'b', fans: 900, region: 'US' } }), cfg));
  assert.ok(!keepCreator(normaliseCreator({ authorMeta: { name: 'c', fans: 5000000, region: 'US' } }), cfg));
  assert.ok(!keepCreator(normaliseCreator({ authorMeta: { name: 'd', fans: 10000, region: 'GB' } }), cfg));
});

test('template drafts carry sender and opt-out, no Claude key needed', async () => {
  const cfg = load({ SENDER_PHONE: '0400 000 000' });
  const d = await writeDraft({ name: 'Little Fish', suburb: 'Leederville', category: 'Cafe' }, cfg);
  assert.strictEqual(d.source, 'template');
  assert.ok(d.body.includes(OPT_OUT));
  assert.ok(d.body.includes('0400 000 000'));
  assert.ok(d.body.includes('$99'));
  const dm = await writeDraft({ track: 'kf', handle: 'trucktalk', name: 'Truck Talk' }, cfg);
  assert.match(dm.body, /40%/);
});

test('Claude drafts fall back to the template on failure', async () => {
  const cfg = load({ ANTHROPIC_API_KEY: 'x' });
  const failing = async () => ({ ok: false, status: 500 });
  const d = await writeDraft({ name: 'Little Fish' }, cfg, 'pitch', failing);
  assert.strictEqual(d.source, 'template');
});

test('find, draft, approve, then outcome', async () => {
  const { bot, store, sent } = setup();
  await bot.handleUpdate(msg('/start abc123'));
  await bot.handleUpdate(cb('m:findv'));
  assert.strictEqual(store.counts().new, 2);
  await bot.handleUpdate(msg('/venue'));
  const card = sent.at(-1);
  assert.match(card.text, /Big Grill/); // most reviews first
  const n = store.all().find((l) => l.name === 'Big Grill').n;
  assert.strictEqual(card.buttons[0][0].callback_data, `a:${n}`);
  await bot.handleUpdate(cb(`a:${n}`));
  const lead = store.byN(n);
  assert.strictEqual(lead.status, 'pitched');
  assert.ok(new Date(lead.followUpAt) > new Date());
  assert.match(sent.at(-1).text, /Ready to send/);
  await bot.handleUpdate(cb(`p:${n}`));
  assert.strictEqual(store.byN(n).status, 'paying');
});

test('edit replaces the draft text', async () => {
  const { bot, store, sent } = setup();
  await bot.handleUpdate(msg('/start abc123'));
  await bot.handleUpdate(cb('m:findv'));
  await bot.handleUpdate(msg('/venue'));
  const lead = store.all().find((l) => l.status === 'drafted');
  await bot.handleUpdate(cb(`e:${lead.n}`));
  await bot.handleUpdate(msg('Subject: Quick hello\n\nHi chef, my own words here.'));
  const after = store.get(lead.id);
  assert.strictEqual(after.draft.subject, 'Quick hello');
  assert.strictEqual(after.draft.body, 'Hi chef, my own words here.');
  assert.match(sent.at(-1).text, /my own words/);
});

test('creator track works end to end', async () => {
  const { bot, store, sent } = setup();
  await bot.handleUpdate(msg('/start abc123'));
  await bot.handleUpdate(cb('m:findc'));
  await bot.handleUpdate(msg('/creator'));
  assert.match(sent.at(-1).text, /@trucktalk/);
  const c = store.all().find((l) => l.track === 'kf');
  await bot.handleUpdate(cb(`a:${c.n}`));
  assert.match(sent.at(-1).text, /TikTok DM/);
  assert.strictEqual(store.counts('kf').pitched, 1);
});

test('post ideas rotate and include the call to action', async () => {
  const cfg = load({});
  assert.notStrictEqual(ideaFor(0).topic, ideaFor(1).topic);
  const p = await writePost(3, cfg);
  assert.match(p.body, /Opening Roadmap/);
});

test('Perth local time is UTC+8', () => {
  const t = localParts(new Date('2026-12-21T00:30:00Z'), 'Australia/Perth');
  assert.deepStrictEqual(t, { day: '2026-12-21', hour: 8, weekday: 1 });
});

test('scheduler: search Monday 7am, post 7am, drafts and follow-ups 8am, once a day', async () => {
  const { bot, store, cfg, sent } = setup();
  await bot.handleUpdate(msg('/start abc123'));
  let clock = new Date('2026-12-20T23:10:00Z'); // Mon 21 Dec 07:10 Perth
  const sched = createScheduler({ store, bot, cfg, now: () => clock });
  assert.deepStrictEqual(await sched.tick(), ['search', 'post']);
  assert.deepStrictEqual(await sched.tick(), []);
  clock = new Date('2026-12-21T00:10:00Z'); // 08:10 Perth
  assert.deepStrictEqual(await sched.tick(), ['daily']);
  assert.strictEqual(store.counts().drafted, 2);
  assert.strictEqual(store.counts('kf').drafted, 1);
  // approve one, move time past the follow-up date, and the follow-up comes back at 8am
  const lead = store.all().find((l) => l.status === 'drafted' && l.track === 'crewline');
  await bot.handleUpdate(cb(`a:${lead.n}`));
  const later = new Date(Date.now() + (cfg.followUpDays + 2) * 864e5);
  clock = new Date(`${later.toISOString().slice(0, 10)}T00:10:00Z`); // 08:10 Perth that day
  const before = sent.length;
  assert.deepStrictEqual(await sched.tick(), ['daily']);
  assert.ok(sent.slice(before).some((s) => /FOLLOW-UP DRAFT/.test(s.text)));
  assert.strictEqual(store.get(lead.id).status, 'followup');
});

test('store survives a restart', () => {
  const { store, dir } = setup();
  store.addLeads([{ id: 'z', name: 'Z', track: 'crewline' }]);
  const again = new Store(dir);
  assert.strictEqual(again.get('z').n, 1);
});
