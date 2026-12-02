// O cluster: estado (como o etcd), relógio da simulação e o laço que roda os componentes.
//
// A cada "tick" (100 ms simulados) rodam, nesta ordem:
//   kubelets → controlador de nós → Deployments → ReplicaSets → scheduler → tráfego → HPA
// Cada controlador só olha o estado atual e tenta aproximá-lo do desejado (laço de reconciliação).
import { rng, suffix, parseCpu, parseMem, matches } from './util.js';
import { schedule } from './scheduler.js';
import { reconcileDeployments, reconcileReplicaSets, reconcileNodes, reconcileHPAs } from './controllers.js';
import { simulateTraffic } from './traffic.js';

export const TICK = 100;
export const KINDS = ['Node', 'Pod', 'ReplicaSet', 'Deployment', 'Service', 'HorizontalPodAutoscaler'];

export const TIMING = {
  pullCold: 2400, // baixar a imagem num nó que nunca a viu
  pullWarm: 400, // imagem já em cache no nó
  start: 600,
  readinessDelay: 1500, // readinessProbe.initialDelaySeconds
  crashAfter: 900, // imagem com bug: quanto tempo o processo vive antes de cair
  grace: 1500, // terminationGracePeriodSeconds
  heartbeat: 1000,
  nodeNotReadyAfter: 4000, // node-monitor-grace-period
  evictAfter: 6000, // pod-eviction-timeout
  progressDeadline: 30000,
};

export class Cluster {
  constructor({ seed = 42, nodes = 3, nodeCpu = '2', nodeMem = '4Gi' } = {}) {
    this.rand = rng(seed);
    this.time = 0;
    this.store = Object.fromEntries(KINDS.map((k) => [k, new Map()]));
    this.events = [];
    this.metrics = [];
    this.traffic = { service: null, rps: 0, bucket: this.emptyBucket(), spike: null };
    this.uidSeq = 0;
    this.listeners = new Set();
    for (let i = 1; i <= nodes; i++) this.addNode(`no-${i}`, { cpu: nodeCpu, memory: nodeMem });
  }

  // ---------- armazenamento ----------
  list(kind) { return [...this.store[kind].values()]; }
  get(kind, name) { return this.store[kind].get(name); }
  put(obj) {
    if (!obj.metadata.uid) obj.metadata.uid = `uid-${++this.uidSeq}`;
    if (obj.metadata.createdAt === undefined) obj.metadata.createdAt = this.time;
    this.store[obj.kind].set(obj.metadata.name, obj);
    return obj;
  }
  remove(kind, name) { return this.store[kind].delete(name); }
  podsOf(selector) { return this.list('Pod').filter((p) => matches(p.metadata.labels, selector)); }
  podsOnNode(name) { return this.list('Pod').filter((p) => p.spec.nodeName === name); }
  ownedBy(kind, owner) { return this.list(kind).filter((o) => o.metadata.owner === owner); }

  // ---------- eventos (kubectl get events) ----------
  event(type, reason, obj, message) {
    const last = this.events[this.events.length - 1];
    const key = `${type}|${reason}|${obj.kind}/${obj.metadata.name}|${message}`;
    if (last && last.key === key) { last.count++; last.lastTime = this.time; return; }
    this.events.push({ key, type, reason, kind: obj.kind, name: obj.metadata.name, message, count: 1, firstTime: this.time, lastTime: this.time });
    if (this.events.length > 600) this.events.splice(0, this.events.length - 600);
  }

  // ---------- nós ----------
  addNode(name, { cpu = '2', memory = '4Gi' } = {}) {
    if (this.get('Node', name)) throw new Error(`O nó ${name} já existe`);
    const node = this.put({
      kind: 'Node',
      metadata: { name, labels: { 'kubernetes.io/hostname': name } },
      spec: { unschedulable: false },
      status: { capacity: { cpu: parseCpu(cpu), memory: parseMem(memory) }, ready: true, lastHeartbeat: this.time, notReadySince: null },
      sim: { down: false, images: new Set() },
    });
    this.event('Normal', 'RegisteredNode', node, `Nó ${name} entrou no cluster`);
    return node;
  }

  removeNode(name) {
    const node = this.get('Node', name);
    if (!node) throw new Error(`O nó ${name} não existe`);
    for (const p of this.podsOnNode(name)) this.remove('Pod', p.metadata.name);
    this.remove('Node', name);
    this.event('Normal', 'RemovingNode', node, `Nó ${name} removido do cluster`);
  }

  /** Simula uma pane: o nó para de responder (kubelet morre, heartbeats param). */
  crashNode(name) {
    const node = this.get('Node', name);
    if (!node) throw new Error(`O nó ${name} não existe`);
    node.sim.down = true;
  }

  recoverNode(name) {
    const node = this.get('Node', name);
    if (!node) throw new Error(`O nó ${name} não existe`);
    node.sim.down = false;
    node.status.lastHeartbeat = this.time;
  }

  allocated(nodeName) {
    let cpu = 0, memory = 0, pods = 0;
    for (const p of this.podsOnNode(nodeName)) {
      cpu += p.spec.requests.cpu; memory += p.spec.requests.memory; pods++;
    }
    return { cpu, memory, pods };
  }

