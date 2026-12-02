// kubectl: interpreta comandos e formata a saída igual à ferramenta real.
import { apply, ApiError, deploymentManifest } from './api.js';
import { parseYaml, toYaml, YamlError } from './yaml.js';
import { age, fmtCpu, fmtMem, matches, parseCpu } from './util.js';
import { strategyBudget } from './controllers.js';
import { podCapacity } from './traffic.js';

const RESOURCES = {
  pods: 'Pod', pod: 'Pod', po: 'Pod',
  nodes: 'Node', node: 'Node', no: 'Node',
  deployments: 'Deployment', deployment: 'Deployment', deploy: 'Deployment',
  replicasets: 'ReplicaSet', replicaset: 'ReplicaSet', rs: 'ReplicaSet',
  services: 'Service', service: 'Service', svc: 'Service',
  hpa: 'HorizontalPodAutoscaler', horizontalpodautoscaler: 'HorizontalPodAutoscaler', horizontalpodautoscalers: 'HorizontalPodAutoscaler',
  events: 'Event', event: 'Event', ev: 'Event',
};
const PLURAL = { Pod: 'pods', Node: 'nodes', Deployment: 'deployments.apps', ReplicaSet: 'replicasets.apps', Service: 'services', HorizontalPodAutoscaler: 'horizontalpodautoscalers.autoscaling' };

class KubectlError extends Error {}
const fail = (msg) => { throw new KubectlError(msg); };

function lev(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}
function closest(word, options) {
  let best = null, bd = Infinity;
  for (const o of options) { const d = lev(word, o); if (d < bd) { bd = d; best = o; } }
  return bd <= Math.max(2, Math.floor(word.length / 3)) ? best : null;
}

/** Tabela alinhada como a do kubectl (colunas separadas por 3 espaços). */
export function table(headers, rows) {
  if (!rows.length) return null;
  const w = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i]).length)));
  return [headers, ...rows].map((r) => r.map((c, i) => (i === r.length - 1 ? String(c) : String(c).padEnd(w[i]))).join('   ')).join('\n');
}

function tokenize(line) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(line))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

function parseFlags(args) {
  const flags = {}, pos = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=');
      if (v !== undefined) flags[k] = v;
      else if (args[i + 1] !== undefined && !args[i + 1].startsWith('-')) flags[k] = args[++i];
      else flags[k] = true;
    } else if (/^-[a-zA-Z]$/.test(a)) {
      flags[a.slice(1)] = args[i + 1] ?? true; i++;
    } else pos.push(a);
  }
  return { flags, pos };
}

/** "deployment/loja" ou "deployment loja" → { kind, name } */
function target(pos, required = true) {
  if (!pos.length) { if (required) fail('Informe o recurso, por exemplo: deployment/loja'); return null; }
  let [res, name] = pos[0].includes('/') ? pos[0].split('/') : [pos[0], pos[1]];
  const kind = RESOURCES[res?.toLowerCase()];
  if (!kind) {
    const s = closest(res ?? '', Object.keys(RESOURCES));
    fail(`error: the server doesn't have a resource type "${res}"${s ? `\nVocê quis dizer "${s}"?` : ''}`);
  }
  return { kind, name };
}

function mustGet(cluster, kind, name) {
  if (!name) fail(`error: informe o nome do ${kind.toLowerCase()}`);
  const obj = cluster.get(kind, name);
  if (!obj) {
    const s = closest(name, cluster.list(kind).map((o) => o.metadata.name));
    fail(`Error from server (NotFound): ${PLURAL[kind]} "${name}" not found${s ? `\nVocê quis dizer "${s}"?` : ''}`);
  }
  return obj;
}

// ---------- status no formato do kubectl ----------
export function podStatus(cluster, p) {
  if (cluster.isTerminating(p)) return 'Terminating';
  if (p.status.reason === 'CrashLoopBackOff') return 'CrashLoopBackOff';
  const node = p.spec.nodeName && cluster.get('Node', p.spec.nodeName);
  if (node && !node.status.ready) return 'Unknown';
  return p.status.phase;
}
const podIP = (p) => { const n = Number(p.metadata.uid.split('-')[1]); return p.spec.nodeName ? `10.244.${p.spec.nodeName.split('-')[1] ?? 0}.${(n % 250) + 2}` : '<none>'; };
const nodeStatus = (n) => `${n.status.ready ? 'Ready' : 'NotReady'}${n.spec.unschedulable ? ',SchedulingDisabled' : ''}`;
const svcIP = (s) => { const n = Number(s.metadata.uid.split('-')[1]); return `10.96.${Math.floor(n / 250) % 250}.${(n % 250) + 10}`; };

