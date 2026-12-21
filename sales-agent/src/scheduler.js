'use strict';

// Checks every 5 minutes what is due, in Perth time:
//   weekly (Monday, 1 hour before the send hour): search for new venues and creators
//   daily at the post hour: one KitchenFounder post idea
//   daily at the send hour: venue drafts, creator drafts, and due follow-ups
// Each job runs once per day; the day it ran is kept in the store, so restarts don't repeat it.

function localParts(date, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-AU', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23', weekday: 'short',
  }).formatToParts(date).map((p) => [p.type, p.value]));
  const weekdays = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return { day: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour), weekday: weekdays[parts.weekday] };
}

function createScheduler({ store, bot, cfg, now = () => new Date() }) {
  function once(key, day) {
    if (store.meta(key) === day) return false;
    store.meta(key, day);
    return true;
  }

  async function tick() {
    if (!store.ownerChatId) return [];
    const t = localParts(now(), cfg.timeZone);
    const ran = [];

    if (t.weekday === cfg.leadSearchWeekday && t.hour === cfg.sendHour - 1 && once('lastSearch', t.day)) {
      ran.push('search');
      await bot.runFind('venues');
      if (cfg.kf.enabled) await bot.runFind('creators');
    }

    if (cfg.kf.enabled && t.hour === cfg.kf.postHour && once('lastPostDay', t.day)) {
      ran.push('post');
      await bot.sendPost();
    }

    if (t.hour === cfg.sendHour && once('lastDaily', t.day)) {
      ran.push('daily');
      for (const lead of store.dueFollowUps(now())) {
        store.update(lead.id, { followUpAt: null }, 'follow-up due');
        await bot.showDraft(lead, 'followup');
      }
      for (let i = 0; i < cfg.dailyDrafts; i++) if (!(await bot.nextDraft('crewline'))) break;
      if (cfg.kf.enabled) for (let i = 0; i < cfg.kf.dailyCreators; i++) if (!(await bot.nextDraft('kf'))) break;
    }
    return ran;
  }

  let timer = null;
  return {
    tick,
    start() {
      timer = setInterval(() => tick().catch((e) => console.error('scheduler:', e)), 5 * 60 * 1000);
      tick().catch((e) => console.error('scheduler:', e));
    },
    stop() { if (timer) clearInterval(timer); },
  };
}

module.exports = { createScheduler, localParts };
