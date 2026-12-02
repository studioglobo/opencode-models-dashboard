'use strict';

/**
 * OpenCode models dashboard.
 *
 *  - /api/dashboard  returns models, providers, free status, usage and context windows
 *  - /               serve la UI statica in public/
 *  - node server.js --snapshot  scrive public/data.json (UI statica, senza server API)
 *
 * No external dependencies: Node >= 22 (node:sqlite) and the local OpenCode API.
 */

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, 'public');
const HOME = os.homedir();
const DB_PATH = process.env.OPENCODE_DB || path.join(HOME, '.local', 'share', 'opencode', 'opencode.db');
const SERVICE_PATH = path.join(HOME, '.config', 'opencode', 'service.json');
const API_BASE = (process.env.OPENCODE_API_URL || 'http://127.0.0.1:28894').replace(/\/$/, '');
const CACHE_MS = 15_000;
const RETIRED_PATH = path.join(__dirname, 'retired.json');
const INCLUDED_PATH = path.join(__dirname, 'included.json');
const PROBE_PATH = path.join(__dirname, 'probe-results.json');
const PROBE_PROMPT = 'Reply only with OK.';
const PROBE_TIMEOUT_MS = 90_000;
const PROBE_CONCURRENCY = 4;

let cache = null;
let cacheTime = 0;
let pending = null;

/* ------------------------------------------------------------------ API */

function apiHeaders() {
  try {
    const { password } = JSON.parse(fs.readFileSync(SERVICE_PATH, 'utf8'));
    if (!password) return {};
    return { Authorization: 'Basic ' + Buffer.from('opencode:' + password).toString('base64') };
  } catch {
    return {};
  }
}