function getResource(cluster, kind, name, flags) {
  const wide = flags.o === 'wide' || flags.output === 'wide';
  let items = kind === 'Event' ? [] : cluster.list(kind);
  if (name) items = [mustGet(cluster, kind, name)];
  if (flags.l || flags.selector) {
    const sel = Object.fromEntries(String(flags.l ?? flags.selector).split(',').map((kv) => kv.split('=')));
    items = items.filter((o) => matches(o.metadata.labels ?? {}, sel));
  }
  if (flags.o === 'yaml' || flags.output === 'yaml') {
    return items.map((o) => toYaml(exportObject(cluster, o))).join('\n---\n');
  }
  const t = cluster.time;
  switch (kind) {
    case 'Pod': return table(
      ['NAME', 'READY', 'STATUS', 'RESTARTS', 'AGE', ...(wide ? ['IP', 'NODE'] : [])],
      items.sort((a, b) => a.metadata.name.localeCompare(b.metadata.name)).map((p) => [p.metadata.name, `${p.status.ready ? 1 : 0}/1`, podStatus(cluster, p), p.status.restarts, age(t - p.metadata.createdAt), ...(wide ? [podIP(p), p.spec.nodeName ?? '<none>'] : [])]),
    ) ?? 'No resources found in default namespace.';
    case 'Node': return table(
      ['NAME', 'STATUS', 'ROLES', 'AGE', 'VERSION', ...(wide ? ['CPU', 'MEMORY', 'PODS'] : [])],
      items.map((n) => {
        const a = cluster.allocated(n.metadata.name);
        return [n.metadata.name, nodeStatus(n), '<none>', age(t - n.metadata.createdAt), 'v1.31.0-mutirao', ...(wide ? [`${fmtCpu(a.cpu)}/${fmtCpu(n.status.capacity.cpu)}`, `${fmtMem(a.memory)}/${fmtMem(n.status.capacity.memory)}`, a.pods] : [])];
      }),
    ) ?? 'No resources found';
    case 'Deployment': return table(
      ['NAME', 'READY', 'UP-TO-DATE', 'AVAILABLE', 'AGE', ...(wide ? ['IMAGES', 'SELECTOR'] : [])],
      items.map((d) => [d.metadata.name, `${d.status.readyReplicas ?? 0}/${d.spec.replicas}`, d.status.updatedReplicas ?? 0, d.status.availableReplicas ?? 0, age(t - d.metadata.createdAt), ...(wide ? [d.spec.template.image, Object.entries(d.spec.selector).map(([k, v]) => `${k}=${v}`).join(',')] : [])]),
    ) ?? 'No resources found in default namespace.';
    case 'ReplicaSet': return table(
      ['NAME', 'DESIRED', 'CURRENT', 'READY', 'AGE', ...(wide ? ['IMAGES'] : [])],
      items.sort((a, b) => a.metadata.revision - b.metadata.revision).map((r) => [r.metadata.name, r.spec.replicas, r.status.replicas ?? 0, r.status.readyReplicas ?? 0, age(t - r.metadata.createdAt), ...(wide ? [r.spec.template.image] : [])]),
    ) ?? 'No resources found in default namespace.';
    case 'Service': return table(
      ['NAME', 'TYPE', 'CLUSTER-IP', 'EXTERNAL-IP', 'PORT(S)', 'ENDPOINTS', 'AGE'],
      items.map((s) => {
        const eps = cluster.list('Pod').filter((p) => matches(p.metadata.labels, s.spec.selector) && p.status.ready && !cluster.isTerminating(p));
        return [s.metadata.name, s.spec.type, svcIP(s), '<none>', `${s.spec.port}/TCP`, eps.length, age(t - s.metadata.createdAt)];
      }),
    ) ?? 'No resources found in default namespace.';
    case 'HorizontalPodAutoscaler': return table(
      ['NAME', 'REFERENCE', 'TARGETS', 'MINPODS', 'MAXPODS', 'REPLICAS', 'AGE'],
      items.map((h) => [h.metadata.name, `Deployment/${h.spec.target}`, `cpu: ${h.status.utilization ?? '<unknown>'}${h.status.utilization != null ? '%' : ''}/${h.spec.targetCPU}%`, h.spec.min, h.spec.max, cluster.get('Deployment', h.spec.target)?.spec.replicas ?? 0, age(t - h.metadata.createdAt)]),
    ) ?? 'No resources found in default namespace.';
    case 'Event': return table(
      ['LAST SEEN', 'TYPE', 'REASON', 'OBJECT', 'MESSAGE'],
      cluster.events.slice(-30).map((e) => [age(t - e.lastTime), e.type, e.reason, `${e.kind.toLowerCase()}/${e.name}`, e.count > 1 ? `${e.message} (x${e.count})` : e.message]),
    ) ?? 'No events found in default namespace.';
  }
  return '';
}

