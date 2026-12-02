// Satellite Explorer public gateway (Cloudflare Worker).
// What visitors' browsers talk to. It lets the public browse the data feeds and use the vision AI within limits,
// while keeping your keys on the server and leaving your backend AI agents untouched:
//   - The agents (GitHub Actions) call NASA/NOAA directly with THEIR OWN keys. This gateway uses separate PUBLIC_* keys,
//     so website traffic can never use up the agents' quota.
//   - Every feed is cached, so thousands of visitors cost the source a handful of requests.
//   - Each visitor has a per-minute feed limit and a daily AI limit; the whole site has a per-source budget
//     and a daily AI budget. When a budget runs out, visitors get the last good copy instead of an error.
// Setup: see wrangler.toml and README.md ("Public gateway").

const HOSTS = {
  // host: seconds to cache (match how often the source actually updates)
  'services.swpc.noaa.gov': 60,
  'kauai.ccmc.gsfc.nasa.gov': 900,
  'api.nasa.gov': 900,
  'firms.modaps.eosdis.nasa.gov': 900,           // fire data updates about every 15 min
  'catalogue.dataspace.copernicus.eu': 3600,
  'celestrak.org': 7200,                         // CelesTrak limits repeat downloads
  'gibs.earthdata.nasa.gov': 86400,              // a day's imagery tile doesn't change
  'api.weather.gov': 1800,
  'power.larc.nasa.gov': 86400,
};
const STALE_SECONDS = 2 * 86400;                 // how long a backup copy is kept for when budgets run out
const MAX_BODY = 4_000_000;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env);
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });
    const json = (o, status = 200, extra = {}) =>
      new Response(JSON.stringify(o), { status, headers: { ...cors, 'Content-Type': 'application/json', ...extra } });

    if (env.ALLOWED_ORIGIN && request.headers.get('Origin') && request.headers.get('Origin') !== env.ALLOWED_ORIGIN)
      return json({ error: 'This gateway only serves ' + env.ALLOWED_ORIGIN }, 403);

    const visitor = await visitorId(request, env);
    if (url.pathname === '/analyze') return analyze(request, env, json, visitor);
    if (url.pathname === '/usage') return json(await aiUsage(env, visitor));
    if (request.method !== 'GET') return json({ error: 'GET only' }, 405);

    let target;
    try { target = new URL(url.searchParams.get('url')); } catch { return json({ error: 'Missing or invalid ?url=' }, 400); }
    if (target.protocol !== 'https:' || !(target.hostname in HOSTS)) return json({ error: 'Host not allowed' }, 403);

    // 1. Per-visitor limit (e.g. 60 feed requests a minute). Cached answers count too, so one visitor can't flood the gateway.
    if (!(await allow(env.VISITOR_LIMIT, 'v:' + visitor)))
      return json({ error: 'Too many requests from you. Wait a minute and try again.', retry_after: 60 }, 429, { 'Retry-After': '60' });

    // Cache by the URL the visitor asked for, before any key is added, so keys never end up in cache keys.
    const cacheKey = new Request(target.toString());
    const fresh = caches.default, backup = await caches.open('stale');
    const hit = await fresh.match(cacheKey);
    if (hit) return withCors(hit, cors, 'HIT');

    // 2. Per-source budget (e.g. 30 uncached calls a minute per host), so the site stays polite to NASA/NOAA.
    if (!(await allow(env.UPSTREAM_LIMIT, 'u:' + target.hostname))) {
      const old = await backup.match(cacheKey);
      if (old) return withCors(old, cors, 'STALE');
      return json({ error: 'The site is busy. Try again in a minute.', retry_after: 60 }, 429, { 'Retry-After': '60' });
    }

    let upstream;
    try {
      upstream = await fetch(withKey(target, env).toString(), {
        headers: { 'User-Agent': env.USER_AGENT || 'satellite-explorer-gateway (contact: set USER_AGENT)' },
        signal: AbortSignal.timeout(20000),
      });
    } catch (e) { upstream = null; }

    if (!upstream || !upstream.ok) {
      const old = await backup.match(cacheKey);              // source down or rate-limiting us: serve the last good copy
      if (old) return withCors(old, cors, 'STALE');
      return json({ error: `Source returned ${upstream ? upstream.status : 'no response'}` }, upstream?.status === 429 ? 503 : 502);
    }

    const body = await upstream.arrayBuffer();
    const headers = new Headers(upstream.headers);
    ['set-cookie', 'access-control-allow-origin'].forEach(h => headers.delete(h));
    const ttl = HOSTS[target.hostname];
    const store = (seconds) => { const h = new Headers(headers); h.set('Cache-Control', `public, max-age=${seconds}`); return new Response(body, { status: 200, headers: h }); };
    ctx.waitUntil(fresh.put(cacheKey, store(ttl)));
    ctx.waitUntil(backup.put(cacheKey, store(STALE_SECONDS)));
    return withCors(store(ttl), cors, 'MISS');
  },
};

// Add the gateway's own (public) key server-side. Visitors never see or send keys.
function withKey(target, env) {
  const u = new URL(target);
  if (u.hostname === 'api.nasa.gov') u.searchParams.set('api_key', env.PUBLIC_NASA_API_KEY || 'DEMO_KEY');
  if (u.hostname === 'firms.modaps.eosdis.nasa.gov' && env.PUBLIC_FIRMS_MAP_KEY)
    u.pathname = u.pathname.replace('/MAP_KEY/', `/${env.PUBLIC_FIRMS_MAP_KEY}/`);  // the page writes the literal MAP_KEY
  return u;
}

