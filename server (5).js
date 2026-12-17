'use strict';
// Hindi Voice Studio backend: ElevenLabs + Cartesia. No dependencies, needs Node 18+.
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');

// ---- tiny .env loader ----
try {
  for (const l of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/)) {
    const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch {}

const PORT = +process.env.PORT || 8000;
const AD_TEST = process.env.AD_TEST_MODE !== 'false';   // true = rewards are not verified by AdMob
const ORIGIN = process.env.CORS_ORIGIN || '*';
const MAX_CHARS = +process.env.MAX_CHARS || 100000;
const KEYS = { elevenlabs: process.env.ELEVENLABS_API_KEY, cartesia: process.env.CARTESIA_API_KEY };
const DATA = path.join(__dirname, 'data');
fs.mkdirSync(DATA, { recursive: true });

class HttpErr extends Error { constructor(status, msg, code) { super(msg); this.status = status; this.code = code; } }

async function call(url, opts, what) {
  let r;
  try { r = await fetch(url, opts); } catch (e) { throw new HttpErr(502, what + ' से संपर्क नहीं हो पाया'); }
  if (!r.ok) {
    const t = (await r.text().catch(() => '')).slice(0, 300);
    const s = [401, 402, 429].includes(r.status) ? r.status : r.status === 403 ? 401 : r.status === 400 || r.status === 422 ? 422 : 502;
    throw new HttpErr(s, `${what}: ${t}`);
  }
  return r;
}

// ---- providers ----
const PROVIDERS = {
  elevenlabs: {
    maxChars: 2500,
    async voices() {
      const r = await call('https://api.elevenlabs.io/v1/voices', { headers: { 'xi-api-key': KEYS.elevenlabs } }, 'ElevenLabs');
      const d = await r.json();
      // Free ElevenLabs plans cannot use library voices through the API, only premade/own voices.
      const onlyFree = process.env.ELEVENLABS_ALLOW_LIBRARY !== 'true';
      return (d.voices || []).filter(v => !onlyFree || ['premade', 'generated', 'cloned'].includes(v.category)).map(v => ({
        id: v.voice_id, name: v.name, gender: v.labels?.gender || '',
        languages: [...new Set((v.verified_languages || []).map(l => l.language).filter(Boolean))],
        preview_url: v.preview_url, speed: { min: 0.7, max: 1.2 }
      }));
    },
    async tts({ text, voice_id, speed }) {
      const r = await call(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voice_id)}?output_format=mp3_44100_128`, {
        method: 'POST',
        headers: { 'xi-api-key': KEYS.elevenlabs, 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
        body: JSON.stringify({ text, model_id: 'eleven_multilingual_v2', voice_settings: { speed: Math.min(1.2, Math.max(0.7, speed || 1)) } })
      }, 'ElevenLabs');
      return Buffer.from(await r.arrayBuffer());
    }
  },
  cartesia: {
    maxChars: 1000,
    async voices() {
      const h = { 'X-API-Key': KEYS.cartesia, 'Cartesia-Version': '2025-04-16' };
      let out = [], after = '';
      for (let i = 0; i < 5; i++) {
        const r = await call('https://api.cartesia.ai/voices?limit=100' + (after ? '&starting_after=' + encodeURIComponent(after) : ''), { headers: h }, 'Cartesia');
        const d = await r.json();
        out = out.concat(d.data || []);
        if (!d.has_more || !d.next_page) break;
        after = d.next_page;
      }
      return out.map(v => ({ id: v.id, name: v.name, gender: v.gender || '', languages: v.language ? [v.language] : [] }));
    },
    async tts({ text, voice_id, language }) {
      const r = await call('https://api.cartesia.ai/tts/bytes', {
        method: 'POST',
        headers: { 'X-API-Key': KEYS.cartesia, 'Cartesia-Version': '2025-04-16', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model_id: process.env.CARTESIA_MODEL || 'sonic-latest', transcript: text, voice: { mode: 'id', id: voice_id }, language: language || 'hi',
          output_format: { container: 'mp3', sample_rate: 44100, bit_rate: 128000 }
        })
      }, 'Cartesia');
      return Buffer.from(await r.arrayBuffer());
    }
  }
};

function split(text, max) {
  const out = []; let rest = text.trim();
  while (rest.length > max) {
    const w = rest.slice(0, max); let cut = -1;
    for (const re of [/\n\s*\n/g, /[।॥.!?]+\s+|\n/g, /\s+/g]) {
      let m, last = -1; while ((m = re.exec(w))) last = m.index + m[0].length;
      if (last > max * 0.3) { cut = last; break; }
    }
    if (cut < 0) cut = max;
    out.push(rest.slice(0, cut).trim()); rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out.filter(Boolean);
}

// ---- rewards + jobs (in memory) ----
const rewards = new Map(), jobs = new Map(), byKey = new Map(), ipHits = new Map();
const sleep = ms => new Promise(r => setTimeout(r, ms));

function rateLimit(ip) {
  const now = Date.now(), a = (ipHits.get(ip) || []).filter(t => now - t < 3600e3);
  if (a.length >= 30) throw new HttpErr(429, 'बहुत अधिक अनुरोध');
  a.push(now); ipHits.set(ip, a);
}

async function runJob(job) {
  if (job.running) return;
  job.running = true; job.cancel = false; job.status = 'processing'; job.error = '';
  const p = PROVIDERS[job.provider];
  for (let i = 0; i < job.chunks.length; i++) {
    const c = job.chunks[i];
    if (c.status === 'completed') continue;
    if (job.cancel) { job.status = 'cancelled'; job.running = false; return; }
    c.status = 'processing'; c.error = '';
    let ok = false;
    for (let a = 0; a < 3 && !ok; a++) {
      try {
        const buf = await p.tts({ text: c.text, voice_id: job.voice_id, language: job.language, speed: job.speed });
        if (!buf.length) throw new HttpErr(502, 'खाली ऑडियो मिला');
        fs.writeFileSync(path.join(job.dir, i + '.mp3'), buf);
        c.status = 'completed'; ok = true; job.merged = null;
      } catch (e) {
        c.error = e.message;
        if (![429, 502].includes(e.status) || a === 2) break;
        await sleep(2000 * (a + 1));
      }
    }
    if (!ok) { c.status = 'failed'; job.status = 'failed'; job.error = c.error; job.running = false; return; }
  }
  job.status = job.cancel ? 'cancelled' : 'completed'; job.running = false;
}

function merged(job) {
  if (!job.merged) job.merged = Buffer.concat(job.chunks.map((_, i) => fs.readFileSync(path.join(job.dir, i + '.mp3'))));
  return job.merged;
}

function jobView(job) {
  return {
    job_id: job.id, status: job.status, error: job.error,
    chunks: job.chunks.map((c, i) => ({ status: c.status, error: c.error || undefined, audio_url: c.status === 'completed' ? `/api/jobs/${job.id}/chunks/${i}` : undefined }))
  };
}

setInterval(() => {   // delete jobs older than 24h
  const old = Date.now() - 24 * 3600e3;
  for (const [id, j] of jobs) if (j.created < old && !j.running) { fs.rmSync(j.dir, { recursive: true, force: true }); jobs.delete(id); }
  for (const [id, r] of rewards) if (r.created < old) rewards.delete(id);
}, 3600e3).unref();

// ---- http ----
function send(res, status, body, headers = {}) {
  const isBuf = Buffer.isBuffer(body);
  res.writeHead(status, { 'Access-Control-Allow-Origin': ORIGIN, 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    ...(isBuf ? {} : { 'Content-Type': 'application/json; charset=utf-8' }), ...headers });
  res.end(isBuf ? body : JSON.stringify(body));
}
function readBody(req) {
  return new Promise((ok, no) => {
    let n = 0; const a = [];
    req.on('data', c => { n += c.length; if (n > 2e6) { no(new HttpErr(422, 'स्क्रिप्ट बहुत बड़ी है')); req.destroy(); } else a.push(c); });
    req.on('end', () => { try { ok(a.length ? JSON.parse(Buffer.concat(a)) : {}); } catch { no(new HttpErr(422, 'अमान्य JSON')); } });
  });
}
function sendAudio(req, res, buf, extra = {}) {
  const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
  const h = { 'Content-Type': 'audio/mpeg', 'Accept-Ranges': 'bytes', ...extra };
  if (m) {
    const s = m[1] ? +m[1] : Math.max(0, buf.length - +m[2]), e = m[1] && m[2] ? Math.min(+m[2], buf.length - 1) : buf.length - 1;
    if (s > e || s >= buf.length) return send(res, 416, Buffer.alloc(0), { 'Content-Range': `bytes */${buf.length}` });
    return send(res, 206, buf.subarray(s, e + 1), { ...h, 'Content-Range': `bytes ${s}-${e}/${buf.length}` });
  }
  send(res, 200, buf, h);
}
const getJob = id => { const j = jobs.get(id); if (!j) throw new HttpErr(404, 'काम नहीं मिला'); return j; };

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://x'), p = u.pathname, ip = req.socket.remoteAddress || '';
    if (req.method === 'OPTIONS') return send(res, 204, Buffer.alloc(0));
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      const f = [path.join(__dirname, 'index.html'), path.join(__dirname, 'public', 'index.html')].find(x => fs.existsSync(x));
      if (!f) throw new HttpErr(404, 'index.html नहीं मिली');
      return send(res, 200, fs.readFileSync(f), { 'Content-Type': 'text/html; charset=utf-8' });
    }
    if (req.method === 'GET' && p === '/api/health') return send(res, 200, { ok: true, ad_test_mode: AD_TEST });
    if (req.method === 'GET' && p === '/api/providers') {
      return send(res, 200, { providers: Object.keys(PROVIDERS).map(id => ({ id, configured: !!KEYS[id] })) });
    }
    if (req.method === 'GET' && p === '/api/voices') {
      const id = u.searchParams.get('provider');
      if (!PROVIDERS[id]) throw new HttpErr(422, 'अज्ञात प्रदाता');
      if (!KEYS[id]) throw new HttpErr(503, id + ' की API कुंजी सर्वर में सेट नहीं है');
      return send(res, 200, { voices: await PROVIDERS[id].voices() });
    }
    if (req.method === 'POST' && p === '/api/rewards/session') {
      rateLimit(ip);
      const id = crypto.randomUUID(); rewards.set(id, { used: false, created: Date.now() });
      return send(res, 200, { reward_id: id });
    }
    if (req.method === 'POST' && p === '/api/jobs') {
      const b = await readBody(req);
      if (b.idempotency_key && byKey.has(b.idempotency_key)) return send(res, 200, { job_id: byKey.get(b.idempotency_key) });
      if (!AD_TEST) throw new HttpErr(503, 'AdMob सत्यापन अभी सर्वर में जुड़ा नहीं है', 'ads_not_configured');
      const rw = rewards.get(b.reward_id);
      if (!rw) throw new HttpErr(409, 'अमान्य इनाम', 'reward_invalid');
      if (rw.used) throw new HttpErr(409, 'इनाम इस्तेमाल हो चुका है', 'reward_used');
      const prov = PROVIDERS[b.provider];
      if (!prov) throw new HttpErr(422, 'अज्ञात प्रदाता');
      if (!KEYS[b.provider]) throw new HttpErr(503, b.provider + ' की API कुंजी सेट नहीं है');
      const text = typeof b.text === 'string' ? b.text.trim() : '';
      if (!text || text.length > MAX_CHARS) throw new HttpErr(422, `स्क्रिप्ट 1 से ${MAX_CHARS} अक्षर के बीच होनी चाहिए`);
      if (typeof b.voice_id !== 'string' || !b.voice_id) throw new HttpErr(422, 'आवाज़ चुनें');
      rw.used = true;
      const id = crypto.randomUUID(), dir = path.join(DATA, id); fs.mkdirSync(dir, { recursive: true });
      const job = { id, dir, provider: b.provider, voice_id: b.voice_id, language: String(b.language || 'hi').slice(0, 5), speed: +b.speed || 1,
        chunks: split(text, prov.maxChars).map(t => ({ text: t, status: 'queued' })), status: 'queued', error: '', created: Date.now() };
      jobs.set(id, job); if (b.idempotency_key) byKey.set(b.idempotency_key, id);
      runJob(job);
      return send(res, 200, { job_id: id });
    }
    let m = /^\/api\/jobs\/([\w-]+)(?:\/(\w+)(?:\/(\d+))?)?$/.exec(p);
    if (m) {
      const job = getJob(m[1]), act = m[2];
      if (req.method === 'GET' && !act) return send(res, 200, jobView(job));
      if (req.method === 'POST' && act === 'cancel') { job.cancel = true; if (!job.running) job.status = 'cancelled'; return send(res, 200, jobView(job)); }
      if (req.method === 'POST' && act === 'retry') {
        if (job.running) return send(res, 200, jobView(job));
        job.chunks.forEach(c => { if (c.status !== 'completed') { c.status = 'queued'; c.error = ''; } });
        runJob(job); return send(res, 200, jobView(job));
      }
      if (req.method === 'GET' && act === 'chunks') {
        const c = job.chunks[+m[3]];
        if (!c || c.status !== 'completed') throw new HttpErr(404, 'हिस्सा तैयार नहीं है');
        return sendAudio(req, res, fs.readFileSync(path.join(job.dir, m[3] + '.mp3')));
      }
      if (req.method === 'GET' && (act === 'audio' || act === 'download')) {
        if (job.status !== 'completed') throw new HttpErr(409, 'आवाज़ अभी तैयार नहीं है');
        return sendAudio(req, res, merged(job), act === 'download' ? { 'Content-Disposition': 'attachment; filename="hindi-voice.mp3"' } : {});
      }
    }
    throw new HttpErr(404, 'नहीं मिला');
  } catch (e) {
    if (!(e instanceof HttpErr)) console.error(e);
    send(res, e.status || 500, { detail: e.status ? e.message : 'आंतरिक त्रुटि', code: e.code });
  }
});

if (require.main === module) server.listen(PORT, () => console.log(`Hindi Voice Studio चालू: http://localhost:${PORT}  (ad_test_mode=${AD_TEST})`));
module.exports = server;