function exportObject(cluster, o) {
  if (o.kind === 'Deployment') {
    const m = deploymentManifest({ name: o.metadata.name, image: o.spec.template.image, replicas: o.spec.replicas, cpu: fmtCpu(o.spec.template.requests.cpu), memory: fmtMem(o.spec.template.requests.memory), maxSurge: o.spec.strategy.maxSurge, maxUnavailable: o.spec.strategy.maxUnavailable });
    m.status = { replicas: o.status.replicas, readyReplicas: o.status.readyReplicas, updatedReplicas: o.status.updatedReplicas, observedRevision: o.status.revision };
    return m;
  }
  if (o.kind === 'Pod') {
    return { apiVersion: 'v1', kind: 'Pod', metadata: { name: o.metadata.name, labels: o.metadata.labels, ownerReferences: [{ kind: 'ReplicaSet', name: o.metadata.owner }] },
      spec: { nodeName: o.spec.nodeName, containers: [{ image: o.spec.image, resources: { requests: { cpu: fmtCpu(o.spec.requests.cpu), memory: fmtMem(o.spec.requests.memory) } } }] },
      status: { phase: podStatus(cluster, o), ready: o.status.ready, restartCount: o.status.restarts, podIP: podIP(o) } };
  }
  if (o.kind === 'Node') return { apiVersion: 'v1', kind: 'Node', metadata: { name: o.metadata.name, labels: o.metadata.labels }, spec: { unschedulable: o.spec.unschedulable }, status: { capacity: { cpu: fmtCpu(o.status.capacity.cpu), memory: fmtMem(o.status.capacity.memory) }, ready: o.status.ready } };
  if (o.kind === 'Service') return { apiVersion: 'v1', kind: 'Service', metadata: { name: o.metadata.name }, spec: { type: o.spec.type, selector: o.spec.selector, ports: [{ port: o.spec.port }] } };
  if (o.kind === 'HorizontalPodAutoscaler') return { apiVersion: 'autoscaling/v2', kind: 'HorizontalPodAutoscaler', metadata: { name: o.metadata.name }, spec: { scaleTargetRef: { kind: 'Deployment', name: o.spec.target }, minReplicas: o.spec.min, maxReplicas: o.spec.max, metrics: [{ type: 'Resource', resource: { name: 'cpu', target: { type: 'Utilization', averageUtilization: o.spec.targetCPU } } }] } };
  return { kind: o.kind, metadata: o.metadata, spec: o.spec };
}

