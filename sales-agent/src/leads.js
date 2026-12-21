'use strict';

// Finds venues through the Apify Google Maps scraper and turns its rows into leads.
// Only public business listing data is kept: name, address, phone, website, rating.

function normalise(place) {
  const id = place.placeId || place.cid || place.url || place.title;
  return {
    id: String(id),
    track: 'crewline',
    name: (place.title || '').trim(),
    category: place.categoryName || (place.categories || [])[0] || '',
    suburb: place.neighborhood || place.city || '',
    address: place.address || '',
    phone: place.phone || place.phoneUnformatted || '',
    website: place.website || '',
    email: (place.emails || [])[0] || '',
    instagram: (place.instagrams || [])[0] || '',
    rating: place.totalScore || null,
    reviews: place.reviewsCount || 0,
    mapsUrl: place.url || '',
    closed: Boolean(place.permanentlyClosed || place.temporarilyClosed),
  };
}

function keep(lead, cfg) {
  if (!lead.name || lead.closed) return false;
  if ((lead.reviews || 0) < cfg.minReviews) return false;
  const lower = lead.name.toLowerCase();
  if (cfg.skipNames.some((s) => lower.includes(s))) return false;
  return true;
}

async function runQuery(query, cfg, fetchImpl = fetch) {
  const url = `https://api.apify.com/v2/acts/${cfg.apifyActor}/run-sync-get-dataset-items?timeout=240`;
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apifyToken}` },
    body: JSON.stringify({
      searchStringsArray: [query],
      locationQuery: 'Perth, Western Australia, Australia',
      maxCrawledPlacesPerSearch: cfg.resultsPerQuery,
      language: 'en', // closed places are filtered here, not by the paid skip add-on
    }),
  });
  if (!res.ok) throw new Error(`Apify ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

// Runs every query, returns kept leads with duplicates removed.
async function findLeads(cfg, fetchImpl = fetch) {
  if (!cfg.apifyToken) throw new Error('APIFY_TOKEN is not set');
  const seen = new Map();
  const errors = [];
  for (const q of cfg.queries) {
    try {
      const rows = await runQuery(q, cfg, fetchImpl);
      for (const row of rows) {
        const lead = normalise(row);
        if (keep(lead, cfg) && !seen.has(lead.id)) seen.set(lead.id, { ...lead, query: q });
      }
    } catch (err) {
      errors.push(`${q}: ${err.message}`);
    }
  }
  return { leads: [...seen.values()], errors };
}

module.exports = { findLeads, normalise, keep };
