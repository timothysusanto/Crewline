'use strict';

// The owner's Telegram control panel. Only the linked owner can use it.
// Nothing here contacts a venue or a creator: "Approve" hands the owner the final text and
// the links, and the owner sends it from their own email, phone, LinkedIn or TikTok.

const { writeDraft } = require('./drafts');
const { writePost } = require('./content');
const { findLeads } = require('./leads');
const { findCreators } = require('./creators');

const DAY = 24 * 60 * 60 * 1000;

const MENU = [
  [{ text: '🍽 Next venue', callback_data: 'm:venue' }, { text: '🎥 Next creator', callback_data: 'm:creator' }],
  [{ text: '💡 Today\'s post', callback_data: 'm:post' }, { text: '📊 Stats', callback_data: 'm:stats' }],
  [{ text: '🔎 Find venues', callback_data: 'm:findv' }, { text: '🔎 Find creators', callback_data: 'm:findc' }],
];

const COMMANDS = [
  { command: 'menu', description: 'Show the buttons' },
  { command: 'venue', description: 'Next Crewline venue draft' },
  { command: 'creator', description: 'Next KitchenFounder creator draft' },
  { command: 'post', description: "Today's KitchenFounder post idea" },
  { command: 'stats', description: 'Pipeline numbers' },
];

function draftButtons(n) {
  return [
    [{ text: '✅ Approve', callback_data: `a:${n}` }, { text: '✏️ Edit', callback_data: `e:${n}` }],
    [{ text: '⏭ Skip', callback_data: `s:${n}` }, { text: '🚫 Not a fit', callback_data: `x:${n}` }],
  ];
}

function outcomeButtons(lead) {
  const rows = [];
  const links = [];
  if (lead.website) links.push({ text: '🌐 Website', url: lead.website });
  if (lead.mapsUrl) links.push({ text: '📍 Maps', url: lead.mapsUrl });
  if (lead.profileUrl) links.push({ text: '🎥 Profile', url: lead.profileUrl });
  if (links.length) rows.push(links);
  rows.push([{ text: '💬 Replied, interested', callback_data: `i:${lead.n}` }]);
  if (lead.track === 'kf') {
    rows.push([{ text: '🎬 Posting', callback_data: `t:${lead.n}` }, { text: '🚫 No', callback_data: `x:${lead.n}` }]);
  } else {
    rows.push([{ text: '🧪 Trial', callback_data: `t:${lead.n}` }, { text: '💰 Paying', callback_data: `p:${lead.n}` }, { text: '🚫 No', callback_data: `x:${lead.n}` }]);
  }
  return rows;
}

function describe(lead) {
  if (lead.track === 'kf') {
    return [
      `🎥 KitchenFounder creator #${lead.n}`,
      `@${lead.handle} (${lead.name})`,
      `${lead.followers.toLocaleString('en-AU')} followers${lead.region ? ` · ${lead.region}` : ''}`,
      lead.bio ? `Bio: ${lead.bio}` : '',
      lead.profileUrl,
    ].filter(Boolean).join('\n');
  }
  return [
    `🍽 Crewline venue #${lead.n}`,
    `${lead.name}${lead.category ? ` · ${lead.category}` : ''}`,
    [lead.suburb, lead.rating ? `${lead.rating}★ (${lead.reviews} reviews)` : ''].filter(Boolean).join(' · '),
    lead.address,
    lead.phone ? `Phone: ${lead.phone}` : '',
    lead.email ? `Email: ${lead.email}` : '',
    lead.website ? `Web: ${lead.website}` : '',
  ].filter(Boolean).join('\n');
}

function draftText(lead, draft, kind) {
  const label = kind === 'followup' ? 'FOLLOW-UP DRAFT' : 'DRAFT';
  return `${describe(lead)}\n\n— ${label} —\nSubject: ${draft.subject}\n\n${draft.body}`;
}

