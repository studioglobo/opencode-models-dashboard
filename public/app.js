'use strict';

const state = { data: null, loading: false };

const $ = (id) => document.getElementById(id);
const nf = new Intl.NumberFormat('en-US');
const cf = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });

const fmt = (n) => nf.format(n || 0);
const fmtCompact = (n) => cf.format(n || 0);

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function priceText(m) {
  if (!m.price) return '—';
  if (m.free) return '$0 / 1M';
  return `$${m.price.input} / $${m.price.output} / 1M`;
}

async function loadData(force) {
  if (state.loading) return;
  state.loading = true;
  $('refresh').disabled = true;
  $('error').hidden = true;
  try {
    let res = await fetch('/api/dashboard' + (force ? '?refresh=1' : ''), { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    state.data = await res.json();
  } catch (err) {
    // Static mode: snapshot generated with `npm run snapshot`.
    try {
      const res = await fetch('data.json', { cache: 'no-store' });
      if (!res.ok) throw new Error('snapshot unavailable');
      state.data = await res.json();
    } catch {
      $('error').hidden = false;
      $('error').textContent = `Could not load data: ${err.message}. Start the server with "npm start" or generate a snapshot with "npm run snapshot".`;
      state.loading = false;
      $('refresh').disabled = false;
      return;
    }
  }
  state.loading = false;
  $('refresh').disabled = false;
  render();
}

function renderKpis(d) {
  const s = d.summary;
  $('kpi-models').textContent = fmt(s.models);
  $('kpi-models-foot').textContent = `${s.providers} providers · ${fmt(s.usedModels)} used · ${fmt(s.retiredModels)} retired`;
  $('kpi-free').textContent = fmt(s.freeModels);
  const extraFree = d.models.filter(m => !m.retired && m.free && m.enabled === undefined).length;
  $('kpi-free-foot').textContent = `${s.freeShare}% of catalog · ${fmt(s.sessions)} sessions${extraFree ? ` · ${fmt(extraFree)} history only` : ''}`;
  $('kpi-tokens').textContent = fmtCompact(s.tokens.total);
  $('kpi-tokens-foot').textContent =
    `event history · ${fmtCompact(s.tokens.cacheRead)} cached · live probes ${fmtCompact(s.probe.tokens)}`;

  const c = s.current;
  $('kpi-context').textContent = c && c.context ? fmtCompact(c.remaining) : '—';
  $('kpi-context-foot').textContent = c
    ? `${c.modelName} · ${c.pct === null ? 'n/a' : c.pct + '%'} used`
    : 'no active session';

  $('updated').textContent = `Updated ${new Date(d.generatedAt).toLocaleTimeString('en-US')}`;
  $('sources').textContent = `Model source: ${d.source.models} · Usage source: ${d.source.usage} · Estimated cost: $${s.cost.toFixed(2)}`;

  const notice = $('notice');
  const notes = [];
  if (s.probe.quota) notes.push('OpenCode reports “Free usage limit reached”: the account free quota is exhausted, so probes for opencode/* models are rejected. This is not a per-model limit.');
  if (s.probe.credits) notes.push('Some probes were rejected because of insufficient OpenRouter credits (“requires more credits”). This is separate from OpenCode free usage.');
  if (!s.limits) notes.push('OpenCode Console budgets are not connected. “Context limit” is the model capacity, not a quota; “Tokens used” is historical usage. These values should not be added together.');
  if (s.retiredModels) notes.push(`${s.retiredModels} retired models are shown but excluded from active totals.`);
  if (c && c.context) notes.push(`Estimated context remaining for session “${c.title}”, based on its latest message.`);
  notice.hidden = notes.length === 0;
  notice.textContent = notes.join(' ');
}

function niceStep(max, count) {
  const raw = max / count;
  const mag = Math.pow(10, Math.floor(Math.log10(Math.max(raw, 1))));
  const norm = raw / mag;
  const mult = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10;
  return mult * mag;
}

function renderChart(d) {
  const host = $('chart');
  host.replaceChildren();
  const rows = d.usage.perDay.slice(-14);
  if (!rows.length) {
    host.appendChild(el('div', 'chart-empty', 'No usage recorded'));
    return;
  }
  const values = rows.map(tokenSum);
  const step = niceStep(Math.max(...values, 1), 4);
  const axisMax = Math.max(step, Math.ceil(Math.max(...values) / step) * step);
  const ticks = [];
  for (let v = 0; v <= axisMax + step / 2; v += step) ticks.push(v);
  const descending = [...ticks].reverse();

  const wrap = el('div', 'chart-wrap');
  const axis = el('div', 'chart-axis');
  for (const t of descending) axis.appendChild(el('span', '', fmtCompact(t)));

  const plot = el('div', 'chart-plot');
  const grid = el('div', 'chart-grid');
  for (const t of descending) grid.appendChild(el('div', 'chart-grid-line'));
  const bars = el('div', 'chart-bars');
  const labels = el('div', 'chart-labels');

  rows.forEach((r, i) => {
    const col = el('div', 'chart-col');
    col.title = `${r.date}: ${fmt(values[i])} tokens (${fmt(r.messages)} messages)`;
    const bar = el('div', 'chart-bar');
    bar.style.height = Math.max(2, Math.round((values[i] / axisMax) * 100)) + '%';
    col.appendChild(bar);
    bars.appendChild(col);
    labels.appendChild(el('div', 'chart-label', r.date.slice(5).replace('-', '/')));
  });

  plot.append(grid, bars, labels);
  wrap.append(axis, plot);
  host.appendChild(wrap);
}

function tokenSum(t) {
  return (t.input || 0) + (t.output || 0) + (t.reasoning || 0) + (t.cacheRead || 0) + (t.cacheWrite || 0);
}

function renderTop(d) {
  const host = $('top-models');
  host.replaceChildren();
  const rows = d.models.filter(m => !m.retired && m.tokens && m.tokens.total > 0).slice(0, 5);
  if (!rows.length) {
    host.appendChild(el('div', 'empty', 'No usage recorded'));
    return;
  }
  const max = rows[0].tokens.total || 1;
  for (const m of rows) {
    const row = el('div', 'top-row');
    row.appendChild(el('div', 'top-name', m.name));
    row.appendChild(el('div', 'top-value', `${fmtCompact(m.tokens.total)} · ${m.tokenSource === 'probe' ? 'live probe' : fmt(m.messages) + ' msgs (history)'}`));
    const track = el('div', 'top-track');
    const fill = el('div', 'top-fill');
    fill.style.width = Math.max(2, Math.round((m.tokens.total / max) * 100)) + '%';
    track.appendChild(fill);
    row.appendChild(track);
    host.appendChild(row);
  }
}

const modelRank = (m) => (m.retired ? 0 : m.free ? 2 : 1);
const byTokens = (a, b) => (b.tokens ? b.tokens.total : 0) - (a.tokens ? a.tokens.total : 0);
const byName = (a, b) => a.name.localeCompare(b.name);

// Free models stay at the top and retired models at the bottom; the selected
// sort order only affects models within each group.
const grouped = (cmp) => (a, b) => modelRank(b) - modelRank(a) || cmp(a, b) || byName(a, b);

const sorters = {
  free: grouped((a, b) => byTokens(a, b) || byName(a, b)),
  tokens: grouped(byTokens),
  name: grouped(byName),
  context: grouped((a, b) => b.context - a.context),
  price: grouped((a, b) => (a.price ? a.price.input + a.price.output : 0) - (b.price ? b.price.input + b.price.output : 0)),
};

function renderTable(d) {
  const body = $('models-body');
  body.replaceChildren();

  const providers = [...new Set(d.models.map(m => m.providerID))].sort();
  const select = $('provider');
  const current = select.value;
  const all = el('option', '', 'All providers');
  all.value = '';
  select.replaceChildren(all);
  for (const p of providers) {
    const option = el('option', '', p);
    option.value = p;
    select.appendChild(option);
  }
  select.value = providers.includes(current) ? current : '';

  const q = $('search').value.trim().toLocaleLowerCase('en');
  const provider = select.value;
  const onlyFree = $('free-only').checked;
  const sort = sorters[$('sort').value] || sorters.tokens;

  const filtered = d.models
    .filter(m => !q || (m.name + ' ' + m.id + ' ' + m.providerID).toLocaleLowerCase('en').includes(q))
    .filter(m => !provider || m.providerID === provider)
    .filter(m => !onlyFree || (m.free && !m.retired))
    .sort(sort);

  const maxTokens = Math.max(...d.models.map(m => (m.tokens && m.tokens.total) || 0), 1);

  for (const m of filtered) {
    const tr = el('tr');

    const nameCell = el('td');
    nameCell.appendChild(el('div', 'model-name', m.name));
    nameCell.appendChild(el('div', 'model-id', m.id));
    tr.appendChild(nameCell);

    tr.appendChild(el('td', 'provider', m.providerID));

    const costCell = el('td');
    const badge = m.retired ? ['badge-retired', 'retired']
      : m.free ? ['badge-free', 'free'] : ['badge-paid', 'paid'];
    costCell.appendChild(el('span', 'badge ' + badge[0], badge[1]));
    costCell.appendChild(el('div', 'model-id', priceText(m)));
    if (!m.retired && m.status === 'deprecated') {
      const dep = el('div', 'model-id', 'deprecated in catalog');
      dep.title = 'Status in models.dev: deprecated. This model is not retired from the dashboard and remains included in free totals.';
      costCell.appendChild(dep);
    }
    tr.appendChild(costCell);

    tr.appendChild(el('td', 'num', m.context ? fmt(m.context) : '0'));
    tr.appendChild(el('td', 'num', m.outputLimit ? fmt(m.outputLimit) : '—'));

    const tokCell = el('td', 'tok-cell');
    tokCell.appendChild(el('div', '', m.tokens ? fmt(m.tokens.total) : '0'));
    tokCell.appendChild(el('div', 'model-id', m.tokens ? (m.tokenSource === 'probe' ? 'live probe' : 'unverified history') : '—'));
    const track = el('div', 'tok-track');
    const fill = el('div', 'tok-fill');
    fill.style.width = m.tokens ? Math.max(1, Math.round((m.tokens.total / maxTokens) * 100)) + '%' : '0';
    track.appendChild(fill);
    tokCell.appendChild(track);
    tr.appendChild(tokCell);

    const probeCell = el('td');
    if (m.probe) {
      const quota = m.probe.quota;
      const credits = m.probe.credits;
      probeCell.appendChild(el('span',
        quota ? 'badge badge-probe-quota' : credits ? 'badge badge-probe-quota' : m.probe.status === 'ok' ? 'badge badge-probe-ok' : 'badge badge-probe-error',
        quota ? 'free limit' : credits ? 'insufficient credits' : m.probe.status === 'ok' ? 'OK' : 'error'));
      if (m.probe.error) {
        const err = el('div', 'probe-error', m.probe.error);
        err.title = m.probe.error;
        probeCell.appendChild(err);
      } else if (m.probe.status === 'ok') {
        probeCell.appendChild(el('div', 'model-id', `${fmtCompact(m.probe.tokens.total)} token`));
      }
    } else {
      probeCell.appendChild(el('span', 'empty', '—'));
    }
    tr.appendChild(probeCell);

    tr.appendChild(el('td', 'num', fmt(m.messages)));
    body.appendChild(tr);
  }

  $('table-subtitle').textContent = `${fmt(d.summary.models)} active models · ${fmt(d.summary.freeModels)} free · ${fmt(d.summary.retiredModels)} retired · usage: ${d.summary.tokens.source}`;
  $('table-foot').textContent = `Showing ${fmt(filtered.length)} of ${fmt(d.models.length)} models`;
}

function render() {
  if (!state.data) return;
  renderKpis(state.data);
  renderChart(state.data);
  renderTop(state.data);
  renderTable(state.data);
}

for (const id of ['search', 'provider', 'free-only', 'sort']) {
  $(id).addEventListener('input', () => { if (state.data) renderTable(state.data); });
}
$('refresh').addEventListener('click', () => loadData(true));

let probeTimer = null;

function showProbeStatus(status) {
  const box = $('probe-progress');
  box.hidden = !status.running && !status.total;
  $('probe-progress-label').textContent = status.running
    ? `Live probe in progress: ${status.done}/${status.total} models…`
    : `Last probe: ${status.done}/${status.total} models · ${status.ok} OK · ${status.errors} errors${status.quota ? ' · OpenCode free quota exhausted' : ''}${status.credits ? ' · insufficient OpenRouter credits' : ''}`;
  $('probe-progress-fill').style.width = status.total ? Math.round((status.done / status.total) * 100) + '%' : '0';
  $('probe').disabled = status.running;
}

async function pollProbe() {
  try {
    const res = await fetch('/api/probe/status', { cache: 'no-store' });
    const status = await res.json();
    showProbeStatus(status);
    if (!status.running && probeTimer) {
      clearInterval(probeTimer);
      probeTimer = null;
      loadData(true);
    }
  } catch {
    if (probeTimer) { clearInterval(probeTimer); probeTimer = null; }
  }
}

$('probe').addEventListener('click', async () => {
  const ok = window.confirm('A minimal request ("Reply only with OK.") will be sent to every active free model, without tools. This uses free-model quota and may be rejected if the quota is exhausted. Continue?');
  if (!ok) return;
  try {
    const res = await fetch('/api/probe/start', { method: 'POST' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    showProbeStatus({ running: true, done: 0, total: 0, ok: 0, errors: 0, quota: false });
    if (probeTimer) clearInterval(probeTimer);
    probeTimer = setInterval(pollProbe, 1500);
  } catch (err) {
    $('error').hidden = false;
    $('error').textContent = `Could not start probe: ${err.message}. Probing requires the local server (npm start).`;
  }
});

setInterval(() => loadData(false), 60_000);
loadData(false);
fetch('/api/probe/status').then(r => r.json()).then(showProbeStatus).catch(() => {});
