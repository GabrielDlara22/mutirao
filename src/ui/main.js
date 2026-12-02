// Painel do Mutirão: mapa do cluster, terminal kubectl, manifesto YAML, métricas, eventos e cenários guiados.
import { Cluster, TICK } from '../sim/cluster.js';
import { run, isUserError, podStatus } from '../sim/kubectl.js';
import { fmtCpu, fmtMem } from '../sim/util.js';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const BASE_YAML = `# O app "loja": 3 réplicas atrás de um Service.
# Edite e clique em "kubectl apply" (ou digite no terminal).
apiVersion: apps/v1
kind: Deployment
metadata:
  name: loja
  labels:
    app: loja
spec:
  replicas: 3
  selector:
    matchLabels:
      app: loja
  strategy:
    type: RollingUpdate        # troque para Recreate e veja a diferença
    rollingUpdate:
      maxSurge: 1              # quantos pods a MAIS durante o update
      maxUnavailable: 0        # quantos pods a MENOS (0 = sem queda)
  template:
    metadata:
      labels:
        app: loja
    spec:
      containers:
        - name: loja
          image: loja:v1       # tente loja:v2… ou loja:v3-bug 😈
          resources:
            requests:
              cpu: 250m
              memory: 256Mi
---
apiVersion: v1
kind: Service
metadata:
  name: loja
spec:
  selector:
    app: loja
  ports:
    - port: 80
`;

// ---------------------------------------------------------------- estado
let cluster;
let speed = 1;
let paused = false;
let waiters = [];
let scenarioToken = 0;
const hues = new Map();
const HUE_SEQ = [195, 268, 140, 32, 325, 90, 230];

function newCluster() {
  cluster = new Cluster({ seed: 7, nodes: 3, nodeCpu: '2', nodeMem: '4Gi' });
  hues.clear();
  for (const w of waiters) w.reject(new Error('reset'));
  waiters = [];
}

function hueOf(image) {
  if (!hues.has(image)) hues.set(image, HUE_SEQ[hues.size % HUE_SEQ.length]);
  return hues.get(image);
}

// ---------------------------------------------------------------- terminal
const out = $('#out');
const cmdInput = $('#cmd');
const history = [];
let histIdx = 0;
const files = () => ({ 'manifesto.yaml': $('#yaml').value });

function print(html) {
  out.insertAdjacentHTML('beforeend', html + '\n');
  while (out.childNodes.length > 1500) out.firstChild.remove();
  out.scrollTop = out.scrollHeight;
}

function exec(line, { silent = false } = {}) {
  line = line.trim();
  if (!line) return '';
  if (!silent) print(`<span class="cmd">$ ${esc(line)}</span>`);
  if (line === 'clear' || line === 'limpar') { out.innerHTML = ''; return ''; }
  try {
    const res = run(cluster, line, { files: files() });
    if (res && !silent) print(esc(res));
    render(true);
    return res;
  } catch (e) {
    if (!isUserError(e)) console.error(e);
    print(`<span class="err">${esc(e.message)}</span>`);
    return null;
  }
}

$('#prompt').addEventListener('submit', (e) => {
  e.preventDefault();
  const line = cmdInput.value;
  if (line.trim()) { history.push(line); histIdx = history.length; }
  cmdInput.value = '';
  exec(line);
});
cmdInput.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowUp' && histIdx > 0) { cmdInput.value = history[--histIdx]; e.preventDefault(); }
  else if (e.key === 'ArrowDown') { histIdx = Math.min(history.length, histIdx + 1); cmdInput.value = history[histIdx] ?? ''; e.preventDefault(); }
  else if (e.key === 'l' && e.ctrlKey) { out.innerHTML = ''; e.preventDefault(); }
});

/** Digita o comando no terminal, letra por letra, e executa (usado pelos cenários). */
async function type(line, token) {
  showTab('term');
  cmdInput.value = '';
  for (const ch of line) {
    if (token !== scenarioToken) throw new Error('cancelado');
    cmdInput.value += ch;
    await new Promise((r) => setTimeout(r, 14));
  }
  await new Promise((r) => setTimeout(r, 160));
  cmdInput.value = '';
  history.push(line); histIdx = history.length;
  return exec(line);
}