function createBot({ store, tg, cfg, deps = {} }) {
  const find = { leads: deps.findLeads || findLeads, creators: deps.findCreators || findCreators };
  const owner = () => store.ownerChatId;

  async function showDraft(lead, kind = 'pitch') {
    const draft = await writeDraft(lead, cfg, kind);
    store.update(lead.id, {
      status: kind === 'followup' ? 'followup' : 'drafted', draft, draftKind: kind,
    }, `${kind} drafted (${draft.source})`);
    await tg.send(owner(), draftText(lead, draft, kind), draftButtons(lead.n));
  }

  async function nextDraft(track) {
    const lead = store.nextNew(track);
    if (!lead) {
      const what = track === 'kf' ? 'creators' : 'venues';
      await tg.send(owner(), `No new ${what} waiting. Tap 🔎 Find ${what} to search for more.`, MENU);
      return false;
    }
    await showDraft(lead);
    return true;
  }

  async function sendPost() {
    const day = Math.floor(Date.now() / DAY);
    const post = await writePost(day, cfg);
    store.meta('lastPost', { day, title: post.title });
    await tg.send(owner(), `💡 KitchenFounder post for today\n${post.title}\n\n${post.body}`, [
      [{ text: '✅ Posted', callback_data: 'pd' }, { text: '🔁 Another idea', callback_data: 'pn' }],
    ]);
  }

  function statsText() {
    const v = store.counts('crewline');
    const k = store.counts('kf');
    return [
      '📊 Pipeline',
      '',
      'Crewline venues',
      `New ${v.new} · Drafted ${v.drafted} · Pitched ${v.pitched + v.followup}`,
      `Interested ${v.interested} · Trial ${v.trial} · Paying ${v.paying} · No ${v.no}`,
      '',
      'KitchenFounder creators',
      `New ${k.new} · Drafted ${k.drafted} · Messaged ${k.pitched + k.followup}`,
      `Interested ${k.interested} · Posting ${k.trial} · No ${k.no}`,
      '',
      'Goal by 21 Mar 2027: 10 paying venues, 100 paying members.',
    ].join('\n');
  }

  async function runFind(kind) {
    const isKf = kind === 'creators';
    await tg.send(owner(), `🔎 Searching for ${kind}. This takes a few minutes.`);
    try {
      const { leads, errors } = await (isKf ? find.creators(cfg) : find.leads(cfg));
      const added = store.addLeads(leads);
      const note = errors.length ? `\n${errors.length} searches failed: ${errors.slice(0, 2).join('; ')}` : '';
      await tg.send(owner(), `Found ${leads.length} ${kind}, ${added} new.${note}`, MENU);
      return added;
    } catch (err) {
      await tg.send(owner(), `Search failed: ${err.message}`);
      return 0;
    }
  }

  async function onCallback(cb) {
    const chatId = cb.message && cb.message.chat.id;
    if (String(chatId) !== String(owner())) return tg.answer(cb.id, 'Not linked');
    const [action, arg] = String(cb.data || '').split(':');
    const msgId = cb.message.message_id;

    if (action === 'm') {
      await tg.answer(cb.id);
      if (arg === 'venue') return nextDraft('crewline');
      if (arg === 'creator') return nextDraft('kf');
      if (arg === 'post') return sendPost();
      if (arg === 'stats') return tg.send(owner(), statsText(), MENU);
      if (arg === 'findv') return runFind('venues');
      if (arg === 'findc') return runFind('creators');
      return null;
    }
    if (action === 'pd') { await tg.answer(cb.id, 'Nice'); return tg.editButtons(chatId, msgId, []); }
    if (action === 'pn') {
      await tg.answer(cb.id);
      const last = store.meta('lastPost') || { day: Math.floor(Date.now() / DAY) };
      const post = await writePost(last.day + 1 + Math.floor(Math.random() * 7), cfg);
      store.meta('lastPost', { day: last.day + 1, title: post.title });
      return tg.send(owner(), `💡 Another idea\n${post.title}\n\n${post.body}`, [
        [{ text: '✅ Posted', callback_data: 'pd' }, { text: '🔁 Another idea', callback_data: 'pn' }],
      ]);
    }

    const lead = store.byN(arg);
    if (!lead) return tg.answer(cb.id, 'Lead not found');

    if (action === 'a') {
      const followUpAt = lead.draftKind === 'followup' ? null : new Date(Date.now() + cfg.followUpDays * DAY).toISOString();
      store.update(lead.id, { status: 'pitched', pitchedAt: new Date().toISOString(), followUpAt }, `${lead.draftKind || 'pitch'} approved`);
      await tg.answer(cb.id, 'Approved');
      await tg.editButtons(chatId, msgId, []);
      const how = lead.track === 'kf'
        ? 'Copy the message below and send it as a TikTok DM from your account.'
        : (lead.email ? `Send from your email to ${lead.email}.` : 'No email listed: call, visit, or use the contact form on their website.');
      const fresh = store.get(lead.id);
      await tg.send(owner(), `✅ Ready to send: ${lead.track === 'kf' ? '@' + lead.handle : lead.name}\n${how}\n\nSubject: ${fresh.draft.subject}\n\n${fresh.draft.body}`, outcomeButtons(fresh));
      return null;
    }
    if (action === 'e') {
      store.setAwaitingEdit(lead.id);
      await tg.answer(cb.id);
      return tg.send(owner(), `✏️ Send me the new text for ${lead.name || lead.handle}. The first line becomes the subject if it starts with "Subject:".`);
    }
    if (action === 's') {
      store.update(lead.id, { status: 'skipped' }, 'skipped');
      await tg.answer(cb.id, 'Skipped');
      await tg.editButtons(chatId, msgId, []);
      return nextDraft(lead.track || 'crewline');
    }
    if (action === 'x') {
      store.update(lead.id, { status: 'no', followUpAt: null }, 'marked no');
      await tg.answer(cb.id, 'Marked no');
      return tg.editButtons(chatId, msgId, []);
    }
    const outcomes = { i: 'interested', t: 'trial', p: 'paying' };
    if (outcomes[action]) {
      store.update(lead.id, { status: outcomes[action], followUpAt: null }, `marked ${outcomes[action]}`);
      await tg.answer(cb.id, `Marked ${outcomes[action]}`);
      const done = outcomes[action] === 'paying' ? '🎉 Paying venue! ' : '';
      return tg.send(owner(), `${done}${lead.name || lead.handle} is now: ${outcomes[action]}.`);
    }
    return tg.answer(cb.id);
  }

  async function onMessage(msg) {
    const chatId = msg.chat.id;
    const text = (msg.text || '').trim();

    if (text.startsWith('/start')) {
      const code = text.split(/\s+/)[1] || '';
      if (!owner()) {
        if (!cfg.ownerSetupCode || code !== cfg.ownerSetupCode) {
          return tg.send(chatId, 'This bot is private. Send /start followed by your setup code.');
        }
        store.setOwner(chatId);
        await tg.send(chatId, `Linked. I'm your Crewline and KitchenFounder sales agent.\n\nEvery morning I send venue pitches, creator DMs and a post idea. Nothing goes out until you approve it and send it yourself.`, MENU);
        return null;
      }
      if (String(chatId) !== String(owner())) return tg.send(chatId, 'This bot is private.');
      return tg.send(chatId, 'Welcome back.', MENU);
    }

    if (String(chatId) !== String(owner())) return tg.send(chatId, 'This bot is private.');

    if (store.awaitingEdit) {
      const lead = store.get(store.awaitingEdit);
      store.setAwaitingEdit(null);
      if (lead && text && !text.startsWith('/')) {
        let subject = lead.draft ? lead.draft.subject : '';
        let body = text;
        const m = text.match(/^subject:\s*(.+)\n+([\s\S]+)$/i);
        if (m) { subject = m[1].trim(); body = m[2].trim(); }
        const draft = { subject, body, source: 'owner' };
        store.update(lead.id, { draft }, 'edited by owner');
        return tg.send(owner(), draftText(lead, draft, lead.draftKind), draftButtons(lead.n));
      }
    }

    const cmd = text.split(/[\s@]/)[0];
    if (cmd === '/venue') return nextDraft('crewline');
    if (cmd === '/creator') return nextDraft('kf');
    if (cmd === '/post') return sendPost();
    if (cmd === '/stats') return tg.send(owner(), statsText(), MENU);
    return tg.send(owner(), 'Tap a button:', MENU);
  }

  async function handleUpdate(update) {
    try {
      if (update.callback_query) return await onCallback(update.callback_query);
      if (update.message) return await onMessage(update.message);
    } catch (err) {
      console.error('bot: update failed', err);
      if (owner()) await tg.send(owner(), `Something went wrong: ${err.message}`).catch(() => {});
    }
    return null;
  }

  return { handleUpdate, nextDraft, showDraft, sendPost, runFind, statsText, MENU, COMMANDS };
}

module.exports = { createBot, draftText, describe };