function describe(cluster, kind, name) {
  const o = mustGet(cluster, kind, name);
  const evs = cluster.events.filter((e) => e.kind === kind && e.name === name).slice(-10);
  const events = evs.length
    ? `Events:\n${table(['  Type', 'Reason', 'Age', 'Message'], evs.map((e) => [`  ${e.type}`, e.reason, age(cluster.time - e.lastTime), e.count > 1 ? `${e.message} (x${e.count})` : e.message])) }`
    : 'Events:  <none>';
  const t = cluster.time;
  if (kind === 'Pod') {
    return [
      `Name:             ${o.metadata.name}`, 'Namespace:        default', `Node:             ${o.spec.nodeName ?? '<none>'}`,
      `Labels:           ${Object.entries(o.metadata.labels).map(([k, v]) => `${k}=${v}`).join('\n                  ')}`,
      `Status:           ${podStatus(cluster, o)}`, `IP:               ${podIP(o)}`, `Controlled By:    ReplicaSet/${o.metadata.owner}`,
      'Containers:', `  app:`, `    Image:          ${o.spec.image}`,
      `    State:          ${o.status.reason === 'CrashLoopBackOff' ? 'Waiting\n      Reason:       CrashLoopBackOff' : o.status.phase === 'Running' ? `Running\n      Started:      há ${age(t - (o.status.startedAt ?? t))}` : 'Waiting'}`,
      `    Ready:          ${o.status.ready ? 'True' : 'False'}`, `    Restart Count:  ${o.status.restarts}`,
      `    Requests:\n      cpu:          ${fmtCpu(o.spec.requests.cpu)}\n      memory:       ${fmtMem(o.spec.requests.memory)}`,
      `    Carga atual:    ${o.sim.rps.toFixed(0)} req/s (capacidade ~${podCapacity(o).toFixed(0)} req/s) · CPU ${(o.sim.util * 100).toFixed(0)}% do request`,
      'Conditions:', `  PodScheduled      ${o.spec.nodeName ? 'True' : 'False'}${o.status.message ? `  (${o.status.message})` : ''}`, `  Ready             ${o.status.ready ? 'True' : 'False'}`,
      events,
    ].join('\n');
  }
  if (kind === 'Node') {
    const a = cluster.allocated(name);
    const cap = o.status.capacity;
    const pods = cluster.podsOnNode(name);
    return [
      `Name:               ${name}`, `Roles:              <none>`, `Unschedulable:      ${o.spec.unschedulable}`,
      `Conditions:\n  Ready              ${o.status.ready ? 'True    KubeletReady' : 'Unknown NodeStatusUnknown   (Kubelet parou de enviar heartbeats)'}`,
      `Capacity:\n  cpu:                ${fmtCpu(cap.cpu)}\n  memory:             ${fmtMem(cap.memory)}`,
      `Non-terminated Pods: (${pods.length} in total)`,
      table(['  Name', 'CPU Requests', 'Memory Requests'], pods.map((p) => [`  ${p.metadata.name}`, fmtCpu(p.spec.requests.cpu), fmtMem(p.spec.requests.memory)])) ?? '  (nenhum)',
      `Allocated resources:\n  cpu      ${fmtCpu(a.cpu)} (${Math.round((a.cpu / cap.cpu) * 100)}%)\n  memory   ${fmtMem(a.memory)} (${Math.round((a.memory / cap.memory) * 100)}%)`,
      events,
    ].join('\n');
  }
  if (kind === 'Deployment') {
    const b = strategyBudget(o);
    const rs = cluster.ownedBy('ReplicaSet', name);
    const cur = rs.find((r) => r.metadata.name === o.status.currentRS);
    return [
      `Name:                   ${name}`, `Selector:               ${Object.entries(o.spec.selector).map(([k, v]) => `${k}=${v}`).join(',')}`,
      `Replicas:               ${o.spec.replicas} desired | ${o.status.updatedReplicas ?? 0} updated | ${o.status.replicas ?? 0} total | ${o.status.availableReplicas ?? 0} available | ${o.status.unavailableReplicas ?? 0} unavailable`,
      `StrategyType:           ${o.spec.strategy.type}`,
      `RollingUpdateStrategy:  ${o.spec.strategy.maxUnavailable} max unavailable, ${o.spec.strategy.maxSurge} max surge  (= no mínimo ${b.minAvailable} prontos, no máximo ${b.maxTotal} pods)`,
      `Pod Template:\n  Image:        ${o.spec.template.image}\n  Requests:     cpu ${fmtCpu(o.spec.template.requests.cpu)}, memory ${fmtMem(o.spec.template.requests.memory)}`,
      `Conditions:\n  Available      ${(o.status.availableReplicas ?? 0) >= b.minAvailable ? 'True' : 'False'}\n  Progressing    ${o.status.stalled ? 'False   ProgressDeadlineExceeded' : o.status.complete ? 'True    NewReplicaSetAvailable' : 'True    ReplicaSetUpdated'}`,
      `OldReplicaSets:  ${rs.filter((r) => r !== cur && r.spec.replicas > 0).map((r) => `${r.metadata.name} (${r.status.replicas}/${r.spec.replicas} replicas created)`).join(', ') || '<none>'}`,
      `NewReplicaSet:   ${cur ? `${cur.metadata.name} (${cur.status.replicas}/${cur.spec.replicas} replicas created)` : '<none>'}`,
      events,
    ].join('\n');
  }
  return toYaml(exportObject(cluster, o));
}

