'use strict';
// landportal-assistant/offscreen.js
const urls = new Set();

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.type !== 'CREATE_BLOB_URL') return false;

  try {
    const blob = new Blob([String(msg.csv || '')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    urls.add(url);
    sendResponse({ ok: true, url });
  } catch (err) {
    sendResponse({ ok: false, error: String((err && err.message) || err) });
  }

  return false;
});

window.addEventListener('unload', () => {
  for (const url of urls) URL.revokeObjectURL(url);
  urls.clear();
});
