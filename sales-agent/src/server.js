'use strict';

const http = require('http');
const crypto = require('crypto');
const { load } = require('./config');
const { Store } = require('./store');
const { client } = require('./telegram');
const { createBot } = require('./bot');
const { createScheduler } = require('./scheduler');

const cfg = load();
const store = new Store(cfg.dataDir);

// Webhook path and secret are derived from the bot token, so there is nothing extra to set.
const secret = cfg.telegramToken ? crypto.createHash('sha256').update(`webhook:${cfg.telegramToken}`).digest('hex').slice(0, 32) : '';
const hookPath = `/telegram/${secret.slice(0, 16)}`;

const tg = cfg.telegramToken ? client(cfg.telegramToken) : null;
const bot = tg ? createBot({ store, tg, cfg }) : null;

function status() {
  return {
    ok: true,
    service: 'crewline-sales-agent',
    telegram: Boolean(cfg.telegramToken),
    apify: Boolean(cfg.apifyToken),
    claudeDrafts: Boolean(cfg.anthropicKey),
    ownerLinked: Boolean(store.ownerChatId),
    setupCode: Boolean(cfg.ownerSetupCode),
    kitchenFounder: cfg.kf.enabled,
    venues: store.counts('crewline'),
    creators: store.counts('kf'),
  };
}

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && (req.url === '/' || req.url === '/health')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(status()));
  }
  if (req.method === 'POST' && bot && req.url === hookPath) {
    if (req.headers['x-telegram-bot-api-secret-token'] !== secret) {
      res.writeHead(401); return res.end();
    }
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 1e6) req.destroy(); });
    req.on('end', () => {
      res.writeHead(200); res.end('ok');
      let update;
      try { update = JSON.parse(body); } catch { return; }
      bot.handleUpdate(update);
    });
    return null;
  }
  res.writeHead(404); return res.end();
});

server.listen(cfg.port, async () => {
  console.log(`sales agent listening on ${cfg.port}`, JSON.stringify(status()));
  if (!bot) { console.log('TELEGRAM_BOT_TOKEN not set: bot is off until it is added'); return; }
  if (cfg.publicUrl) {
    try {
      await tg.setWebhook(`${cfg.publicUrl}${hookPath}`, secret);
      await tg.setCommands(bot.COMMANDS);
      console.log('telegram webhook set');
    } catch (err) { console.error('telegram setup failed:', err.message); }
  } else {
    console.log('no public URL yet: generate a Railway domain so Telegram can reach the bot');
  }
  createScheduler({ store, bot, cfg }).start();
});
