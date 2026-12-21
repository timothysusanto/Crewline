'use strict';

// Minimal Telegram Bot API client. Plain text messages only, so venue names never break formatting.

function client(token, fetchImpl = fetch) {
  async function call(method, params = {}) {
    const res = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params),
    });
    const json = await res.json().catch(() => ({ ok: false, description: `HTTP ${res.status}` }));
    if (!json.ok) throw new Error(`Telegram ${method}: ${json.description}`);
    return json.result;
  }

  return {
    call,
    send: (chatId, text, buttons) => call('sendMessage', {
      chat_id: chatId,
      text: text.slice(0, 4000),
      disable_web_page_preview: true,
      ...(buttons ? { reply_markup: { inline_keyboard: buttons } } : {}),
    }),
    editButtons: (chatId, messageId, buttons) => call('editMessageReplyMarkup', {
      chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: buttons || [] },
    }),
    answer: (callbackId, text) => call('answerCallbackQuery', { callback_query_id: callbackId, text: text || '' }),
    setWebhook: (url, secret) => call('setWebhook', {
      url, secret_token: secret, allowed_updates: ['message', 'callback_query'], drop_pending_updates: false,
    }),
    setCommands: (commands) => call('setMyCommands', { commands }),
  };
}

module.exports = { client };
