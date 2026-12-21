'use strict';

// KitchenFounder: one post idea a day for TikTok and Instagram, aimed at people opening their
// first food truck, cafe or small restaurant in the US. Each idea carries a hook, a short
// script, a caption and the call to action to the free Opening Roadmap.

const IDEAS = [
  { topic: 'What a $14 smash burger really costs a food truck', hook: 'Your $14 burger makes you about $4. Here is where the other $10 goes.' },
  { topic: 'The 3 numbers to know before you sign a restaurant lease', hook: 'Do not sign that lease until you know these three numbers.' },
  { topic: 'Food cost % explained with one plate of tacos', hook: 'If your food cost is over 32%, this is why you are tired and broke.' },
  { topic: 'How many covers a 40-seat cafe needs to break even', hook: 'A 40-seat cafe needs this many customers a day just to stay open.' },
  { topic: 'Why most first restaurants fail in year one (it is not the food)', hook: 'Great food does not save a restaurant. This does.' },
  { topic: 'Pricing a menu item in 60 seconds', hook: 'Stop guessing your menu prices. Watch me price one in 60 seconds.' },
  { topic: 'Labor cost: the hidden killer for new food trucks', hook: 'You can sell out every day and still lose money. Here is how.' },
  { topic: 'Opening checklist: permits most new owners forget', hook: 'The permit that shuts down new food trucks in week one.' },
  { topic: 'Portion control: the 10g that costs you $9,000 a year', hook: 'An extra 10 grams of cheese is costing you thousands a year.' },
  { topic: 'Cafe coffee margin: what one latte really earns', hook: 'Your $5.50 latte. Here is what you actually keep.' },
  { topic: 'Menu engineering: which dish to put first', hook: 'The first dish on your menu should not be your best seller.' },
  { topic: 'Waste tracking: one week of bins, one big lesson', hook: 'I weighed a week of kitchen waste. The number shocked the owner.' },
  { topic: 'Prep list that saves 2 hours a day', hook: 'Chefs waste two hours a day without this one list.' },
  { topic: 'Rent should be under this % of sales', hook: 'If your rent is above this % of sales, walk away from the deal.' },
];

function ideaFor(dayIndex) {
  return IDEAS[((dayIndex % IDEAS.length) + IDEAS.length) % IDEAS.length];
}

function templatePost(idea, cfg) {
  const cta = `Free Opening Roadmap + food cost calculator: ${cfg.kf.roadmapUrl || 'link in bio'}`;
  return {
    title: idea.topic,
    body: [
      `HOOK (first 2 seconds): ${idea.hook}`,
      ``,
      `SCRIPT (30-45 sec, real food on camera):`,
      `1. Show the dish or the kitchen. Say the hook.`,
      `2. Break the numbers down on screen, one line at a time.`,
      `3. Give the one fix a new owner can do this week.`,
      `4. "I put the full numbers in a free roadmap, link in bio."`,
      ``,
      `CAPTION: ${idea.topic}. Hotel executive chef breaking down the real numbers for first-time owners. ${cta}`,
      ``,
      `HASHTAGS: #foodtruck #restaurantowner #smallbusiness #foodcost #kitchenfounder`,
    ].join('\n'),
    source: 'template',
  };
}

async function claudePost(idea, cfg, fetchImpl = fetch) {
  const prompt = [
    `Write one short-form video plan for KitchenFounder: a chef teaching first-time US food business owners (food trucks, cafes, small restaurants) the real numbers.`,
    `Topic: ${idea.topic}. Hook to start from: ${idea.hook}`,
    `Give: HOOK (one line), SCRIPT (4 numbered beats, 30-45 seconds, real food on camera, example numbers in USD clearly labelled as examples), CAPTION (under 40 words, ends with: Free Opening Roadmap: ${cfg.kf.roadmapUrl || 'link in bio'}), HASHTAGS (5).`,
    `Plain text, no emoji. Reply with JSON only: {"title": "...", "body": "..."}`,
  ].join('\n');
  const res = await fetchImpl('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': cfg.anthropicKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: cfg.anthropicModel, max_tokens: 700, messages: [{ role: 'user', content: prompt }] }),
  });
  if (!res.ok) throw new Error(`Anthropic ${res.status}`);
  const json = await res.json();
  const text = (json.content || []).map((c) => c.text || '').join('');
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) throw new Error('no JSON in reply');
  const out = JSON.parse(match[0]);
  if (!out.title || !out.body) throw new Error('missing fields');
  return { ...out, source: 'claude' };
}

async function writePost(dayIndex, cfg, fetchImpl = fetch) {
  const idea = ideaFor(dayIndex);
  if (cfg.anthropicKey) {
    try { return await claudePost(idea, cfg, fetchImpl); } catch (err) { console.error('content: template fallback:', err.message); }
  }
  return templatePost(idea, cfg);
}

module.exports = { writePost, ideaFor, IDEAS };