  // ---------- pods ----------
  createPod(rs) {
    const t = rs.spec.template;
    const name = `${rs.metadata.name}-${suffix(this.rand)}`;
    const pod = this.put({
      kind: 'Pod',
      metadata: { name, labels: { ...t.labels, 'pod-template-hash': rs.metadata.hash }, owner: rs.metadata.name },
      spec: { image: t.image, requests: { ...t.requests }, nodeName: null },
      status: { phase: 'Pending', reason: null, ready: false, restarts: 0, message: '' },
      sim: { until: null, crashAt: null, load: 0, util: 0, rps: 0, deletionAt: null },
    });
    return pod;
  }

  /** Começa a encerrar o pod (Terminating). O kubelet remove depois do grace period. */
  deletePod(name, { force = false, reason = 'Killing' } = {}) {
    const pod = this.get('Pod', name);
    if (!pod) return false;
    const node = pod.spec.nodeName && this.get('Node', pod.spec.nodeName);
    if (force || !pod.spec.nodeName || node?.sim.down) {
      this.remove('Pod', name);
      return true;
    }
    if (pod.sim.deletionAt === null) {
      pod.sim.deletionAt = this.time;
      pod.status.ready = false;
      this.event('Normal', reason, pod, `Parando o contêiner ${pod.spec.image}`);
    }
    return true;
  }

  isTerminating(pod) { return pod.sim.deletionAt !== null; }

  /** A imagem tem bug? (simula um deploy quebrado: o processo cai logo depois de subir) */
  isBroken(image) { return /(bug|quebrad|broken|crash)/i.test(image); }

  // ---------- kubelet: o agente de cada nó ----------
  runKubelets() {
    for (const node of this.list('Node')) {
      if (node.sim.down) continue;
      node.status.lastHeartbeat = this.time;
      for (const pod of this.podsOnNode(node.metadata.name)) this.kubeletPod(node, pod);
    }
  }

  kubeletPod(node, pod) {
    const t = this.time, st = pod.status;
    if (this.isTerminating(pod)) {
      if (t - pod.sim.deletionAt >= TIMING.grace) this.remove('Pod', pod.metadata.name);
      return;
    }
    if (st.phase === 'Pending') {
      const cached = node.sim.images.has(pod.spec.image);
      st.phase = 'ContainerCreating';
      pod.sim.until = t + (cached ? TIMING.pullWarm : TIMING.pullCold) + TIMING.start + Math.floor(this.rand() * 400);
      if (!cached) this.event('Normal', 'Pulling', pod, `Baixando a imagem "${pod.spec.image}"`);
      return;
    }
    if ((st.phase === 'ContainerCreating' || st.reason === 'CrashLoopBackOff') && t >= pod.sim.until) {
      node.sim.images.add(pod.spec.image);
      st.phase = 'Running';
      st.reason = null;
      st.startedAt = t;
      this.event('Normal', 'Started', pod, `Contêiner iniciado (${pod.spec.image})`);
      if (this.isBroken(pod.spec.image)) pod.sim.crashAt = t + TIMING.crashAfter;
      else pod.sim.readyAt = t + TIMING.readinessDelay;
      return;
    }
    if (st.phase === 'Running' && pod.sim.crashAt !== null && t >= pod.sim.crashAt) {
      st.restarts++;
      st.ready = false;
      st.reason = 'CrashLoopBackOff';
      pod.sim.crashAt = null;
      const backoff = Math.min(10000, 1000 * 2 ** (st.restarts - 1));
      pod.sim.until = t + backoff;
      this.event('Warning', 'BackOff', pod, `Reiniciando o contêiner que falhou (backoff ${backoff / 1000}s)`);
      return;
    }
    if (st.phase === 'Running' && !st.ready && !st.reason && pod.sim.readyAt && t >= pod.sim.readyAt) {
      st.ready = true;
    }
  }

  // ---------- laço principal ----------
  tick() {
    this.time += TICK;
    this.runKubelets();
    reconcileNodes(this);
    reconcileDeployments(this);
    reconcileReplicaSets(this);
    schedule(this);
    simulateTraffic(this);
    if (this.time % 1000 === 0) reconcileHPAs(this);
    for (const fn of this.listeners) fn(this);
  }

  /** Avança a simulação por ms milissegundos. */
  advance(ms) {
    const steps = Math.round(ms / TICK);
    for (let i = 0; i < steps; i++) this.tick();
  }

  /** Avança até a condição ser verdadeira (ou estourar o limite). Retorna o tempo gasto. */
  until(cond, maxMs = 120000) {
    const start = this.time;
    while (!cond(this)) {
      if (this.time - start > maxMs) throw new Error(`Condição não atingida em ${maxMs / 1000}s`);
      this.tick();
    }
    return this.time - start;
  }

  emptyBucket() { return { requests: 0, ok: 0, errors: 0, latencySum: 0 }; }

  /** Resumo de saúde para o painel. */
  health() {
    const pods = this.list('Pod');
    const last = this.metrics[this.metrics.length - 1];
    return {
      nodes: this.list('Node').length,
      nodesReady: this.list('Node').filter((n) => n.status.ready).length,
      pods: pods.length,
      podsReady: pods.filter((p) => p.status.ready).length,
      rps: last?.rps ?? 0,
      errorRate: last?.errorRate ?? 0,
      latency: last?.latency ?? 0,
      availability: last ? 1 - last.errorRate : 1,
    };
  }
}
