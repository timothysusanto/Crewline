"use strict";

const { sendText, sendButtons } = require("./whatsapp");
const { requestClockAction, handleLocationForClockAction, startBreak, endBreak } = require("./clockHandler");
const { handleRosterQuery } = require("./availabilityHandler");
const { handleRosterFile, handleImportReply } = require("./rosterImportHandler");
const { handleFixMessage, handleFixVoice } = require("./timesheetRequests");
const { handleRosterReply, looksLikeRosterReply } = require("./rosterReplyHandler");
const {
  looksLikeAvailabilityReply, handleSameAgain, handleNotAvailable,
  handleShorthand, handleAvailabilityMenu, handleWhosFree, handleNudge, SAME_RE, NONE_RE,
} = require("./availabilityCapture");

/**
 * Route a single incoming staff message (Telegram or WhatsApp — the webhook
 * has already turned it into { from: phone, type, text|location|image }).
 *
 * Only registered staff get through. Fixed command words are checked first,
 * then the pending-reply hooks (wallet / training), then the
 * availability words, then roster YES/SWAP, and finally the availability
 * shorthand, which is the only free-form parser and declines what it can't read.
 *
 * @param {object} message
 * @param {object} deps      stores and pendingActions
 * @param {{tenantId: string, phoneNumberId?: string, token?: string|null, channel?: "telegram", chatId?: string}|null} tenantContext
 */
const { handleWalletCommand, handleWalletReply, handleCredentialPhoto } = require("./walletHandler");
const { handleTrainCommand, handleTrainingReply, handleEnrolCommand } = require("./trainingHandler");

// The main-menu keys (and a few natural words) -> the command each one means.
const LABELS = {
  "clock in": "in", "clock out": "out", "start break": "break", "end break": "back", "back from break": "back",
  "my roster": "roster", "shifts": "roster", "my shifts": "roster",
  more: "menu", help: "menu", hi: "menu", hello: "menu", hey: "menu", start: "menu",
  "fix a timesheet": "fix", "fix timesheet": "fix", "my wallet": "wallet", training: "train", courses: "enrol", "invite staff": "invite",
  "my availability": "availability", avail: "availability", "who's free next week": "whosfree", "whos free": "whosfree",
};
/** "🟢 Clock in" -> "in"; anything else comes back trimmed and lower-cased, as before. */
function normalise(raw) {
  const t = String(raw || "").trim().toLowerCase();
  const bare = t.replace(/^[^a-z0-9]+/, "").trim();
  return LABELS[bare] || (bare !== t && bare ? bare : t);
}

/** "More": everything that isn't on the main keys, as tap buttons. */
async function sendMenu(from, staff, lead, sendOpts) {
  const boss = staff.role === "owner" || staff.role === "manager" || staff.role === "admin";
  const rows = [
    [{ text: "📝 Fix a timesheet", data: "m:fix" }, { text: "🪪 My wallet", data: "m:wallet" }],
    [{ text: "🎓 Training", data: "m:train" }, { text: "📚 Courses", data: "m:enrol" }],
  ];
  // Availability is for casuals — permanent staff are rostered on their contract.
  if (!["fulltime", "parttime"].includes(staff.employmentType)) rows.push([{ text: "🗓 Next week's availability", data: "m:availability" }]);
  if (boss) rows.push([{ text: "🗓 Who's free next week", data: "m:whosfree" }]);
  if (boss && sendOpts.channel === "telegram") rows.push([{ text: "📨 Invite staff", data: "m:invite" }]);
  const tips = [
    "📷 Send a photo of a certificate to file it in your wallet.",
    "🎤 Forgot to clock in or out? Hold the mic and tell me.",
  ];
  if (boss) tips.push("📄 Managers: send me the roster file (PDF, Excel or CSV) and I'll update the roster.");
  await sendButtons(from, `${lead}\n\n${tips.join("\n")}`, rows, sendOpts);
}

