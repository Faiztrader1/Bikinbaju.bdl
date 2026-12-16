/**
 * BikinBaju.id — Vercel Serverless API Proxy
 * Alur: Browser -> /api/backend -> Google Apps Script Web App -> Google Sheets
 *
 * Environment Variables wajib di Vercel:
 * - APPS_SCRIPT_URL
 * - BACKEND_SHARED_SECRET
 *
 * Jangan pernah mengirim BACKEND_SHARED_SECRET ke browser atau menyimpannya
 * dalam source code frontend.
 */

const ALLOWED_ACTIONS = new Set([
  'submitOrder',
  'adminLogin',
  'getAdminOrders',
  'updateOrderStatus',
  'adminLogout'
]);

const MAX_BODY_BYTES = 16 * 1024;
const REQUEST_TIMEOUT_MS = 25000;

function sendJson(res, statusCode, payload) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  return res.end(JSON.stringify(payload));
}

function parseBody(req) {
  if (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) {
    return req.body;
  }

  if (typeof req.body === 'string') {
    return JSON.parse(req.body);
  }

  if (Buffer.isBuffer(req.body)) {
    return JSON.parse(req.body.toString('utf8'));
  }

  return {};
}

function getClientIp(req) {
  const realIp = req.headers['x-real-ip'];
  if (typeof realIp === 'string' && realIp.trim()) {
    return realIp.trim().replace(/[^0-9a-fA-F:.]/g, '').slice(0, 64) || 'unknown';
  }

  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    // Alamat pertama umumnya IP pengunjung; alamat berikutnya adalah proxy.
    const firstIp = forwarded.split(',')[0].trim();
    return firstIp.replace(/[^0-9a-fA-F:.]/g, '').slice(0, 64) || 'unknown';
  }

  return 'unknown';
}

function sameOriginRequest(req) {
  const origin = req.headers.origin;
  const forwardedHost = req.headers['x-forwarded-host'];
  const requestHost = (Array.isArray(forwardedHost) ? forwardedHost[0] : forwardedHost)
    || req.headers.host;

  if (!origin || !requestHost || origin === 'null') return false;

  try {
    const originUrl = new URL(origin);
    const host = String(requestHost).split(',')[0].trim().toLowerCase();
    const secureOrigin = originUrl.protocol === 'https:';
    const localDevelopmentOrigin = originUrl.protocol === 'http:'
      && ['localhost', '127.0.0.1'].includes(originUrl.hostname);
    return (secureOrigin || localDevelopmentOrigin) && originUrl.host.toLowerCase() === host;
  } catch (error) {
    return false;
  }
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return sendJson(res, 405, { ok: false, message: 'Metode request tidak diizinkan.' });
  }

  // Hanya menerima pemanggilan dari origin website Vercel yang sama.
  if (!sameOriginRequest(req)) {
    return sendJson(res, 403, { ok: false, message: 'Asal request tidak diizinkan.' });
  }

  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  if (!contentType.includes('application/json')) {
    return sendJson(res, 415, { ok: false, message: 'Content-Type harus application/json.' });
  }

  let body;
  try {
    body = parseBody(req);
  } catch (error) {
    return sendJson(res, 400, { ok: false, message: 'Format JSON tidak valid.' });
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return sendJson(res, 400, { ok: false, message: 'Struktur request tidak valid.' });
  }

  const serializedBody = JSON.stringify(body);
  if (Buffer.byteLength(serializedBody, 'utf8') > MAX_BODY_BYTES) {
    return sendJson(res, 413, { ok: false, message: 'Ukuran data terlalu besar.' });
  }

  const action = String(body.action || '');
  if (!ALLOWED_ACTIONS.has(action)) {
    return sendJson(res, 400, { ok: false, message: 'Aksi API tidak dikenal.' });
  }

  const appsScriptUrl = process.env.APPS_SCRIPT_URL;
  const sharedSecret = process.env.BACKEND_SHARED_SECRET;

  if (!appsScriptUrl || !sharedSecret || sharedSecret.length < 32) {
    return sendJson(res, 500, {
      ok: false,
      message: 'Konfigurasi backend belum lengkap. Periksa APPS_SCRIPT_URL dan BACKEND_SHARED_SECRET di Vercel.'
    });
  }

  let parsedAppsScriptUrl;
  try {
    parsedAppsScriptUrl = new URL(appsScriptUrl);
  } catch (error) {
    return sendJson(res, 500, { ok: false, message: 'URL Apps Script di Vercel tidak valid.' });
  }

  if (
    parsedAppsScriptUrl.protocol !== 'https:' ||
    parsedAppsScriptUrl.hostname !== 'script.google.com' ||
    !parsedAppsScriptUrl.pathname.endsWith('/exec')
  ) {
    return sendJson(res, 500, {
      ok: false,
      message: 'APPS_SCRIPT_URL harus berupa URL deployment Web App Google Apps Script yang berakhiran /exec.'
    });
  }

  const { action: ignoredAction, ...data } = body;
  const upstreamPayload = {
    action,
    data,
    secret: sharedSecret,
    _meta: { clientIp: getClientIp(req) }
  };

  try {
    const upstreamResponse = await fetch(appsScriptUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify(upstreamPayload),
      redirect: 'follow',
      cache: 'no-store',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });

    const responseText = await upstreamResponse.text();
    let result;
    try {
      result = JSON.parse(responseText);
    } catch (error) {
      return sendJson(res, 502, {
        ok: false,
        message: 'Respons Google Apps Script tidak dapat dibaca. Periksa deployment Web App dan log eksekusi.'
      });
    }

    if (!upstreamResponse.ok && result.ok !== false) {
      return sendJson(res, 502, { ok: false, message: 'Google Apps Script sedang tidak dapat dihubungi.' });
    }

    // Apps Script dapat mengembalikan ok:false dengan HTTP 200; frontend
    // memeriksa result.ok sehingga pesan validasi tetap ditampilkan.
    return sendJson(res, 200, result);
  } catch (error) {
    console.error('BikinBaju backend proxy error:', error && error.message ? error.message : error);
    return sendJson(res, 502, {
      ok: false,
      message: 'Tidak dapat menghubungi backend Google Apps Script. Silakan coba lagi.'
    });
  }
};

module.exports.config = {
  api: {
    bodyParser: { sizeLimit: '16kb' }
  }
};