function rollout(cluster, sub, args, flags) {
  const tg = target(args);
  if (tg.kind !== 'Deployment') fail('error: rollout só funciona com deployments');
  const d = mustGet(cluster, 'Deployment', tg.name);
  const rsList = cluster.ownedBy('ReplicaSet', d.metadata.name).sort((a, b) => a.metadata.revision - b.metadata.revision);
  switch (sub) {
    case 'status': {
      const s = d.status;
      if (s.stalled) return `error: deployment "${d.metadata.name}" exceeded its progress deadline`;
      if (s.complete) return `deployment "${d.metadata.name}" successfully rolled out`;
      if ((s.updatedReplicas ?? 0) < d.spec.replicas) return `Waiting for deployment "${d.metadata.name}" rollout to finish: ${s.updatedReplicas ?? 0} out of ${d.spec.replicas} new replicas have been updated...`;
      if ((s.replicas ?? 0) > (s.updatedReplicas ?? 0)) return `Waiting for deployment "${d.metadata.name}" rollout to finish: ${s.replicas - s.updatedReplicas} old replicas are pending termination...`;
      return `Waiting for deployment "${d.metadata.name}" rollout to finish: ${s.updatedReady ?? 0} of ${d.spec.replicas} updated replicas are available...`;
    }
    case 'history':
      return `deployment.apps/${d.metadata.name}\n${table(['REVISION', 'IMAGEM', 'CHANGE-CAUSE'], rsList.map((r) => [r.metadata.revision, r.spec.template.image, r.metadata.changeCause ?? '<none>']))}`;
    case 'undo': {
      const cur = rsList.find((r) => r.metadata.name === d.status.currentRS);
      const to = flags['to-revision'] ? rsList.find((r) => r.metadata.revision === Number(flags['to-revision'])) : [...rsList].reverse().find((r) => r !== cur);
      if (!to) fail(flags['to-revision'] ? `error: unable to find specified revision ${flags['to-revision']} in history` : 'error: no rollout history found');
      d.spec.template = JSON.parse(JSON.stringify(to.spec.template));
      return `deployment.apps/${d.metadata.name} rolled back`;
    }
    case 'pause': d.spec.paused = true; return `deployment.apps/${d.metadata.name} paused`;
    case 'resume': d.spec.paused = false; return `deployment.apps/${d.metadata.name} resumed`;
    case 'restart': d.spec.template = { ...d.spec.template, restartedAt: cluster.time }; return `deployment.apps/${d.metadata.name} restarted`;
  }
  fail(`error: subcomando desconhecido "rollout ${sub}" (use status, history, undo, pause, resume ou restart)`);
}

function top(cluster, what) {
  if (RESOURCES[what] === 'Node') {
    return table(['NAME', 'CPU(cores)', 'CPU%', 'MEMORY(bytes)', 'MEMORY%'], cluster.list('Node').map((n) => {
      if (!n.status.ready) return [n.metadata.name, '<unknown>', '<unknown>', '<unknown>', '<unknown>'];
      const pods = cluster.podsOnNode(n.metadata.name);
      const cpu = Math.round(pods.reduce((s, p) => s + p.spec.requests.cpu * p.sim.util, 0)) + 80;
      const mem = Math.round(pods.reduce((s, p) => s + p.spec.requests.memory * (p.status.phase === 'Running' ? 0.7 + 0.25 * Math.min(1, p.sim.util) : 0.1), 0)) + 400;
      return [n.metadata.name, `${cpu}m`, `${Math.round((cpu / n.status.capacity.cpu) * 100)}%`, `${mem}Mi`, `${Math.round((mem / n.status.capacity.memory) * 100)}%`];
    }));
  }
  if (RESOURCES[what] === 'Pod') {
    return table(['NAME', 'CPU(cores)', 'MEMORY(bytes)'], cluster.list('Pod').filter((p) => p.status.phase === 'Running').map((p) => [p.metadata.name, `${Math.round(p.spec.requests.cpu * p.sim.util)}m`, `${Math.round(p.spec.requests.memory * (0.7 + 0.25 * Math.min(1, p.sim.util)))}Mi`])) ?? 'No resources found';
  }
  fail('error: use "kubectl top pods" ou "kubectl top nodes"');
}