async function handleIncoming(message, deps, tenantContext = null) {
  const { staffStore, pendingActions } = deps;
  const from = message.from;
  const type = message.type;

  // sendOpts is passed to every sendText/sendLocationRequest call below so
  // replies go out from the correct venue's WhatsApp number once a venue
  // has one of its own — see whatsapp.js.
  // A Telegram message carries channel + chatId so every reply goes back to
  // the same chat, and photo downloads use Telegram's file API.
  const sendOpts = tenantContext?.channel === "telegram"
    ? { channel: "telegram", chatId: tenantContext.chatId }
    : tenantContext
      ? { phoneNumberId: tenantContext.phoneNumberId, token: tenantContext.token || undefined }
      : {};

  const staff = await staffStore.findByPhone(from);
  const tenantId = tenantContext?.tenantId || (staff && staff.tenantId) || null;

  console.log(`[incoming] from=${from} type=${type} tenant=${tenantId} as=${staff ? `${staff.name}/${staff.role}` : "UNKNOWN"}`);

  if (!staff) {
    await sendText(
      from,
      "Hi! This number isn't registered yet. Ask your manager to add you, then message again.",
      sendOpts
    );
    return;
  }

  if (type === "text") {
    const body = normalise(message.text?.body);

    if (body === "menu") {
      await sendMenu(from, staff, `Hi ${staff.name} 👋 The buttons below clock you in and out and show your roster. Here's the rest:`, sendOpts);
      return;
    }

    if (body === "in") {
      await requestClockAction(from, "clock_in", deps, sendOpts);
      return;
    }
    if (body === "out") {
      await requestClockAction(from, "clock_out", deps, sendOpts);
      return;
    }
    if (body === "break") {
      await startBreak(from, staff, deps, sendOpts);
      return;
    }
    if (body === "back") {
      await endBreak(from, staff, deps, sendOpts);
      return;
    }
    const isBoss = ["owner", "manager", "admin"].includes(staff.role);
    if (body === "whosfree" && isBoss) {
      await handleWhosFree(from, staff, deps, sendOpts);
      return;
    }
    if (body === "nudge" && isBoss) {
      await handleNudge(from, staff, deps, sendOpts);
      return;
    }
    if (body === "availability") {
      await handleAvailabilityMenu(from, staff, deps, sendOpts);
      return;
    }
    if (body === "roster") {
      await handleRosterQuery(from, staff, deps, sendOpts);
      return;
    }
    // "invite" (managers/owners, Telegram): a forwardable message with a tappable
    // button, to drop in the staff group so everyone can link in one tap.
    if (body === "invite" && sendOpts.channel === "telegram" && (staff.role === "owner" || staff.role === "manager")) {
      const JL = require("./joinLinks");
      const tgc = require("./telegramClient");
      // Their own note for staff (e.g. "It does not replace <their time clock>"), if the venue has one.
      let note = "";
      try { const t = deps.tenantStore && (await deps.tenantStore.findById(staff.tenantId)); note = t && typeof t.inviteNote === "string" ? t.inviteNote : staff.tenantId === "demo-venue" ? "It does not replace Ready People." : ""; } catch (_) { /* no note */ }
      const everyone = await deps.staffStore.listByTenant(staff.tenantId);
      const waiting = everyone.filter((p) => !p.telegramChatId && p.active !== false && /^\d{8,15}$/.test(String(p.phone || "")));
      await tgc.sendLinkButton(
        sendOpts.chatId,
        `Crewline shows you your roster and lets you confirm shifts in one tap.${note ? " " + note : ""}\n\n` +
          "1. Tap the button below\n2. Tap START\n3. Tap \"Share my phone number\"\n\n" +
          "(Forward this message to your staff group.)",
        "Open Crewline bot",
        JL.groupLink()
      );
      // Faster still: each person's own link. They tap it, tap START, done — no number to share.
      if (JL.isConfigured() && waiting.length) {
        const lines = waiting.map((p) => `${p.name}\n${JL.joinLink(p.phone)}`);
        for (let i = 0; i < lines.length; i += 15) {
          await tgc.sendText(sendOpts.chatId, `${i === 0 ? `⚡ One-tap links for the ${waiting.length} not connected yet. Send each person their own link — they tap it, tap START, and they're in:\n\n` : ""}${lines.slice(i, i + 15).join("\n\n")}`, { menu: false });
        }
      } else if (!waiting.length) {
        await tgc.sendText(sendOpts.chatId, "Everyone on your crew list is already connected 👍", { menu: false });
      }
      return;
    }
    // Credential wallet — "wallet" lists; and while a photo draft is pending
    // (10-min window), yes/no/corrections belong to it. handleWalletReply
    // returns false when nothing is pending, so it can never shadow the
    // availability words or a shift-offer yes/no.
    if (await handleImportReply(from, body, tenantId, deps, sendOpts)) return;
    if (await handleFixMessage(from, staff, message.text?.body || "", tenantId, deps, sendOpts)) return;
    if (body === "wallet") {
      await handleWalletCommand(from, staff, tenantId, deps, sendOpts);
      return;
    }
    if (body === "train" || body.startsWith("train ")) {
      await handleTrainCommand(from, staff, body, tenantId, deps, sendOpts);
      return;
    }
    if (body === "enrol" || body === "enroll" || body.startsWith("enrol ") || body.startsWith("enroll ")) {
      await handleEnrolCommand(from, staff, body.replace(/^enroll/, "enrol"), tenantId, deps, sendOpts);
      return;
    }
    if (await handleWalletReply(from, staff, body, tenantId, deps, sendOpts)) return;
    if (await handleTrainingReply(from, staff, body, tenantId, deps, sendOpts)) return;
    // The weekly availability words — rungs 1, 2 and 5 of the capture ladder.
    if (looksLikeAvailabilityReply(body)) {
      if (NONE_RE.test(body)) await handleNotAvailable(from, staff, deps, sendOpts);
      else if (SAME_RE.test(body)) await handleSameAgain(from, staff, deps, sendOpts);
      return;
    }
    // Answering a published roster. After the fixed words so it can never
    // shadow a command, and only when the message opens with yes/swap.
    if (looksLikeRosterReply(body)) {
      await handleRosterReply(from, staff, body, deps, sendOpts);
      return;
    }
    // Rung 4 — the shorthand. Last, because it is the only handler that reads a
    // free-form message, and it declines anything it can't parse into days and
    // blocks rather than guessing.
    if (await handleShorthand(from, staff, body, deps, sendOpts)) return;

    await sendMenu(from, staff, `Sorry ${staff.name}, I didn't catch that. Tap a button:`, sendOpts);
    return;
  }

  if (type === "location") {
    const pending = pendingActions.get(from);
    if (!pending) {
      await sendText(from, "Thanks for the location — but I wasn't expecting one right now. Tap Clock in or Clock out first.", sendOpts);
      return;
    }
    await handleLocationForClockAction(from, staff, message.location, pending, deps, sendOpts);
    return;
  }

  if (type === "image") {
    // A photo is a credential for the wallet.
    await handleCredentialPhoto(from, staff, message.image, tenantId, deps, sendOpts);
    return;
  }

  if (type === "voice") {
    // A voice note is a timesheet-fix request for whoever finds typing hard.
    await handleFixVoice(from, staff, message.voice, tenantId, deps, sendOpts);
    return;
  }

  if (type === "document") {
    await handleRosterFile(from, staff, message.document, message.caption, tenantId, deps, sendOpts);
    return;
  }

  await sendText(from, `Received a ${type} message — this type isn't handled yet.`, sendOpts);
}

module.exports = { handleIncoming, normalise };
