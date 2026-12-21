'use strict';

// KitchenFounder: finds US micro-creators on TikTok who talk about running a food business,
// through the Apify TikTok scraper. Keeps public profile data only.

const DEFAULT_HASHTAGS = [
  'foodtruckowner', 'restaurantowner', 'smallbusinessfood', 'foodtrucklife',
  'cafeowner', 'restaurantlife', 'foodbusiness', 'houstonfoodtruck', 'atlantafoodtruck',
];

function normaliseCreator(item) {
  const a = item.authorMeta || {};
  const handle = a.name || a.uniqueId || '';
  return {
    id: `tt:${handle.toLowerCase()}`,
    track: 'kf',
    name: a.nickName || handle,
    handle,
    profileUrl: a.profileUrl || (handle ? `https://www.tiktok.com/@${handle}` : ''),
    followers: a.fans || 0,
    bio: (a.signature || '').slice(0, 200),
    region: a.region || item.locationCreated || '',
    sampleVideo: item.webVideoUrl || '',
    sampleText: (item.text || '').slice(0, 160),
    reviews: a.fans || 0, // used to rank, same as venue reviews
  };
}

function keepCreator(c, cfg) {
  if (!c.handle) return false;
  if (c.followers < cfg.kf.minFollowers || c.followers > cfg.kf.maxFollowers) return false;
  // US only when TikTok tells us the region; unknown regions are kept for the owner to judge.
  if (c.region && c.region.toUpperCase() !== 'US') return false;
  return true;
}

async function findCreators(cfg, fetchImpl = fetch) {
  if (!cfg.apifyToken) throw new Error('APIFY_TOKEN is not set');
  const url = `https://api.apify.com/v2/acts/${cfg.kf.tiktokActor}/run-sync-get-dataset-items?timeout=240`;
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apifyToken}` },
    body: JSON.stringify({
      hashtags: cfg.kf.hashtags,
      resultsPerPage: cfg.kf.resultsPerHashtag,
      shouldDownloadVideos: false,
      shouldDownloadCovers: false,
    }),
  });
  if (!res.ok) throw new Error(`Apify ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const rows = await res.json();
  const seen = new Map();
  for (const row of rows) {
    const c = normaliseCreator(row);
    if (keepCreator(c, cfg) && !seen.has(c.id)) seen.set(c.id, c);
  }
  return { leads: [...seen.values()], errors: [] };
}

module.exports = { findCreators, normaliseCreator, keepCreator, DEFAULT_HASHTAGS };