/** Executa uma linha do terminal. files: { 'manifesto.yaml': texto } para apply -f */
export function run(cluster, line, { files = {} } = {}) {
  const words = tokenize(line.trim());
  if (!words.length) return '';
  let [cmd, ...rest] = words;
  if (cmd === 'k') cmd = 'kubectl';

  if (cmd !== 'kubectl') return runExtra(cluster, cmd, rest);
  const [verb, ...args] = rest;
  const { flags, pos } = parseFlags(args);
  const VERBS = ['get', 'describe', 'apply', 'delete', 'scale', 'set', 'rollout', 'cordon', 'uncordon', 'drain', 'top', 'autoscale', 'logs', 'create', 'version', 'cluster-info', 'explain'];
  switch (verb) {
    case undefined: return 'kubectl controla o gerenciador de cluster do Mutirão.\n\nComandos: get, describe, apply, delete, scale, set image, rollout, cordon, uncordon, drain, top, autoscale, logs, create deployment';
    case 'version': return 'Client Version: v1.31.0-mutirao\nServer Version: v1.31.0-mutirao (simulado no seu navegador)';
    case 'cluster-info': return `Kubernetes control plane is running at https://localhost:6443 (simulado)\nNós: ${cluster.list('Node').length} · Pods: ${cluster.list('Pod').length} · tempo simulado: ${age(cluster.time)}`;
    case 'get': {
      if (!pos.length) fail('You must specify the type of resource to get. Ex.: kubectl get pods');
      if (pos[0] === 'all') {
        return ['Pod', 'Service', 'Deployment', 'ReplicaSet', 'HorizontalPodAutoscaler'].map((k) => {
          const out = getResource(cluster, k, null, flags);
          return out.startsWith('No resources') ? null : out.split('\n').map((l, i) => (i === 0 ? l : l.replace(/^(\S+)/, `${PLURAL[k].split('.')[0].replace(/s$/, '')}/$1`))).join('\n');
        }).filter(Boolean).join('\n\n');
      }
      const tg = target(pos);
      return getResource(cluster, tg.kind, tg.name, flags);
    }
    case 'describe': { const tg = target(pos); return describe(cluster, tg.kind, tg.name); }
    case 'apply': {
      const f = flags.f ?? flags.filename;
      if (!f) fail('error: must specify -f (ex.: kubectl apply -f manifesto.yaml)');
      const text = files[f];
      if (text === undefined) fail(`error: the path "${f}" does not exist${Object.keys(files).length ? ` (arquivos disponíveis: ${Object.keys(files).join(', ')})` : ''}`);
      let docs;
      try { docs = parseYaml(text); } catch (e) { if (e instanceof YamlError) fail(`error: error parsing ${f}: ${e.message}`); throw e; }
      if (!docs.length) fail(`error: no objects passed to apply (${f} está vazio)`);
      return docs.map((d) => apply(cluster, d)).join('\n');
    }
    case 'create': {
      if (pos[0] !== 'deployment' && pos[0] !== 'deploy') fail('error: use "kubectl create deployment NOME --image=IMAGEM [--replicas=N]"');
      const name = pos[1];
      if (!name || !flags.image) fail('error: required flag(s) "image" not set\nEx.: kubectl create deployment loja --image=loja:v1 --replicas=3');
      if (cluster.get('Deployment', name)) fail(`Error from server (AlreadyExists): deployments.apps "${name}" already exists`);
      return apply(cluster, deploymentManifest({ name, image: flags.image, replicas: Number(flags.replicas ?? 1) }));
    }
    case 'delete': {
      const tg = target(pos);
      const names = tg.name ? [tg.name, ...pos.slice(pos[0].includes('/') ? 1 : 2)] : [];
      if (!names.length) fail('error: informe o nome. Ex.: kubectl delete pod NOME');
      return names.map((n) => {
        const o = mustGet(cluster, tg.kind, n);
        if (tg.kind === 'Pod') cluster.deletePod(n);
        else if (tg.kind === 'Deployment') {
          for (const rs of cluster.ownedBy('ReplicaSet', n)) { for (const p of cluster.ownedBy('Pod', rs.metadata.name)) cluster.deletePod(p.metadata.name); cluster.remove('ReplicaSet', rs.metadata.name); }
          cluster.remove('Deployment', n);
        } else if (tg.kind === 'Node') cluster.removeNode(n);
        else if (tg.kind === 'ReplicaSet') { cluster.remove('ReplicaSet', n); for (const p of cluster.ownedBy('Pod', n)) cluster.deletePod(p.metadata.name); }
        else { cluster.remove(tg.kind, n); if (tg.kind === 'Service' && cluster.traffic.service === n) cluster.traffic.service = null; }
        void o;
        return `${PLURAL[tg.kind].split('.')[0].replace(/s$/, '')} "${n}" deleted`;
      }).join('\n');
    }
    case 'scale': {
      const tg = target(pos);
      if (tg.kind !== 'Deployment') fail('error: só deployments podem ser escalados aqui');
      const d = mustGet(cluster, 'Deployment', tg.name);
      const n = Number(flags.replicas);
      if (!Number.isInteger(n) || n < 0 || n > 200) fail('error: --replicas precisa ser um inteiro entre 0 e 200');
      const hpa = cluster.list('HorizontalPodAutoscaler').find((h) => h.spec.target === d.metadata.name);
      d.spec.replicas = n;
      return `deployment.apps/${d.metadata.name} scaled${hpa ? `\n⚠ o HPA ${hpa.metadata.name} controla este deployment e pode mudar o número de réplicas de novo` : ''}`;
    }
    case 'set': {
      if (pos[0] !== 'image') fail('error: use "kubectl set image deployment/NOME CONTEINER=IMAGEM"');
      const tg = target(pos.slice(1));
      const d = mustGet(cluster, 'Deployment', tg.name);
      const assign = pos.slice(1).find((p) => p.includes('='));
      if (!assign) fail('error: informe CONTEINER=IMAGEM, ex.: loja=loja:v2');
      d.spec.template = { ...d.spec.template, image: assign.split('=')[1] };
      d.metadata.changeCause = `kubectl set image ${assign}`;
      return `deployment.apps/${d.metadata.name} image updated`;
    }
    case 'rollout': return rollout(cluster, pos[0], pos.slice(1), flags);
    case 'cordon': case 'uncordon': {
      const n = mustGet(cluster, 'Node', pos[0]);
      n.spec.unschedulable = verb === 'cordon';
      return `node/${pos[0]} ${verb}ed`;
    }
    case 'drain': {
      const n = mustGet(cluster, 'Node', pos[0]);
      n.spec.unschedulable = true;
      const pods = cluster.podsOnNode(pos[0]);
      for (const p of pods) { cluster.event('Normal', 'Evicted', p, `Removido pelo drain de ${pos[0]}`); cluster.deletePod(p.metadata.name); }
      return [`node/${pos[0]} cordoned`, ...pods.map((p) => `evicting pod default/${p.metadata.name}`), `node/${pos[0]} drained`].join('\n');
    }
    case 'top': return top(cluster, pos[0] ?? 'pods');
    case 'autoscale': {
      const tg = target(pos);
      const d = mustGet(cluster, 'Deployment', tg.name);
      const max = Number(flags.max);
      if (!max) fail('error: --max is required');
      return apply(cluster, {
        kind: 'HorizontalPodAutoscaler', metadata: { name: d.metadata.name },
        spec: { scaleTargetRef: { kind: 'Deployment', name: d.metadata.name }, minReplicas: Number(flags.min ?? 1), maxReplicas: max, metrics: [{ type: 'Resource', resource: { name: 'cpu', target: { type: 'Utilization', averageUtilization: Number(flags['cpu-percent'] ?? 80) } } }] },
      });
    }
    case 'logs': {
      const p = mustGet(cluster, 'Pod', pos[0]);
      if (cluster.isBroken(p.spec.image)) {
        return [`[INFO] iniciando ${p.spec.image}...`, '[INFO] conectando ao banco de dados... ok', '[ERROR] TypeError: Cannot read properties of undefined (reading \'preco\')', '    at calcularFrete (checkout.js:42:17)', '[FATAL] processo encerrado com código 1'].join('\n');
      }
      if (p.status.phase !== 'Running') fail(`Error from server (BadRequest): container "app" in pod "${p.metadata.name}" is waiting to start: ${podStatus(cluster, p)}`);
      return [`[INFO] iniciando ${p.spec.image}...`, '[INFO] servidor ouvindo na porta 8080', `[INFO] GET /produtos 200 ${(20 + p.sim.util * 40).toFixed(0)}ms`, `[INFO] carga atual: ${p.sim.rps.toFixed(0)} req/s`].join('\n');
    }
    case 'explain': return 'Dica: use "ajuda" para ver todos os comandos e exemplos.';
  }
  const s = closest(verb, VERBS);
  fail(`error: unknown command "${verb}" for "kubectl"${s ? `\n\nDid you mean this?\n\t${s}` : ''}`);
}