function corsHeaders(request, env) {
  return {
    'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN || '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Expose-Headers': 'X-Cache, Retry-After',
    'Vary': 'Origin',
  };
}
function withCors(res, cors, state) {
  const out = new Response(res.body, res);
  Object.entries(cors).forEach(([k, v]) => out.headers.set(k, v));
  out.headers.set('X-Cache', state);
  return out;
}
// Rate-limit bindings (wrangler.toml). Missing binding = no limit (local testing).
async function allow(binding, key) {
  if (!binding) return true;
  try { return (await binding.limit({ key })).success; } catch { return true; }
}
// Visitors are identified by a salted hash of their IP; the IP itself is never stored.
async function visitorId(request, env) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode((env.VISITOR_SALT || 'change-me') + ip));
  return [...new Uint8Array(d)].slice(0, 12).map(b => b.toString(16).padStart(2, '0')).join('');
}

/* ---------- vision AI with daily limits ---------- */
const today = () => new Date().toISOString().slice(0, 10);
const num = (v, d) => (Number.isFinite(+v) && +v >= 0 ? +v : d);
async function aiUsage(env, visitor) {
  const perVisitor = num(env.AI_DAILY_PER_VISITOR, 5), total = num(env.AI_DAILY_TOTAL, 200);
  const used = env.USAGE ? +(await env.USAGE.get(`ai:${today()}:${visitor}`)) || 0 : 0;
  const usedAll = env.USAGE ? +(await env.USAGE.get(`ai:${today()}:all`)) || 0 : 0;
  return { ai_left_today: Math.max(0, Math.min(perVisitor - used, total - usedAll)), ai_per_day: perVisitor, resets: 'midnight UTC', configured: !!(env.LLM_BASE_URL && env.LLM_API_KEY) };
}
async function bump(env, key) {
  if (!env.USAGE) return;
  const n = (+(await env.USAGE.get(key)) || 0) + 1;
  await env.USAGE.put(key, String(n), { expirationTtl: 2 * 86400 });
}

// POST /analyze: sends a satellite view to your vision AI. The key lives in Worker secrets, never in the page.
// Secrets/vars: LLM_BASE_URL (OpenAI-compatible, e.g. https://api.openai.com/v1 or your AIV-1 API), LLM_API_KEY,
// LLM_MODEL (a model that accepts images). Use a DIFFERENT key from the one your backend agents use, with its own
// spending cap at the provider, so public use can't drain the agents' budget.
async function analyze(request, env, json, visitor) {
  if (request.method !== 'POST') return json({ error: 'POST only' }, 405);
  if (!env.LLM_BASE_URL || !env.LLM_API_KEY) return json({ error: 'vision AI not configured' }, 501);
  if (!(await allow(env.AI_BURST_LIMIT, 'a:' + visitor)))
    return json({ error: 'One moment: too many AI requests in a row. Try again in a minute.', retry_after: 60 }, 429, { 'Retry-After': '60' });
  const usage = await aiUsage(env, visitor);
  if (usage.ai_left_today <= 0)
    return json({ error: `You've used today's ${usage.ai_per_day} free AI analyses. They reset at midnight UTC. The measured findings still work without AI.`, ...usage }, 429);

  const body = await request.text();
  if (body.length > MAX_BODY) return json({ error: 'image too large' }, 413);
  let input;
  try { input = JSON.parse(body); } catch { return json({ error: 'bad JSON' }, 400); }
  if (!/^data:image\/(jpeg|png);base64,/.test(input.image || '')) return json({ error: 'image must be a JPEG or PNG data URL' }, 400);
  const question = String(input.question || '').slice(0, 500);

  // count before calling, so parallel requests can't slip past the limit
  await bump(env, `ai:${today()}:${visitor}`);
  await bump(env, `ai:${today()}:all`);

  const system = [
    'You are a careful satellite-imagery analyst. You are shown a satellite view plus measured facts and rule-based findings.',
    'Describe what is visible (clouds and their structure, smoke, haze, dust, snow and ice, water, vegetation, burn scars, fires).',
    'Then list possible weather conditions and environmental events, each with a likelihood word (unlikely / possible / likely),',
    'the visual evidence for it, and what would confirm or rule it out. Use the facts for numbers; do not invent numbers, places or dates.',
    'If you cannot tell, say so. Browse imagery is a snapshot from one pass: you cannot see under cloud, at night, or motion over time.',
    'Never present anything as an official forecast or warning. Plain English, under 220 words.'
  ].join(' ');
  const user = [
    { type: 'text', text: `Facts: ${JSON.stringify(input.facts || {}).slice(0, 4000)}\nRule-based findings: ${JSON.stringify(input.rule_based_findings || []).slice(0, 4000)}\nUser question: ${question || 'What weather and environmental conditions are possible here?'}` },
    { type: 'image_url', image_url: { url: input.image } },
  ];
  let r;
  try {
    r = await fetch(`${env.LLM_BASE_URL.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.LLM_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: env.LLM_MODEL || 'gpt-4o-mini', temperature: 0.2, max_tokens: 500, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }),
      signal: AbortSignal.timeout(45000),
    });
  } catch { return json({ error: 'vision model did not respond' }, 504); }
  if (!r.ok) return json({ error: `vision model returned ${r.status}` }, 502);
  const out = await r.json();
  return json({ text: out.choices?.[0]?.message?.content?.trim() || '', model: env.LLM_MODEL || 'vision model', ai_left_today: Math.max(0, usage.ai_left_today - 1) });
}
