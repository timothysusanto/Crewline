'use strict';

const fs = require('fs');
const path = require('path');

// One JSON file on the Railway volume. Fine for a few thousand leads, no database to run.
// Lead statuses:
//   new        found, no draft shown yet
//   drafted    draft sent to the owner, waiting for a tap
//   pitched    owner approved and contacted the venue
//   followup   follow-up draft sent to the owner
//   interested venue replied with interest
//   trial      free trial running
//   paying     paying customer
//   no         not a fit, or said no
//   skipped    owner skipped it for now

const STATUSES = ['new', 'drafted', 'pitched', 'followup', 'interested', 'trial', 'paying', 'no', 'skipped'];

class Store {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'sales-agent.json');
    fs.mkdirSync(dataDir, { recursive: true });
    this.data = this._read();
  }

  _read() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return { ownerChatId: null, leads: {}, awaitingEdit: null, log: [], meta: {}, ...raw };
    } catch (err) {
      if (err.code !== 'ENOENT') console.error('store: could not read, starting fresh', err.message);
      return { ownerChatId: null, leads: {}, awaitingEdit: null, log: [], meta: {} };
    }
  }

  save() {
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.file);
  }

  get ownerChatId() { return this.data.ownerChatId; }
  setOwner(chatId) { this.data.ownerChatId = chatId; this.save(); }

  meta(key, value) {
    if (value === undefined) return this.data.meta[key];
    this.data.meta[key] = value;
    this.save();
    return value;
  }

  // Adds leads not seen before. Returns how many were new.
  addLeads(leads) {
    let added = 0;
    for (const lead of leads) {
      if (!lead.id || this.data.leads[lead.id]) continue;
      const n = (this.data.meta.nextN || 1);
      this.data.meta.nextN = n + 1;
      this.data.leads[lead.id] = { ...lead, n, status: 'new', createdAt: new Date().toISOString(), history: [] };
      added++;
    }
    if (added) this.save();
    return added;
  }

  get(id) { return this.data.leads[id] || null; }
  // Short number used in Telegram buttons (callback data is limited to 64 bytes).
  byN(n) { return this.all().find((l) => l.n === Number(n)) || null; }
  all() { return Object.values(this.data.leads); }

  update(id, changes, note) {
    const lead = this.data.leads[id];
    if (!lead) return null;
    if (changes.status && !STATUSES.includes(changes.status)) throw new Error(`bad status ${changes.status}`);
    Object.assign(lead, changes, { updatedAt: new Date().toISOString() });
    if (note) lead.history.push({ at: lead.updatedAt, note });
    this.save();
    return lead;
  }

  // Best leads first: more reviews means a busier venue with more staff.
  nextNew(track = 'crewline') {
    return this.all()
      .filter((l) => l.status === 'new' && (l.track || 'crewline') === track)
      .sort((a, b) => (b.reviews || 0) - (a.reviews || 0))[0] || null;
  }

  dueFollowUps(now = new Date()) {
    return this.all().filter((l) => l.status === 'pitched' && l.followUpAt && new Date(l.followUpAt) <= now);
  }

  setAwaitingEdit(id) { this.data.awaitingEdit = id; this.save(); }
  get awaitingEdit() { return this.data.awaitingEdit; }

  counts(track = 'crewline') {
    const c = Object.fromEntries(STATUSES.map((s) => [s, 0]));
    for (const l of this.all()) if ((l.track || 'crewline') === track) c[l.status] = (c[l.status] || 0) + 1;
    return c;
  }
}

module.exports = { Store, STATUSES };