// ---------------------------------------------------------------- abas
function showTab(name) {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('on', t.dataset.tab === name));
  document.querySelectorAll('.tab-body').forEach((b) => { b.hidden = b.dataset.body !== name; });
  if (name === 'charts') drawCharts();
  if (name === 'events') renderEvents(true);
}
document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => showTab(t.dataset.tab)));

$('#yaml').value = BASE_YAML;
$('#yaml').addEventListener('keydown', (e) => {
  if (e.key === 'Tab') { e.preventDefault(); const t = e.target, s = t.selectionStart; t.setRangeText('  ', s, t.selectionEnd, 'end'); }
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); applyYaml(); }
});
function applyYaml() { showTab('term'); exec('kubectl apply -f manifesto.yaml'); }
$('#apply').addEventListener('click', applyYaml);

// ---------------------------------------------------------------- relógio
$('#pause').addEventListener('click', togglePause);
function togglePause() { paused = !paused; $('#pause').textContent = paused ? '▶' : '⏸'; }
document.querySelectorAll('#speed button').forEach((b) => b.addEventListener('click', () => {
  speed = Number(b.dataset.speed);
  document.querySelectorAll('#speed button').forEach((x) => x.classList.toggle('on', x === b));
}));
document.addEventListener('keydown', (e) => {
  if (e.key === ' ' && !/INPUT|TEXTAREA/.test(document.activeElement?.tagName)) { e.preventDefault(); togglePause(); }
});

const rpsInput = $('#rps');
rpsInput.addEventListener('input', () => { cluster.traffic.rps = Number(rpsInput.value); });
rpsInput.addEventListener('change', () => print(`<span class="dim"># tráfego ajustado para ${rpsInput.value} req/s</span>`));
$('#spike').addEventListener('click', () => exec('trafego pico 4 40'));

// ---------------------------------------------------------------- renderização
function kpi(label, value, cls = '') { return `<div class="kpi ${cls}"><span>${label}</span><b>${value}</b></div>`; }