// ---------- comandos extras do simulador (caos, tráfego) ----------
function runExtra(cluster, cmd, args) {
  const pick = (arr) => arr[Math.floor(cluster.rand() * arr.length)];
  switch (cmd) {
    case 'ajuda': case 'help': return HELP;
    case 'caos': {
      const [action, what] = args;
      if (action === 'derrubar') {
        const node = what ?? pick(cluster.list('Node').filter((n) => !n.sim.down)).metadata.name;
        mustGet(cluster, 'Node', node);
        cluster.crashNode(node);
        return `💥 ${node} saiu do ar (kubelet parou). Observe: em ~4s ele fica NotReady; em ~10s os pods são recriados em outros nós.`;
      }
      if (action === 'religar') {
        const node = what ?? cluster.list('Node').find((n) => n.sim.down)?.metadata.name;
        if (!node) fail('nenhum nó está fora do ar');
        cluster.recoverNode(node);
        return `🔌 ${node} voltou.`;
      }
      if (action === 'matar-pod') {
        const pods = cluster.list('Pod').filter((p) => p.status.ready && !cluster.isTerminating(p));
        const p = what ? mustGet(cluster, 'Pod', what) : pick(pods);
        if (!p) fail('nenhum pod rodando');
        cluster.deletePod(p.metadata.name, { force: true });
        cluster.event('Warning', 'Killed', p, 'Pod morto pelo caos (OOMKilled simulado)');
        return `💀 ${p.metadata.name} foi morto. O ReplicaSet vai perceber e criar outro.`;
      }
      fail('use: caos derrubar [nó] | caos religar [nó] | caos matar-pod [pod]');
    }
    case 'trafego': case 'tráfego': {
      if (!args.length) return `Tráfego atual: ${cluster.traffic.rps} req/s para o service "${cluster.traffic.service ?? '(nenhum)'}"`;
      if (args[0] === 'pico') {
        cluster.traffic.spike = { factor: Number(args[1] ?? 4), until: cluster.time + Number(args[2] ?? 45) * 1000 };
        return `📈 Pico de tráfego: ${cluster.traffic.rps * cluster.traffic.spike.factor} req/s por ${(cluster.traffic.spike.until - cluster.time) / 1000}s`;
      }
      const n = Number(args[0]);
      if (!Number.isFinite(n) || n < 0) fail('use: trafego <req/s>  ou  trafego pico [fator] [segundos]');
      cluster.traffic.rps = n;
      return `🚦 Tráfego ajustado para ${n} req/s`;
    }
    case 'no': case 'nó': {
      if (args[0] !== 'adicionar') fail('use: no adicionar [cpu] [memória]   ex.: no adicionar 2 4Gi');
      const name = `no-${cluster.list('Node').reduce((m, n) => Math.max(m, Number(n.metadata.name.split('-')[1]) || 0), 0) + 1}`;
      cluster.addNode(name, { cpu: args[1] ?? '2', memory: args[2] ?? '4Gi' });
      return `🖥️  ${name} adicionado (${args[1] ?? '2'} CPU, ${args[2] ?? '4Gi'})`;
    }
  }
  const s = closest(cmd, ['kubectl', 'caos', 'trafego', 'no', 'ajuda', 'clear']);
  fail(`comando não encontrado: ${cmd}${s ? `\nVocê quis dizer "${s}"?` : '\nDigite "ajuda" para ver os comandos.'}`);
}