async function apiGet(pathname) {
  const res = await fetch(API_BASE + pathname, {
    headers: apiHeaders(),
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`API ${pathname}: HTTP ${res.status}`);
  const json = await res.json();
  return json.data;
}

async function apiRequest(method, pathname, body) {
  const res = await fetch(API_BASE + pathname, {
    method,
    headers: {
      ...apiHeaders(),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.message || `HTTP ${res.status}`);
  return json.data;
}

/* --------------------------------------------------------- MODEL PROBES */

function loadRetired() {
  try {
    const parsed = JSON.parse(fs.readFileSync(RETIRED_PATH, 'utf8'));
    return Array.isArray(parsed.models) ? parsed.models : [];
  } catch {
    return [];
  }
}

function isRetired(providerID, id) {
  return loadRetired().some(m => m.providerID === providerID && m.id === id);
}

function loadIncluded() {
  try {
    const parsed = JSON.parse(fs.readFileSync(INCLUDED_PATH, 'utf8'));
    return Array.isArray(parsed.models) ? parsed.models : [];
  } catch {
    return [];
  }
}

function emptyProbe() {
  return { startedAt: null, finishedAt: null, total: 0, done: 0, results: {} };
}

function loadProbe() {
  try {
    const parsed = JSON.parse(fs.readFileSync(PROBE_PATH, 'utf8'));
    const results = parsed.results || {};
    // Reclassify results saved with the previous single-pattern matcher.
    for (const r of Object.values(results)) {
      if (r && r.status === 'error' && r.error) {
        const { quota, credits } = classifyError(r.error);
        r.quota = quota;
        r.credits = credits;
      }
    }
    return { ...emptyProbe(), ...parsed, results };
  } catch {
    return emptyProbe();
  }
}

let probe = loadProbe();
let probeRunning = false;

function persistProbe() {
  fs.writeFileSync(PROBE_PATH, JSON.stringify(probe, null, 2));
}

function classifyError(message) {
  return {
    quota: /free usage limit|usage limit|free models work|quota esaurita/i.test(message),
    credits: /credit|afford|requires more/i.test(message),
  };
}

function probeError(err) {
  const message = String((err && err.message) || err).slice(0, 240);
  const { quota, credits } = classifyError(message);
  return {
    status: 'error',
    error: message,
    quota,
    credits,
    tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    cost: 0,
    text: null,
    at: new Date().toISOString(),
  };
}

async function probeOne(m) {
  const id = m.modelID || m.id;
  const session = await apiRequest('POST', '/api/session', {
    title: `Probe ${m.providerID}/${id}`,
    model: { id, providerID: m.providerID },
    permissions: [{ action: '*', resource: '*', effect: 'deny' }],
    location: { directory: __dirname },
  });
  if (!session || !session.id) throw new Error('Session was not created');
  try {
    const generated = await apiRequest('POST', `/api/session/${encodeURIComponent(session.id)}/generate`, {
      prompt: PROBE_PROMPT,
    });
    const t = tokensOf({ tokens: generated.tokens });
    return {
      status: 'ok',
      error: null,
      quota: false,
      credits: false,
      tokens: { ...t, total: tokenTotal(t) },
      cost: num(generated.cost),
      text: String(generated.text || '').slice(0, 120),
      at: new Date().toISOString(),
    };
  } finally {
    await apiRequest('DELETE', `/api/session/${encodeURIComponent(session.id)}`).catch(() => {});
  }
}

async function runProbe(models) {
  const targets = models.filter(m => {
    const p = priceOf(m);
    const active = m.enabled !== false && (!m.status || m.status === 'active');
    return active && p.input === 0 && p.output === 0 && !isRetired(m.providerID, m.modelID || m.id);
  });
  probe = { startedAt: new Date().toISOString(), finishedAt: null, total: targets.length, done: 0, results: {} };
  probeRunning = true;
  persistProbe();

  let index = 0;
  async function worker() {
    while (index < targets.length) {
      const m = targets[index++];
      const key = modelKey(m.providerID, m.modelID || m.id);
      let result;
      try {
        result = await probeOne(m);
      } catch (err) {
        result = probeError(err);
      }
      probe.results[key] = result;
      probe.done++;
      persistProbe();
    }
  }
  try {
    await Promise.all(Array.from({ length: Math.min(PROBE_CONCURRENCY, targets.length) }, worker));
  } finally {
    probe.finishedAt = new Date().toISOString();
    probeRunning = false;
    persistProbe();
    cache = null;
  }
}

const CATALOG_KEYS = ['models-dev:v4:catalog', 'models-dev:v3:catalog'];
let catalogCache = null;
let catalogCacheTime = 0;

// Read the models.dev catalog from opencode.db. Used as a fallback when the
// local API is unavailable and to supplement models found only in usage history.
function catalogMap() {
  if (catalogCache && Date.now() - catalogCacheTime < 60_000) return catalogCache;
  const map = new Map();
  try {
    const db = new DatabaseSync(DB_PATH, { readOnly: true });
    try {
      let row = null;
      for (const key of CATALOG_KEYS) {
        row = db.prepare('SELECT value FROM kv WHERE key=?').get(key);
        if (row) break;
      }
      if (!row) return map;
      const catalog = JSON.parse(JSON.parse(row.value).body);
      for (const [providerID, provider] of Object.entries(catalog)) {
        for (const [id, m] of Object.entries(provider.models || {})) {
          const text = m.cost && m.cost.text;
          map.set(modelKey(providerID, id), {
            id,
            modelID: id,
            providerID,
            name: m.name || id,
            type: m.type || 'chat',
            status: m.status || 'active',
            enabled: true,
            cost: [{
              input: (text && text.input && text.input.price) || 0,
              output: (text && text.output && text.output.price) || 0,
              cache: {
                read: (text && text.input && text.input.cache && text.input.cache.read) || 0,
                write: 0,
              },
            }],
            limit: {
              context: (m.limit && m.limit.context) || 0,
              output: (m.limit && m.limit.output) || 0,
            },
            time: { released: m.release_date ? Date.parse(m.release_date) : null },
          });
        }
      }
    } finally {
      db.close();
    }
    catalogCache = map;
    catalogCacheTime = Date.now();
    return map;
  } catch {
    return map;
  }
}

function catalogModels() {
  return [...catalogMap().values()].filter(m => m.status === 'active');
}

async function loadModels() {
  try {
    const models = await apiGet('/api/model');
    if (Array.isArray(models) && models.length) return { models, source: 'api' };
  } catch {
    /* Fall back to the local cache. */
  }
  return { models: catalogModels(), source: 'cache-locale' };
}

// Models no longer returned by the API but listed in included.json.
async function loadAllModels() {
  const loaded = await loadModels();
  const models = [...loaded.models];
  const keys = new Set(models.map(m => modelKey(m.providerID, m.modelID || m.id)));
  const catalog = catalogMap();
  let added = 0;
  for (const inc of loadIncluded()) {
    if (!inc || !inc.providerID || !inc.id) continue;
    const key = modelKey(inc.providerID, inc.id);
    if (keys.has(key)) continue;
    const meta = catalog.get(key);
    if (!meta) {
      console.warn(`included.json: ${key} not found in the models.dev catalog; ignored`);
      continue;
    }
    models.push({ ...meta, id: inc.id, modelID: inc.id, name: inc.name || meta.name, enabled: true });
    keys.add(key);
    added++;
  }
  return { models, source: added ? `${loaded.source}+included` : loaded.source };
}

function modelsSourceLabel(source) {
  if (source === 'api') return 'local OpenCode API (/api/model)';
  if (source === 'cache-locale') return 'models.dev catalog cache (opencode.db)';
  if (source === 'api+included') return 'local OpenCode API + included.json';
  if (source === 'cache-locale+included') return 'models.dev catalog cache + included.json';
  return source;
}

async function loadProviders() {
  try {
    const providers = await apiGet('/api/provider');
    return Array.isArray(providers) ? providers : [];
  } catch {
    return [];
  }
}

async function loadLimits() {
  try {
    const info = await apiGet('/api/experimental/usage/limits');
    return info || null;
  } catch {
    return null;
  }
}

/* ----------------------------------------------------------------- UTILS */

function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function modelKey(providerID, id) {
  return (providerID || '?') + '/' + (id || '?');
}

function priceOf(m) {
  const tier = Array.isArray(m.cost) ? m.cost[0] : (m.cost && m.cost.text);
  if (!tier) return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const cache = tier.cache || {};
  const write = cache.write && typeof cache.write === 'object' ? (cache.write['30m'] ?? cache.write['5m'] ?? 0) : cache.write;
  const input = tier.input && typeof tier.input === 'object' ? tier.input.price : tier.input;
  const output = tier.output && typeof tier.output === 'object' ? tier.output.price : tier.output;
  return {
    input: num(input),
    output: num(output),
    cacheRead: num(cache.read),
    cacheWrite: num(write),
  };
}

function tokensOf(info) {
  const t = (info && info.tokens) || {};
  const c = t.cache || {};
  return {
    input: num(t.input),
    output: num(t.output),
    reasoning: num(t.reasoning),
    cacheRead: num(c.read),
    cacheWrite: num(c.write),
  };
}

function emptyTokens() {
  return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
}

function addTokens(target, t) {
  for (const k of Object.keys(t)) target[k] += t[k];
  return target;
}

function tokenTotal(t) {
  return t.input + t.output + t.reasoning + t.cacheRead + t.cacheWrite;
}

function shortModel(info) {
  if (!info) return { id: '?', providerID: '?' };
  return {
    id: info.modelID || info.id || '?',
    providerID: info.providerID || '?',
    variant: info.variant || null,
  };
}

/* ----------------------------------------------------------------- USAGE */

function collectUsage() {
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  try {
    const events = db.prepare(
      "SELECT data, created FROM event WHERE type IN ('message.updated.1','session.updated.1','session.created.1') ORDER BY created"
    ).all();

    const messages = new Map();
    const sessions = new Map();

    for (const row of events) {
      let parsed;
      try { parsed = JSON.parse(row.data); } catch { continue; }
      const info = parsed.info || {};
      if (info.role === 'assistant' && info.tokens) {
        const prev = messages.get(info.id);
        if (!prev || (info.time && info.time.completed) || row.created >= prev.created) {
          messages.set(info.id, { ...info, created: row.created });
        }
      } else if (parsed.sessionID && info.tokens) {
        sessions.set(parsed.sessionID, { ...sessions.get(parsed.sessionID), ...info, sessionID: parsed.sessionID, created: row.created });
      } else if (parsed.sessionID && info.id) {
        sessions.set(parsed.sessionID, { ...sessions.get(parsed.sessionID), ...info, sessionID: parsed.sessionID, created: row.created });
      }
    }

    // Sessions and V2 messages not yet present in the event log.
    const v2Sessions = db.prepare('SELECT * FROM session_v2').all();
    for (const s of v2Sessions) {
      let model = null;
      try { model = s.model ? JSON.parse(s.model) : null; } catch { /* ignore */ }
      sessions.set(s.id, {
        ...sessions.get(s.id),
        id: s.id,
        sessionID: s.id,
        title: s.title,
        model,
        cost: s.cost,
        tokens: {
          input: s.tokens_input, output: s.tokens_output, reasoning: s.tokens_reasoning,
          cache: { read: s.tokens_cache_read, write: s.tokens_cache_write },
        },
        time: { created: s.time_created, updated: s.time_updated },
        created: s.time_created,
      });
    }

    const v2Messages = db.prepare("SELECT id, session_id, time_created, data FROM session_message WHERE type='assistant'").all();
    for (const row of v2Messages) {
      let info;
      try { info = JSON.parse(row.data); } catch { continue; }
      if (!info.tokens) continue;
      if (messages.has(info.id)) continue;
      messages.set(info.id, {
        ...info,
        sessionID: row.session_id,
        modelID: (info.model && (info.model.id || info.model.modelID)) || info.modelID,
        providerID: (info.model && info.model.providerID) || info.providerID,
        created: row.time_created,
      });
    }

    const totals = emptyTokens();
    const perModel = new Map();
    const perDay = new Map();
    const sessionCounts = new Map();

    for (const info of messages.values()) {
      const t = tokensOf(info);
      addTokens(totals, t);
      const m = shortModel(info);
      const key = modelKey(m.providerID, m.id);
      if (!perModel.has(key)) {
        perModel.set(key, { providerID: m.providerID, modelID: m.id, messages: 0, sessions: 0, cost: 0, ...emptyTokens() });
      }
      const entry = perModel.get(key);
      entry.messages++;
      addTokens(entry, t);
      entry.cost += num(info.cost);
      totals.cost += num(info.cost);

      const day = new Date(info.time && info.time.created ? info.time.created : info.created).toISOString().slice(0, 10);
      if (!perDay.has(day)) perDay.set(day, { date: day, messages: 0, ...emptyTokens() });
      const d = perDay.get(day);
      d.messages++;
      addTokens(d, t);
      sessionCounts.set(info.sessionID, (sessionCounts.get(info.sessionID) || 0) + 1);
    }

    for (const s of sessions.values()) {
      const t = tokensOf(s);
      if (tokenTotal(t) === 0) continue;
      const m = shortModel(s.model);
      const entry = perModel.get(modelKey(m.providerID, m.id));
      if (entry) entry.sessions++;
    }

    // Most recent session with activity: estimated context usage.
    const active = [...sessions.values()]
      .filter(s => s.time && (s.time.updated || s.time.created))
      .sort((a, b) => (b.time.updated || b.time.created) - (a.time.updated || a.time.created))[0];

    let current = null;
    if (active) {
      const msgs = [...messages.values()]
        .filter(m => m.sessionID === active.sessionID || m.session_id === active.sessionID)
        .sort((a, b) => (b.time && b.time.created ? b.time.created : b.created) - (a.time && a.time.created ? a.time.created : a.created));
      const last = msgs[0];
      const t = tokensOf(last);
      const m = shortModel(active.model || (last && last.model));
      current = {
        sessionID: active.sessionID,
        title: active.title || 'Sessione corrente',
        model: modelKey(m.providerID, m.id),
        used: t.input + t.cacheRead + t.output + t.reasoning,
        lastTokens: t,
        time: active.time.updated || active.time.created,
      };
    }

    return {
      totals,
      perModel: [...perModel.values()].sort((a, b) => tokenTotal(b) - tokenTotal(a)),
      perDay: [...perDay.values()].sort((a, b) => a.date.localeCompare(b.date)),
      sessionsWithActivity: sessionCounts.size,
      messageCount: messages.size,
      current,
    };
  } finally {
    db.close();
  }
}

/* -------------------------------------------------------------- AGGREGATE */

async function buildDashboard() {
  const [{ models, source }, providers, limits] = await Promise.all([
    loadAllModels(), loadProviders(), loadLimits(),
  ]);
  const usage = collectUsage();

  const modelByKey = new Map();
  for (const m of models) modelByKey.set(modelKey(m.providerID, m.modelID || m.id), m);

  const providerNames = new Map(providers.map(p => [p.id, p.name]));
  const historical = new Map(usage.perModel.map(u => [modelKey(u.providerID, u.modelID), u]));
  const enriched = models.map(m => {
    const price = priceOf(m);
    const key = modelKey(m.providerID, m.modelID || m.id);
    const used = historical.get(key);
    const retired = isRetired(m.providerID, m.modelID || m.id);
    const probed = probe.results[key] || null;
    const historicalTokens = used ? {
      input: used.input, output: used.output, reasoning: used.reasoning,
      cacheRead: used.cacheRead, cacheWrite: used.cacheWrite, total: tokenTotal(used),
    } : null;
    return {
      id: m.modelID || m.id,
      providerID: m.providerID,
      providerName: providerNames.get(m.providerID) || m.providerID,
      name: m.name || m.id,
      type: m.type || 'chat',
      status: m.status || 'active',
      enabled: m.enabled !== false && !retired,
      retired,
      free: price.input === 0 && price.output === 0,
      price,
      context: num(m.limit && m.limit.context),
      outputLimit: num(m.limit && m.limit.output),
      released: m.time && m.time.released ? new Date(m.time.released).toISOString().slice(0, 10) : null,
      historicalTokens,
      tokens: retired ? null : (historicalTokens || (probed ? probed.tokens : null)),
      tokenSource: retired ? 'retired' : historicalTokens ? 'history' : probed ? 'probe' : null,
      probe: probed,
      messages: used ? used.messages : 0,
      sessions: used ? used.sessions : 0,
      cost: used ? used.cost : 0,
    };
  }).sort((a, b) => (b.tokens ? b.tokens.total : 0) - (a.tokens ? a.tokens.total : 0) || a.name.localeCompare(b.name));

  const catalog = catalogMap();
  const unknownUsage = usage.perModel
    .filter(u => !modelByKey.has(modelKey(u.providerID, u.modelID)))
    .map(u => {
      const meta = catalog.get(modelKey(u.providerID, u.modelID)) || null;
      const price = meta ? priceOf(meta) : null;
      const retired = isRetired(u.providerID, u.modelID);
      return {
        id: u.modelID,
        providerID: u.providerID,
        providerName: providerNames.get(u.providerID) || u.providerID,
        name: meta ? meta.name : u.modelID,
        status: meta ? meta.status : null,
        free: price ? price.input === 0 && price.output === 0 : null,
        price,
        context: meta && meta.limit ? meta.limit.context : 0,
        outputLimit: meta && meta.limit ? meta.limit.output : 0,
        historicalTokens: { input: u.input, output: u.output, reasoning: u.reasoning, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, total: tokenTotal(u) },
        tokens: retired ? null : { input: u.input, output: u.output, reasoning: u.reasoning, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, total: tokenTotal(u) },
        tokenSource: retired ? 'retired' : 'history',
        probe: probe.results[modelKey(u.providerID, u.modelID)] || null,
        messages: u.messages,
        sessions: u.sessions,
        cost: u.cost,
        retired,
      };
    });
  const allModels = enriched.concat(unknownUsage);
  const activeModels = enriched.filter(m => !m.retired);
  const freeModels = activeModels.filter(m => m.free);
  const probeResults = Object.values(probe.results);
  const probeTotals = emptyTokens();
  for (const r of probeResults) addTokens(probeTotals, r.tokens || {});
  const probeTokens = tokenTotal(probeTotals);
  const probeOk = probeResults.filter(r => r.status === 'ok').length;
  const probeErrors = probeResults.filter(r => r.status === 'error').length;
  const probeQuota = probeResults.some(r => r.quota);
  const probeCredits = probeResults.some(r => r.credits);
  const historicalTotal = tokenTotal(usage.totals);
  const tokenSource = 'local event history';

  let current = null;
  if (usage.current) {
    const m = modelByKey.get(usage.current.model) || enriched.find(x => modelKey(x.providerID, x.id) === usage.current.model);
    const context = m ? (m.context || (m.limit && m.limit.context) || 0) : 0;
    current = {
      ...usage.current,
      providerName: m ? m.providerName : usage.current.model.split('/')[0],
      modelName: m ? m.name : usage.current.model,
      context,
      remaining: Math.max(0, context - usage.current.used),
      pct: context ? Math.min(100, Math.round((usage.current.used / context) * 100)) : null,
    };
  }

  const providerSummary = providers.map(p => {
    const pm = activeModels.filter(m => m.providerID === p.id);
    return {
      id: p.id,
      name: p.name,
      activation: p.activation,
      models: pm.length,
      free: pm.filter(m => m.free).length,
    };
  });

  return {
    generatedAt: new Date().toISOString(),
    source: {
      models: modelsSourceLabel(source),
      usage: 'local event log + sessions (opencode.db)',
      probe: 'minimal live generation (/api/session/:id/generate)',
      apiUrl: API_BASE,
      limits: limits ? 'OpenCode Console' : 'not available (no OpenCode Console budget connected)',
    },
    summary: {
      models: activeModels.length,
      retiredModels: enriched.filter(m => m.retired).length,
      freeModels: freeModels.length,
      usedModels: activeModels.filter(m => m.tokens && m.tokens.total > 0).length,
      providers: providerSummary.length,
      sessions: usage.sessionsWithActivity,
      messages: usage.messageCount,
      tokens: { ...usage.totals, total: historicalTotal, source: tokenSource },
      cost: usage.cost || 0,
      freeShare: activeModels.length ? Math.round((freeModels.length / activeModels.length) * 100) : 0,
      current,
      limits: limits ? { budgets: Array.isArray(limits.budgets) ? limits.budgets.length : 0, go: limits.go || null } : null,
      probe: {
        running: probeRunning,
        startedAt: probe.startedAt,
        finishedAt: probe.finishedAt,
        total: probe.total,
        done: probe.done,
        ok: probeOk,
        errors: probeErrors,
        quota: probeQuota,
        credits: probeCredits,
        tokens: probeTokens,
      },
    },
    providers: providerSummary,
    models: allModels,
    usage: {
      perDay: usage.perDay,
      activeDays: usage.perDay.length,
    },
  };
}

async function getDashboard(force) {
  const now = Date.now();
  if (!force && cache && now - cacheTime < CACHE_MS) return cache;
  if (pending) return pending;
  pending = buildDashboard()
    .then(data => {
      cache = data;
      cacheTime = Date.now();
      return data;
    })
    .finally(() => { pending = null; });
  return pending;
}

/* ---------------------------------------------------------------- SERVER */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function serveStatic(res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : decodeURIComponent(urlPath.replace(/^\/+/, ''));
  const file = path.resolve(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR + path.sep) && file !== path.join(PUBLIC_DIR, 'index.html')) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (url.pathname === '/api/probe/status') {
    const results = Object.values(probe.results);
    const totals = emptyTokens();
    for (const r of results) addTokens(totals, r.tokens || {});
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      running: probeRunning,
      ...probe,
      ok: results.filter(r => r.status === 'ok').length,
      errors: results.filter(r => r.status === 'error').length,
      quota: results.some(r => r.quota),
      credits: results.some(r => r.credits),
      tokens: tokenTotal(totals),
    }));
    return;
  }

  if (url.pathname === '/api/probe/start' && req.method === 'POST') {
    if (probeRunning) {
      res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Probe already running' }));
      return;
    }
    try {
      const { models } = await loadAllModels();
      runProbe(models).catch(err => console.error('Model probe:', err));
      res.writeHead(202, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ started: true, total: probe.total }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  if (url.pathname === '/api/probe/reset' && req.method === 'POST') {
    probe = emptyProbe();
    persistProbe();
    cache = null;
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ reset: true }));
    return;
  }

  if (url.pathname === '/api/dashboard') {
    try {
      const data = await getDashboard(url.searchParams.has('refresh'));
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(data));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }
  serveStatic(res, url.pathname);
});

async function snapshot() {
  const data = await buildDashboard();
  const out = path.join(PUBLIC_DIR, 'data.json');
  fs.writeFileSync(out, JSON.stringify(data, null, 2));
  console.log(`Snapshot written: ${out} (${data.models.length} models, ${data.summary.freeModels} free)`);
}

if (process.argv.includes('--snapshot')) {
  snapshot().catch(err => { console.error(err); process.exitCode = 1; });
} else {
  server.listen(PORT, HOST, () => {
    console.log(`OpenCode dashboard: http://${HOST}:${PORT}`);
    console.log(`Database: ${DB_PATH}`);
  });
}
