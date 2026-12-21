# Crewline + KitchenFounder sales agent

A private Telegram bot that does the prospecting so Timothy only has to approve and send.

**It never contacts anyone by itself.** Every pitch, follow-up and DM comes to the owner on
Telegram first. "Approve" hands over the final text and links; the owner sends it from his own
email, phone, LinkedIn or TikTok. That keeps every message personal and inside the Spam Act 2003
(sender named, opt-out line in every email).

## What it does

| When (Perth time) | Crewline (Perth venues) | KitchenFounder (US) |
|---|---|---|
| Monday 7am | Searches Google Maps for busy independent venues (10 suburbs) | Searches TikTok for US food-business micro-creators (2k–200k followers) |
| Daily 7am | | One post idea: hook, 4-beat script, caption with the free Roadmap link |
| Daily 8am | 3 venue pitch drafts + any follow-ups due (5 days after you approved) | 3 creator DM drafts |
| Any time | `/venue`, `/stats`, 🔎 Find venues | `/creator`, `/post`, 🔎 Find creators |

Buttons on each draft: ✅ Approve · ✏️ Edit · ⏭ Skip · 🚫 Not a fit.
After you send it: 💬 Interested · 🧪 Trial · 💰 Paying (or 🎬 Posting for creators) · 🚫 No.

## Setup (once)

1. In Telegram, message **@BotFather** → `/newbot` → name it e.g. "Crewline Sales" → copy the token.
2. In Railway, open the `sales-agent` service → **Variables** and add:
   - `TELEGRAM_BOT_TOKEN` = the BotFather token
   - `APIFY_TOKEN` = from apify.com → Settings → API & Integrations
   - `ANTHROPIC_API_KEY` (optional) = for personalised drafts; without it the bot uses good templates
3. The service redeploys and connects the bot itself. Open your new bot and send
   `/start <OWNER_SETUP_CODE>` (the code is in the service's Variables). Only that chat can use it.

## Settings (all optional, Railway Variables)

| Variable | Default | What |
|---|---|---|
| `DAILY_DRAFTS` | 3 | Venue drafts each morning |
| `KF_DAILY_CREATORS` | 3 | Creator drafts each morning |
| `SEND_HOUR` / `KF_POST_HOUR` | 8 / 7 | Perth hour for drafts / post idea |
| `FOLLOW_UP_DAYS` | 5 | Days after approval before a follow-up draft |
| `LEAD_QUERIES` | 10 Perth suburbs | Google Maps searches, separated by `;` |
| `MIN_REVIEWS` | 80 | Skip quieter venues |
| `SKIP_NAMES` | chains + hotel brands | Names to skip, separated by `;` |
| `KF_HASHTAGS` | food truck / restaurant owner tags | TikTok hashtags, separated by `;` |
| `KF_MIN_FOLLOWERS` / `KF_MAX_FOLLOWERS` | 2000 / 200000 | Creator size |
| `KF_ROADMAP_URL` | https://kitchenfounder.com | Link in every caption |
| `SENDER_PHONE`, `SENDER_EMAIL`, `SENDER_WEBSITE` | blank | Your signature lines |
| `PRICE_LINE` | $99 a month per venue after a free 30-day trial | Price sentence in venue pitches |
| `KF_ENABLED` | true | `false` turns the KitchenFounder side off |

## Cost

Apify pay-per-result: about 150 venues and 180 TikTok videos a week ≈ US$1.30 a week.
Railway: a small always-on Node service. Claude drafts (optional): a few cents a day.

## Code

`src/leads.js` venues · `src/creators.js` TikTok creators · `src/drafts.js` pitches and DMs ·
`src/content.js` post ideas · `src/bot.js` Telegram buttons · `src/scheduler.js` daily jobs ·
`src/store.js` one JSON file on the `/data` volume. No dependencies. `npm test` runs 12 tests.