export const HELP = `Comandos do kubectl (k também funciona):
  kubectl get pods|nodes|deploy|rs|svc|hpa|events|all [-o wide|yaml] [-l app=loja]
  kubectl describe pod|node|deploy NOME
  kubectl apply -f manifesto.yaml          aplica o que está no editor
  kubectl create deployment NOME --image=IMG --replicas=N
  kubectl scale deployment/loja --replicas=5
  kubectl set image deployment/loja loja=loja:v2
  kubectl rollout status|history|undo|pause|resume|restart deployment/loja
  kubectl autoscale deployment/loja --min=2 --max=10 --cpu-percent=60
  kubectl cordon|uncordon|drain NÓ
  kubectl top pods|nodes
  kubectl logs POD
  kubectl delete pod|deploy|svc|hpa NOME

Simulador:
  trafego 150                tráfego constante (req/s)
  trafego pico 4 40          multiplica o tráfego por 4 durante 40s
  caos derrubar [nó]         um nó sai do ar
  caos religar [nó]
  caos matar-pod [pod]
  no adicionar [cpu] [mem]   adiciona uma máquina ao cluster
  clear                      limpa o terminal

Dica: imagens com "bug" no nome (ex.: loja:v3-bug) simulam uma versão quebrada.`;

export { KubectlError };
export const isUserError = (e) => e instanceof KubectlError || e instanceof ApiError || e instanceof YamlError;