function renderKpis() {
  const h = cluster.health();
  const hasTraffic = cluster.traffic.service && h.rps > 0;
  const avail = h.availability * 100;
  $('#kpis').innerHTML = [
    kpi('Disponibilidade', hasTraffic ? `${avail.toFixed(avail >= 99.95 || avail < 10 ? 0 : 1)}%` : '—', !hasTraffic ? '' : avail >= 99.5 ? 'good' : avail >= 90 ? 'warn' : 'bad'),
    kpi('Pods prontos', `${h.podsReady}/${h.pods}`, h.pods && h.podsReady === h.pods ? 'good' : h.pods ? 'warn' : ''),
    kpi('Nós', `${h.nodesReady}/${h.nodes}`, h.nodesReady === h.nodes ? 'good' : 'bad'),
    kpi('Req/s', hasTraffic ? h.rps : '—'),
    kpi('Latência', hasTraffic && h.latency ? `${h.latency} ms` : '—', !hasTraffic ? '' : h.latency < 80 ? 'good' : h.latency < 200 ? 'warn' : 'bad'),
  ].join('');
  const s = Math.floor(cluster.time / 1000);
  $('#simtime').textContent = `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  if (Number(rpsInput.value) !== cluster.traffic.rps) rpsInput.value = cluster.traffic.rps;
  const spiking = cluster.traffic.spike && cluster.time < cluster.traffic.spike.until;
  $('#rps-out').textContent = spiking ? `${cluster.traffic.rps * cluster.traffic.spike.factor} req/s 🔥` : `${cluster.traffic.rps} req/s`;
}

function chip(p) {
  const st = podStatus(cluster, p);
  const node = p.spec.nodeName && cluster.get('Node', p.spec.nodeName);
  let cls;
  if (cluster.isTerminating(p)) cls = 'st-term';
  else if (!p.spec.nodeName) cls = 'st-pending';
  else if (node && !node.status.ready) cls = 'st-lost';
  else if (/CrashLoop|Error/.test(st)) cls = 'st-crash';
  else if (p.status.ready) cls = 'st-ready' + ((p.sim.util ?? 0) > 0.95 ? ' hot' : '');
  else if (p.status.phase === 'Running') cls = 'st-starting';
  else cls = 'st-creating';
  const load = Math.min(1, p.sim.util ?? 0);
  const tip = `${p.metadata.name}\n${p.spec.image} · ${st}${p.status.restarts ? ` · ${p.status.restarts} restarts` : ''}${p.status.ready ? `\nCPU ${(load * 100).toFixed(0)}% · ${(p.sim.rps ?? 0).toFixed(0)} req/s` : ''}\n(clique para kubectl describe)`;
  return `<i class="chip ${cls}" style="--h:${hueOf(p.spec.image)};--load:${load.toFixed(2)}" data-pod="${esc(p.metadata.name)}" title="${esc(tip)}">${p.status.restarts ? `<b class="r">${p.status.restarts}</b>` : ''}</i>`;
}

function bar(label, used, cap, fmt) {
  const pct = cap ? Math.min(100, (used / cap) * 100) : 0;
  return `<div class="bar"><span>${label}</span><div class="track"><i class="${pct > 85 ? 'hot' : ''}" style="width:${pct}%"></i></div><span>${fmt(used)}/${fmt(cap)}</span></div>`;
}

function renderNodes() {
  const pods = cluster.list('Pod').sort((a, b) => a.metadata.createdAt - b.metadata.createdAt || a.metadata.name.localeCompare(b.metadata.name));
  const html = cluster.list('Node').map((n) => {
    const name = n.metadata.name;
    const a = cluster.allocated(name);
    const mine = pods.filter((p) => p.spec.nodeName === name);
    const pill = n.sim.down ? (n.status.ready ? '<span class="pill warn">SEM SINAL…</span>' : '<span class="pill bad">NotReady</span>')
      : !n.status.ready ? '<span class="pill warn">voltando…</span>'
        : n.spec.unschedulable ? '<span class="pill warn">Cordoned</span>' : '<span class="pill ok">Ready</span>';
    return `<div class="node ${n.sim.down ? 'down' : ''} ${n.spec.unschedulable ? 'cordoned' : ''}" data-node="${name}">
      <div class="node-head"><strong>🖥️ ${name}</strong>${pill}</div>
      <div class="bars">${bar('CPU', a.cpu, n.status.capacity.cpu, fmtCpu)}${bar('MEM', a.memory, n.status.capacity.memory, fmtMem)}</div>
      <div class="pods">${mine.map(chip).join('')}</div>
      <div class="node-actions">
        ${n.sim.down ? `<button class="btn small" data-act="religar">🔌 religar</button>` : `<button class="btn small danger" data-act="derrubar">💥 derrubar</button>`}
        ${n.spec.unschedulable ? `<button class="btn small" data-act="uncordon">✅ uncordon</button>` : `<button class="btn small" data-act="drain">🧹 drain</button>`}
      </div>
    </div>`;
  }).join('') + `<button class="add-node" id="add-node">＋ adicionar nó<br><small>2 CPU · 4Gi</small></button>`;
  const pending = pods.filter((p) => !p.spec.nodeName);
  $('#nodes').innerHTML = html + `<div class="pending-row" style="grid-column:1/-1">${pending.length ? `⏳ ${pending.length} pod(s) Pending — sem nó com recursos livres: ${pending.map(chip).join('')}` : ''}</div>`;
}

$('#nodes').addEventListener('click', (e) => {
  const podEl = e.target.closest('[data-pod]');
  if (podEl) { showTab('term'); exec(`kubectl describe pod ${podEl.dataset.pod}`); return; }
  if (e.target.closest('#add-node')) { showTab('term'); exec('no adicionar 2 4Gi'); return; }
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const node = btn.closest('[data-node]').dataset.node;
  showTab('term');
  const act = btn.dataset.act;
  exec(act === 'derrubar' || act === 'religar' ? `caos ${act} ${node}` : `kubectl ${act} ${node}`);
});

function renderService() {
  const svcName = cluster.traffic.service;
  const svc = svcName && cluster.get('Service', svcName);
  if (!svc) { $('#service').innerHTML = '<span class="users">👥</span><span class="muted small">Nenhum Service ainda — aplique o manifesto para expor o app.</span>'; return; }
  const eps = cluster.podsOf(svc.spec.selector).filter((p) => p.status.ready && !cluster.isTerminating(p));
  const last = cluster.metrics[cluster.metrics.length - 1];
  const rps = last?.rps ?? 0;
  const errRate = last?.errorRate ?? 0;
  const dots = rps ? Math.min(9, 1 + Math.floor(rps / 80)) : 0;
  const dur = Math.max(0.5, 2.4 - rps / 400);
  const key = `${dots}|${errRate > 0.05}|${dur.toFixed(1)}`;
  const wire = $('#service .wire');
  if (!wire || wire.dataset.key !== key) {
    const d = Array.from({ length: dots }, (_, i) => `<i style="animation-duration:${dur}s;animation-delay:${(-i * dur / dots).toFixed(2)}s"></i>`).join('');
    $('#service').innerHTML = `<span class="users">👥</span><div class="wire ${errRate > 0.05 ? 'err' : ''}" data-key="${key}">${d}</div>
      <span class="svc">service/<b>${esc(svc.metadata.name)}</b>:${svc.spec.port}</span><span class="eps"></span>`;
  }
  $('#service .eps').innerHTML = `→ ${eps.length} endpoint${eps.length === 1 ? '' : 's'}${errRate > 0.005 ? ` · <span style="color:var(--red)">${(errRate * 100).toFixed(1)}% erros</span>` : ''}`;
}

let lastEventsLen = -1, lastEventsTime = -1;
function renderEvents(force = false) {
  if ($('[data-body="events"]').hidden && !force) return;
  const last = cluster.events[cluster.events.length - 1];
  if (!force && cluster.events.length === lastEventsLen && last?.lastTime === lastEventsTime) return;
  lastEventsLen = cluster.events.length; lastEventsTime = last?.lastTime;
  const fmt = (ms) => { const s = Math.floor(ms / 1000); return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
  $('#events').innerHTML = cluster.events.slice(-120).reverse().map((e) =>
    `<div class="ev ${e.type}"><time>${fmt(e.lastTime)}</time><div><b>${esc(e.reason)}</b> <span class="obj">${e.kind.toLowerCase()}/${esc(e.name)}</span>${e.count > 1 ? ` <span class="obj">(×${e.count})</span>` : ''}<br>${esc(e.message)}</div></div>`).join('') || '<p class="muted">Nenhum evento ainda.</p>';
}

// ---------------------------------------------------------------- gráficos
function setupCanvas(cv) {
  const dpr = window.devicePixelRatio || 1;
  const w = cv.clientWidth, h = cv.clientHeight;
  if (!w || !h) return null;
  if (cv.width !== Math.round(w * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  return { ctx, w, h };
}

function lineChart(id, series, { stack = false, yFmt = (v) => v } = {}) {
  const c = setupCanvas($(id));
  if (!c) return;
  const { ctx, w, h } = c;
  const pad = { l: 38, r: 8, t: 8, b: 16 };
  const n = Math.max(2, ...series.map((s) => s.data.length));
  const totals = stack ? series[0].data.map((_, i) => series.reduce((s, x) => s + (x.data[i] ?? 0), 0)) : null;
  const max = Math.max(1, ...(stack ? totals : series.flatMap((s) => s.data))) * 1.15;
  const X = (i) => pad.l + (i / (n - 1)) * (w - pad.l - pad.r);
  const Y = (v) => h - pad.b - (v / max) * (h - pad.t - pad.b);
  ctx.font = '10px ui-monospace, monospace';
  ctx.fillStyle = '#7d8fa6'; ctx.strokeStyle = '#ffffff10'; ctx.lineWidth = 1;
  for (let k = 0; k <= 3; k++) {
    const v = (max / 1.15) * (k / 3);
    ctx.beginPath(); ctx.moveTo(pad.l, Y(v)); ctx.lineTo(w - pad.r, Y(v)); ctx.stroke();
    ctx.fillText(yFmt(Math.round(v)), 2, Y(v) + 3);
  }
  ctx.fillText(`últimos ${n - 1}s`, w - pad.r - 64, h - 3);
  let base = new Array(n).fill(0);
  for (const s of series) {
    const top = s.data.map((v, i) => (stack ? base[i] : 0) + v);
    if (s.fill) {
      ctx.beginPath();
      top.forEach((v, i) => (i ? ctx.lineTo(X(i), Y(v)) : ctx.moveTo(X(i), Y(v))));
      for (let i = top.length - 1; i >= 0; i--) ctx.lineTo(X(i), Y(stack ? base[i] : 0));
      ctx.closePath(); ctx.fillStyle = s.fill; ctx.fill();
    }
    ctx.beginPath();
    top.forEach((v, i) => (i ? ctx.lineTo(X(i), Y(v)) : ctx.moveTo(X(i), Y(v))));
    ctx.strokeStyle = s.color; ctx.lineWidth = 2; if (s.dash) ctx.setLineDash([5, 4]); ctx.stroke(); ctx.setLineDash([]);
    if (stack) base = top;
  }
}

function drawCharts() {
  if ($('[data-body="charts"]').hidden) return;
  const m = cluster.metrics.slice(-120);
  lineChart('#c-rps', [
    { data: m.map((x) => x.ok), color: '#34d399', fill: '#34d39930' },
    { data: m.map((x) => x.errors), color: '#f87171', fill: '#f8717150' },
  ], { stack: true });
  lineChart('#c-lat', [{ data: m.map((x) => x.latency), color: '#fbbf24', fill: '#fbbf2420' }]);
  lineChart('#c-rep', [
    { data: m.map((x) => x.desired), color: '#818cf8', dash: true },
    { data: m.map((x) => x.ready), color: '#22d3ee', fill: '#22d3ee20' },
  ]);
}

function render() {
  renderKpis();
  renderService();
  renderNodes();
  renderEvents();
  drawCharts();
}

// ---------------------------------------------------------------- laço principal
let acc = 0, lastFrame = performance.now(), lastRender = 0;
function frame(now) {
  const dt = Math.min(250, now - lastFrame);
  lastFrame = now;
  if (!paused) {
    acc += dt * speed;
    let steps = 0;
    while (acc >= TICK && steps < 60) { cluster.tick(); acc -= TICK; steps++; checkWaiters(); }
    if (steps >= 60) acc = 0;
  }
  if (now - lastRender > 150) { render(); lastRender = now; }
  requestAnimationFrame(frame);
}

function checkWaiters() {
  if (!waiters.length) return;
  waiters = waiters.filter((w) => {
    if (w.cond(cluster) || cluster.time >= w.deadline) { w.resolve(cluster.time < w.deadline); return false; }
    return true;
  });
}
/** Espera em tempo SIMULADO (respeita pausa e velocidade). */
const waitFor = (cond, maxMs = 60000) => new Promise((resolve, reject) => waiters.push({ cond, deadline: cluster.time + maxMs, resolve, reject }));
const sleep = (ms) => { const t = cluster.time + ms; return waitFor((c) => c.time >= t, ms + 1); };

// ---------------------------------------------------------------- cenários guiados
const dep = () => cluster.get('Deployment', 'loja');
const rolloutDone = () => { const d = dep(); return d && d.status.complete && cluster.list('Pod').filter((p) => p.metadata.labels.app === 'loja').every((p) => !cluster.isTerminating(p)); };
const allReady = () => { const d = dep(); return d && d.status.readyReplicas === d.spec.replicas && d.status.updatedReady === d.spec.replicas && cluster.list('Pod').every((p) => p.status.ready); };

async function ensureApp(token) {
  if (dep() && cluster.get('Service', 'loja')) return;
  $('#yaml').value = BASE_YAML;
  await type('kubectl apply -f manifesto.yaml', token);
  await waitFor(allReady, 30000);
}
async function ensureTraffic(token, rps = 90) {
  if (cluster.traffic.rps >= rps * 0.6) return;
  await type(`trafego ${rps}`, token);
}

const say = (html) => { $('#narration').innerHTML = html; };

const SCENARIOS = [
  {
    id: 'deploy', title: '🚀 Deploy do zero', blurb: 'Cluster vazio → manifesto aplicado → scheduler distribui os pods.',
    async run(t) {
      newCluster(); out.innerHTML = ''; $('#yaml').value = BASE_YAML;
      say('Um cluster novinho: <b>3 nós</b>, nenhum app. Vamos aplicar o <code>manifesto.yaml</code> (aba ao lado).');
      await sleep(800);
      await type('kubectl apply -f manifesto.yaml', t);
      say('O <b>Deployment</b> criou um <b>ReplicaSet</b>, que criou 3 pods <i>Pending</i>. O <b>scheduler</b> pontua os nós (menos alocado + espalhar réplicas) e põe um pod em cada. O kubelet baixa a imagem (listrado) e espera a <i>readiness</i>.');
      await waitFor(allReady, 30000);
      await type('kubectl get pods -o wide', t);
      await type('trafego 90', t);
      say('Pronto: 3 réplicas, uma por nó, recebendo <b>90 req/s</b> pelo Service em round-robin. O brilho de cada pod é a carga de CPU dele.');
    },
  },
  {
    id: 'rolling', title: '🔄 Rolling update sem queda', blurb: 'loja:v1 → v2 trocando um pod por vez (maxSurge 1, maxUnavailable 0).',
    async run(t) {
      await ensureApp(t); await ensureTraffic(t);
      const next = dep().spec.template.image === 'loja:v2' ? 'loja:v1' : 'loja:v2';
      say(`Atualizando para <code>${next}</code>. Com <code>maxSurge: 1</code> e <code>maxUnavailable: 0</code>, o controller sobe 1 pod novo, espera ficar pronto, derruba 1 antigo… repare nas cores mudando e na disponibilidade <b>travada em 100%</b>.`);
      await type(`kubectl set image deployment/loja loja=${next}`, t);
      await sleep(1500);
      await type('kubectl get rs', t);
      await waitFor(rolloutDone, 60000);
      await type('kubectl rollout status deployment/loja', t);
      await type('kubectl rollout history deployment/loja', t);
      say('Rollout completo, zero requisições perdidas. O ReplicaSet antigo fica guardado com 0 réplicas — é ele que permite o <b>rollback</b>.');
    },
  },
  {
    id: 'bug', title: '🐛 Deploy quebrado + rollback', blurb: 'Uma versão que crasha. O rollout trava, o serviço não cai, e o undo salva.',
    async run(t) {
      await ensureApp(t); await ensureTraffic(t);
      say('Alguém subiu <code>loja:v3-bug</code> na sexta às 18h. 😬');
      await type('kubectl set image deployment/loja loja=loja:v3-bug', t);
      await waitFor(() => cluster.list('Pod').some((p) => p.status.restarts >= 2), 30000);
      say('O pod novo entra em <b>CrashLoopBackOff</b> (vermelho piscando, com contador de restarts e backoff exponencial). Como ele nunca fica <i>Ready</i>, o rollout <b>não avança</b> — os pods antigos continuam atendendo. Disponibilidade intacta.');
      await type('kubectl get pods', t);
      const bad = cluster.list('Pod').find((p) => cluster.isBroken(p.spec.image) && !cluster.isTerminating(p));
      if (bad) await type(`kubectl logs ${bad.metadata.name}`, t);
      await sleep(2000);
      say('Achamos o bug nos logs. Hora do <b>rollback</b>: o Deployment volta para o ReplicaSet anterior (que ainda existe).');
      await type('kubectl rollout undo deployment/loja', t);
      await waitFor(rolloutDone, 60000);
      await type('kubectl rollout history deployment/loja', t);
      say('De volta à versão boa. Em nenhum momento o usuário viu erro — é por isso que <code>maxUnavailable: 0</code> + readiness probe importam.');
    },
  },
  {
    id: 'node', title: '💥 Derrubar um nó', blurb: 'Um servidor morre. Heartbeat some, nó vira NotReady, pods são recriados.',
    async run(t) {
      await ensureApp(t); await ensureTraffic(t);
      const target = cluster.list('Node').filter((n) => !n.sim.down).sort((a, b) => cluster.allocated(b.metadata.name).pods - cluster.allocated(a.metadata.name).pods)[0];
      const name = target.metadata.name;
      say(`Vamos desligar o <b>${name}</b> na marra. Os pods dele continuam "existindo" na API, mas ninguém mais responde…`);
      await type(`caos derrubar ${name}`, t);
      await waitFor(() => !cluster.get('Node', name).status.ready, 10000);
      say(`O <b>node controller</b> parou de receber heartbeats: <b>${name} NotReady</b>. O Service tira os pods dele dos endpoints na hora (os outros nós seguram a carga). Após o timeout de despejo, os pods são apagados e o ReplicaSet recria tudo nos nós saudáveis.`);
      await type('kubectl get nodes', t);
      await waitFor(allReady, 40000);
      await type('kubectl get pods -o wide', t);
      say(`Autocura completa, sem intervenção humana. Clique em <b>🔌 religar</b> no ${name} para trazê-lo de volta (ele volta vazio — o Kubernetes não rebalanceia pods sozinho).`);
    },
  },
  {
    id: 'hpa', title: '📈 Black Friday (autoscaler)', blurb: 'Tráfego ×4. O HPA mede CPU e escala de 3 até 12 réplicas — e depois volta.',
    async run(t) {
      await ensureApp(t); await ensureTraffic(t);
      say('Ligando o <b>HorizontalPodAutoscaler</b>: alvo de 60% de CPU, entre 3 e 12 réplicas.');
      await type('kubectl autoscale deployment loja --cpu-percent=60 --min=3 --max=12', t);
      await sleep(1500);
      say('Agora a Black Friday: <b>tráfego ×4 por 40s</b>. Os pods ficam vermelhos de carga, a latência sobe e começam os erros… até o HPA reagir com <code>desejado = ⌈atual × uso/alvo⌉</code>.');
      await type('trafego pico 4 40', t);
      showTab('charts');
      await sleep(12000);
      showTab('term');
      await type('kubectl get hpa', t);
      await type('kubectl top pods', t);
      await waitFor(() => !(cluster.traffic.spike && cluster.time < cluster.traffic.spike.until), 60000);
      say('O pico passou. O HPA espera a <b>janela de estabilização</b> (15s) antes de reduzir, para não ficar sobe-desce. Veja a aba 📈 Métricas.');
      showTab('charts');
      await sleep(25000);
      showTab('term');
      await type('kubectl get hpa', t);
    },
  },
  {
    id: 'full', title: '🧱 Cluster lotado', blurb: 'Pedimos 30 réplicas. Não cabe! Pods ficam Pending até chegar um nó novo.',
    async run(t) {
      await ensureApp(t);
      if (cluster.get('HorizontalPodAutoscaler', 'loja')) await type('kubectl delete hpa loja', t);
      say('Cada pod pede <code>250m</code> de CPU; cada nó tem <b>2 CPU</b>. Vamos pedir <b>30 réplicas</b> (só cabem 24)…');
      await type('kubectl scale deployment loja --replicas=30', t);
      await sleep(2500);
      const pending = cluster.list('Pod').find((p) => !p.spec.nodeName);
      say('Os nós lotaram (barras de CPU no vermelho) e alguns pods ficaram <b>Pending</b>. O scheduler explica o motivo no evento <code>FailedScheduling</code>:');
      if (pending) await type(`kubectl describe pod ${pending.metadata.name}`, t);
      await sleep(2000);
      say('Solução: mais capacidade. Adicionando um nó de 4 CPU — o scheduler percebe na hora.');
      await type('no adicionar 4 8Gi', t);
      await waitFor(allReady, 40000);
      await type('kubectl get nodes', t);
      say('Todos os 30 rodando. Agora de volta a 3 réplicas — o controller escolhe quem apagar primeiro (pods não prontos, nós mais cheios, mais novos).');
      await type('kubectl scale deployment loja --replicas=3', t);
    },
  },
  {
    id: 'recreate', title: '⚖️ Recreate vs Rolling', blurb: 'A mesma atualização com strategy Recreate: veja a queda no gráfico.',
    async run(t) {
      await ensureApp(t); await ensureTraffic(t);
      if (cluster.get('HorizontalPodAutoscaler', 'loja')) await type('kubectl delete hpa loja', t);
      const next = dep().spec.template.image === 'loja:v2' ? 'loja:v1' : 'loja:v2';
      $('#yaml').value = BASE_YAML.replace('type: RollingUpdate        # troque para Recreate e veja a diferença', 'type: Recreate             # mata tudo, depois sobe tudo')
        .replace(/    rollingUpdate:\n.*\n.*\n/, '').replace('image: loja:v1       # tente loja:v2… ou loja:v3-bug 😈', `image: ${next}`);
      showTab('yaml');
      say('Editamos o manifesto: <code>strategy: Recreate</code> e nova imagem. Essa estratégia <b>mata todos os pods antigos antes</b> de subir os novos.');
      await sleep(2500);
      await type('kubectl apply -f manifesto.yaml', t);
      showTab('charts');
      say('Olha o gráfico: as requisições viram <b style="color:var(--red)">503</b> enquanto não há endpoint pronto. É por isso que quase ninguém usa Recreate em produção.');
      await waitFor(rolloutDone, 40000);
      await sleep(3000);
      $('#yaml').value = BASE_YAML.replace('image: loja:v1   ', `image: ${next}   `);
      showTab('term');
      await type('kubectl apply -f manifesto.yaml', t);
      say('Voltamos o manifesto para <b>RollingUpdate</b>. Rode o cenário 🔄 de novo e compare os gráficos.');
    },
  },
  {
    id: 'kill', title: '💀 Matar um pod', blurb: 'O ReplicaSet percebe que falta um e cria outro em segundos.',
    async run(t) {
      await ensureApp(t);
      say('Matando um pod aleatório (simulando um OOMKill)…');
      await type('caos matar-pod', t);
      await sleep(400);
      say('O <b>ReplicaSet controller</b> compara <i>desejado</i> vs <i>atual</i> a cada ciclo de reconciliação. Faltou um → cria outro. É o padrão de todo o Kubernetes: <b>loops de controle</b>.');
      await waitFor(allReady, 20000);
      await type('kubectl get events', t);
    },
  },
];

$('#scenarios').innerHTML = SCENARIOS.map((s) => `<button class="scenario" data-id="${s.id}"><strong>${s.title}</strong><span>${s.blurb}</span></button>`).join('');
$('#scenarios').addEventListener('click', async (e) => {
  const b = e.target.closest('.scenario');
  if (!b) return;
  const sc = SCENARIOS.find((s) => s.id === b.dataset.id);
  const token = ++scenarioToken;
  document.querySelectorAll('.scenario').forEach((x) => x.classList.toggle('running', x === b));
  if (paused) togglePause();
  try {
    await sc.run(token);
  } catch (err) {
    if (err.message !== 'cancelado' && err.message !== 'reset') { console.error(err); say(`Cenário interrompido: ${esc(err.message)}`); }
  } finally {
    if (token === scenarioToken) b.classList.remove('running');
  }
});

// ---------------------------------------------------------------- boot
newCluster();
print('<span class="note">Bem-vindo ao Mutirão — um orquestrador estilo Kubernetes escrito do zero, rodando no seu navegador.</span>');
print('<span class="dim">Digite "ajuda" para ver os comandos, ou clique num cenário lá embaixo. ↑/↓ = histórico, Ctrl+L = limpar.</span>\n');
exec('kubectl apply -f manifesto.yaml');
waitFor(allReady, 30000).then(() => {
  cluster.traffic.rps = 90;
  print('<span class="dim"># pods prontos — tráfego de 90 req/s ligado. Clique num pod para ver os detalhes.</span>');
}).catch(() => {});
window.mutirao = { get cluster() { return cluster; }, exec };
requestAnimationFrame(frame);
