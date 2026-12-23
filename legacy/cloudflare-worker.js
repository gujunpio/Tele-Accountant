// Dán đoạn code này vào Cloudflare Worker (https://workers.cloudflare.com)
// Thay dòng dưới bằng Web App URL của Google Apps Script (https://script.google.com/macros/s/.../exec)
const GAS_WEB_APP_URL = 'DAN_WEB_APP_URL_APPS_SCRIPT_VAO_DAY';

export default {
  async fetch(request, env, ctx) {
    if (request.method !== 'POST') {
      return new Response('OK', { status: 200 });
    }
    const body = await request.text();
    ctx.waitUntil(
      fetch(GAS_WEB_APP_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        redirect: 'follow',
      })
    );
    return new Response('ok', { status: 200 });
  },
};
