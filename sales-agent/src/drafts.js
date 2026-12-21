'use strict';

// Writes the pitch for one venue. With ANTHROPIC_API_KEY it asks Claude for a short personal
// version; without it (or if the call fails) it uses the template, so the agent always works.
// Every email ends with who it is from and an easy way to opt out (Spam Act 2003).

function firstWord(category) {
  const c = (category || '').toLowerCase();
  if (c.includes('cafe') || c.includes('coffee')) return 'cafe';
  if (c.includes('bar') || c.includes('pub')) return 'venue';
  return 'kitchen';
}

function signature(cfg) {
  const s = cfg.sender;
  return [s.name, s.title, s.phone, s.email, s.website].filter(Boolean).join('\n');
}

const OPT_OUT = 'If this is not for you, just reply "no thanks" and I will not contact you again.';

function templatePitch(lead, cfg) {
  const place = lead.suburb ? `${lead.name} in ${lead.suburb}` : lead.name;
  const kind = firstWord(lead.category);
  return {
    subject: `Rosters and wage % for ${lead.name}`,
    body: [
      `Hi there,`,
      ``,
      `I'm ${cfg.sender.name}, an executive chef here in Perth. I built Crewline because I was tired of finding out my wage % only after the payroll report came in.`,
      ``,
      `For a ${kind} like ${place}, it does two things:`,
      `- Staff get their roster and shift changes on Telegram. No app to download, no login.`,
      `- You see this week's wages as a % of revenue live, penalty rates included, before the week closes.`,
      ``,
      `I set it up for you in one visit, using your current roster. It's ${cfg.price}.`,
      ``,
      `Could I drop by for 15 minutes one afternoon this week and show you?`,
      ``,
      signature(cfg),
      ``,
      OPT_OUT,
    ].join('\n'),
  };
}

function templateFollowUp(lead, cfg) {
  return {
    subject: `Re: Rosters and wage % for ${lead.name}`,
    body: [
      `Hi again,`,
      ``,
      `Just following up on my note about Crewline for ${lead.name}. If you send me next week's roster as a photo or PDF, I'll load it so you can see it working with your own team, free.`,
      ``,
      `Happy to work around service times.`,
      ``,
      signature(cfg),
      ``,
      OPT_OUT,
    ].join('\n'),
  };
}

function templateCreatorDm(lead, cfg) {
  return {
    subject: `DM to @${lead.handle}`,
    body: [
      `Hey ${lead.name || lead.handle}, love your content on running a food business.`,
      ``,
      `I'm a hotel executive chef and I run KitchenFounder: step-by-step opening guides and food cost tools for first-time owners. Your audience is exactly who it helps.`,
      ``,
      `Want to try a partnership? You get ${cfg.kf.discountNote} and ${cfg.kf.commission}. Free membership for you to test first, no posting requirement until you like it.`,
      ``,
      `Want me to send the details?`,
    ].join('\n'),
  };
}

function templateCreatorFollowUp(lead) {
  return {
    subject: `Follow-up DM to @${lead.handle}`,
    body: `Hey ${lead.name || lead.handle}, just bumping this in case it got buried. Happy to set you up with a free KitchenFounder membership to look around, no strings.`,
  };
}

function baseFor(lead, cfg, kind) {
  if (lead.track === 'kf') return kind === 'followup' ? templateCreatorFollowUp(lead, cfg) : templateCreatorDm(lead, cfg);
  return kind === 'followup' ? templateFollowUp(lead, cfg) : templatePitch(lead, cfg);
}

async function claudePitch(lead, cfg, kind, fetchImpl = fetch) {
  const base = baseFor(lead, cfg, kind);
  if (lead.track === 'kf') {
    const out = await claudeDm(lead, cfg, base, fetchImpl);
    return out;
  }
  const prompt = [
    `Rewrite this ${kind === 'followup' ? 'follow-up' : 'first'} email to a Perth hospitality venue so it reads as a short, warm, personal note from one chef to another.`,
    `Keep every fact, the price line, the signature and the last opt-out line exactly. Under 130 words in the body. Plain text, Australian English, no emoji, no exclamation marks, no made-up details about the venue.`,
    `Venue facts you may use: name "${lead.name}", category "${lead.category}", suburb "${lead.suburb}", ${lead.reviews} Google reviews.`,
    `Reply with JSON only: {"subject": "...", "body": "..."}`,
    ``,
    `Subject: ${base.subject}`,
    base.body,
  ].join('\n');

  const res = await fetchImpl('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': cfg.anthropicKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({ model: cfg.anthropicModel, max_tokens: 600, messages: [{ role: 'user', content: prompt }] }),
  });
  if (!res.ok) throw new Error(`Anthropic ${res.status}`);
  const json = await res.json();
  const text = (json.content || []).map((c) => c.text || '').join('');
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) throw new Error('no JSON in reply');
  const out = JSON.parse(match[0]);
  if (!out.subject || !out.body || !out.body.includes(OPT_OUT)) throw new Error('reply dropped required lines');
  return out;
}

async function claudeDm(lead, cfg, base, fetchImpl) {
  const prompt = [
    `Rewrite this TikTok DM to a US food creator so it sounds personal and casual, under 70 words.`,
    `Keep the offer facts exactly (${cfg.kf.discountNote}; ${cfg.kf.commission}; free membership to test). No emoji, no hype, no made-up details.`,
    `Creator: @${lead.handle}, ${lead.followers} followers, bio "${lead.bio}", recent video: "${lead.sampleText}".`,
    `Reply with JSON only: {"subject": "${base.subject}", "body": "..."}`,
    ``,
    base.body,
  ].join('\n');
  const res = await fetchImpl('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': cfg.anthropicKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: cfg.anthropicModel, max_tokens: 400, messages: [{ role: 'user', content: prompt }] }),
  });
  if (!res.ok) throw new Error(`Anthropic ${res.status}`);
  const json = await res.json();
  const text = (json.content || []).map((c) => c.text || '').join('');
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) throw new Error('no JSON in reply');
  const out = JSON.parse(match[0]);
  if (!out.body) throw new Error('missing body');
  return { subject: base.subject, body: out.body };
}

async function writeDraft(lead, cfg, kind = 'pitch', fetchImpl = fetch) {
  // Follow-up DMs to creators stay short and use the template as is.
  if (cfg.anthropicKey && !(lead.track === 'kf' && kind === 'followup')) {
    try {
      return { ...(await claudePitch(lead, cfg, kind, fetchImpl)), source: 'claude' };
    } catch (err) {
      console.error('drafts: falling back to template:', err.message);
    }
  }
  return { ...baseFor(lead, cfg, kind), source: 'template' };
}

module.exports = { writeDraft, templatePitch, templateFollowUp, templateCreatorDm, OPT_OUT };
