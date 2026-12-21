'use strict';

// All settings come from environment variables so nothing secret lives in the repo.
// Secrets (set in the Railway dashboard, never in code or chat):
//   TELEGRAM_BOT_TOKEN   token from @BotFather for the sales bot
//   APIFY_TOKEN          Apify API token, used to search Google Maps for venues
//   ANTHROPIC_API_KEY    optional: personalised drafts. Without it, drafts use templates.

const DEFAULT_QUERIES = [
  'restaurant Perth CBD',
  'restaurant Northbridge',
  'cafe Leederville',
  'restaurant Mount Lawley',
  'cafe Subiaco',
  'restaurant Fremantle',
  'bar Perth CBD',
  'restaurant Victoria Park',
  'cafe Mount Hawthorn',
  'restaurant Scarborough Perth',
];

// Big chains buy through head office; skip them until there are references.
const DEFAULT_SKIP = [
  "mcdonald", 'kfc', 'hungry jack', 'subway', 'domino', 'nando', 'grill\'d', 'guzman',
  'starbucks', 'gloria jean', 'zarraffa', 'muzz buzz', 'red rooster', 'oporto', 'chicken treat',
  'sushi train', 'ribs & burgers', 'betty\'s burgers', 'crown perth', 'novotel', 'ibis', 'mercure',
  'pullman', 'sofitel', 'hilton', 'hyatt', 'marriott', 'ritz', 'alh', 'australian venue co',
];

function list(value, fallback) {
  if (!value || !value.trim()) return fallback;
  return value.split(/[\n;|]/).map((s) => s.trim()).filter(Boolean);
}

function int(value, fallback) {
  const n = parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}

function load(env = process.env) {
  return {
    port: int(env.PORT, 3000),
    dataDir: env.DATA_DIR || './data',
    timeZone: env.TIME_ZONE || 'Australia/Perth',
    publicUrl: env.PUBLIC_URL || (env.RAILWAY_PUBLIC_DOMAIN ? `https://${env.RAILWAY_PUBLIC_DOMAIN}` : ''),

    telegramToken: env.TELEGRAM_BOT_TOKEN || '',
    ownerSetupCode: env.OWNER_SETUP_CODE || '',
    apifyToken: env.APIFY_TOKEN || '',
    apifyActor: env.APIFY_ACTOR || 'compass~crawler-google-places',
    anthropicKey: env.ANTHROPIC_API_KEY || '',
    anthropicModel: env.ANTHROPIC_MODEL || 'claude-sonnet-5-5',

    queries: list(env.LEAD_QUERIES, DEFAULT_QUERIES),
    skipNames: list(env.SKIP_NAMES, DEFAULT_SKIP).map((s) => s.toLowerCase()),
    resultsPerQuery: int(env.RESULTS_PER_QUERY, 15),
    minReviews: int(env.MIN_REVIEWS, 80),

    dailyDrafts: int(env.DAILY_DRAFTS, 3),
    sendHour: int(env.SEND_HOUR, 8),
    followUpDays: int(env.FOLLOW_UP_DAYS, 5),
    leadSearchWeekday: int(env.LEAD_SEARCH_WEEKDAY, 1), // 1 = Monday

    sender: {
      name: env.SENDER_NAME || 'Timothy Susanto',
      title: env.SENDER_TITLE || 'Executive Chef and founder of Crewline',
      phone: env.SENDER_PHONE || '',
      email: env.SENDER_EMAIL || '',
      website: env.SENDER_WEBSITE || '',
    },
    price: env.PRICE_LINE || '$99 a month per venue after a free 30-day trial, cancel anytime',

    kf: {
      enabled: env.KF_ENABLED !== 'false',
      tiktokActor: env.KF_TIKTOK_ACTOR || 'clockworks~tiktok-scraper',
      hashtags: list(env.KF_HASHTAGS, require('./creators').DEFAULT_HASHTAGS),
      resultsPerHashtag: int(env.KF_RESULTS_PER_HASHTAG, 20),
      minFollowers: int(env.KF_MIN_FOLLOWERS, 2000),
      maxFollowers: int(env.KF_MAX_FOLLOWERS, 200000),
      dailyCreators: int(env.KF_DAILY_CREATORS, 3),
      commission: env.KF_COMMISSION || '40% of every member payment for their first 12 months',
      discountNote: env.KF_DISCOUNT_NOTE || 'your own discount code for your followers',
      roadmapUrl: env.KF_ROADMAP_URL || 'https://kitchenfounder.com',
      postHour: int(env.KF_POST_HOUR, 7),
    },
  };
}

module.exports = { load, DEFAULT_QUERIES, DEFAULT_SKIP };
