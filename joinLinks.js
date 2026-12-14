"use strict";

const crypto = require("crypto");

/**
 * Personal one-tap join links.
 *
 * https://t.me/<bot>?start=j<phone>-<signature> — the manager sends each person their own link;
 * they tap it, tap START, and they're connected. No "share my number" step.
 *
 * The link is as good as the person's number, so it is signed (nobody can make one by guessing)
 * and it only works while that person is NOT connected yet (an old link can't take over an account).
 */

const secret = () => { const v = process.env.LINK_SIGNING_SECRET; return v && v.length >= 16 ? v : null; };
const isConfigured = () => Boolean(secret());
const botName = () => process.env.TELEGRAM_BOT_USERNAME || "CrewLine_SuperApps_bot";

function sign(phone) {
  return crypto.createHmac("sha256", secret()).update("join|" + phone).digest("base64url").slice(0, 20);
}

/** "j61412345678-AbC…" or null when links can't be signed. */
function joinCode(phone) {
  const p = String(phone || "").replace(/\D/g, "");
  return p && isConfigured() ? `j${p}-${sign(p)}` : null;
}

function joinLink(phone) {
  const code = joinCode(phone);
  return code ? `https://t.me/${botName()}?start=${code}` : null;
}

/** The generic link (tap, START, share number) for a staff group. */
const groupLink = () => `https://t.me/${botName()}?start=join`;

/** Phone from a /start payload, or null if it isn't a valid personal code. */
function readJoinCode(payload) {
  const m = /^j(\d{6,15})-([A-Za-z0-9_-]{20})$/.exec(String(payload || "").trim());
  if (!m || !isConfigured()) return null;
  const want = Buffer.from(sign(m[1])), got = Buffer.from(m[2]);
  return want.length === got.length && crypto.timingSafeEqual(want, got) ? m[1] : null;
}

module.exports = { joinCode, joinLink, groupLink, readJoinCode, isConfigured, botName };
