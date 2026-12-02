// Controladores: cada um observa o estado atual e age para chegar ao estado desejado.
import { TIMING } from './cluster.js';
import { templateHash, resolveIntOrPercent } from './util.js';

const live = (cluster, pods) => pods.filter((p) => !cluster.isTerminating(p));

// ---------- Controlador de nós ----------
// Sem heartbeat por 4s → NotReady (tira os pods do balanceamento).
// NotReady por mais 6s → expulsa os pods (o ReplicaSet recria em outro nó).
export function reconcileNodes(cluster) {
  const t = cluster.time;
  for (const node of cluster.list('Node')) {
    const silent = t - node.status.lastHeartbeat;
    if (node.status.ready && silent > TIMING.nodeNotReadyAfter) {
      node.status.ready = false;
      node.status.notReadySince = t;
      cluster.event('Warning', 'NodeNotReady', node, `Nó ${node.metadata.name} parou de responder (sem heartbeat há ${Math.round(silent / 1000)}s)`);
      for (const p of cluster.podsOnNode(node.metadata.name)) p.status.ready = false;
    } else if (!node.status.ready && silent <= TIMING.heartbeat) {
      node.status.ready = true;
      node.status.notReadySince = null;
      cluster.event('Normal', 'NodeReady', node, `Nó ${node.metadata.name} voltou e está pronto`);
    }
    if (!node.status.ready && node.status.notReadySince !== null && t - node.status.notReadySince > TIMING.evictAfter) {
      const pods = cluster.podsOnNode(node.metadata.name);
      if (pods.length) {
        cluster.event('Warning', 'NodeLost', node, `Expulsando ${pods.length} pod(s) do nó ${node.metadata.name}`);
        for (const p of pods) {
          cluster.event('Warning', 'Evicted', p, `Nó ${node.metadata.name} indisponível; o pod será recriado em outro nó`);
          cluster.deletePod(p.metadata.name, { force: true });
        }
      }
    }
  }
}

// ---------- ReplicaSet ----------
// Garante que existam exatamente spec.replicas pods vivos.
export function podDeletionRank(cluster, pod) {
  // quem sai primeiro: não alocado < criando < não pronto < em crash < pronto; empate → o mais novo
  const s = pod.status;
  let r = 4;
  if (!pod.spec.nodeName) r = 0;
  else if (s.phase === 'Pending' || s.phase === 'ContainerCreating') r = 1;
  else if (s.reason === 'CrashLoopBackOff') r = 2;
  else if (!s.ready) r = 3;
  return [r, -pod.metadata.createdAt];
}

export function reconcileReplicaSets(cluster) {
  for (const rs of cluster.list('ReplicaSet')) {
    const pods = live(cluster, cluster.ownedBy('Pod', rs.metadata.name));
    const diff = rs.spec.replicas - pods.length;
    if (diff > 0) {
      const n = Math.min(diff, 20); // criação em rajadas, como o controller real
      for (let i = 0; i < n; i++) cluster.createPod(rs);
      cluster.event('Normal', 'SuccessfulCreate', rs, `Criados ${n} pod(s)`);
    } else if (diff < 0) {
      const victims = pods.sort((a, b) => {
        const [ra, ta] = podDeletionRank(cluster, a), [rb, tb] = podDeletionRank(cluster, b);
        return ra - rb || ta - tb;
      }).slice(0, -diff);
      for (const p of victims) cluster.deletePod(p.metadata.name);
      cluster.event('Normal', 'SuccessfulDelete', rs, `Removidos ${victims.length} pod(s)`);
    }
    const now = live(cluster, cluster.ownedBy('Pod', rs.metadata.name));
    rs.status = { replicas: now.length, readyReplicas: now.filter((p) => p.status.ready).length };
  }
}

// ---------- Deployment ----------
export function strategyBudget(dep) {
  const n = dep.spec.replicas;
  const s = dep.spec.strategy ?? {};
  let surge = resolveIntOrPercent(s.maxSurge ?? '25%', n, true);
  let unavailable = resolveIntOrPercent(s.maxUnavailable ?? '25%', n, false);
  if (surge === 0 && unavailable === 0) unavailable = 1;
  return { surge, unavailable, minAvailable: Math.max(0, n - unavailable), maxTotal: n + surge };
}

function scaleRS(cluster, dep, rs, to) {
  if (rs.spec.replicas === to) return;
  const dir = to > rs.spec.replicas ? 'up' : 'down';
  rs.spec.replicas = to;
  cluster.event('Normal', 'ScalingReplicaSet', dep, `Scaled ${dir} replica set ${rs.metadata.name} to ${to}`);
  dep.sim.lastProgress = cluster.time;
}

export function reconcileDeployments(cluster) {
  for (const dep of cluster.list('Deployment')) {
    const hash = templateHash(dep.spec.template);
    const all = cluster.ownedBy('ReplicaSet', dep.metadata.name).sort((a, b) => a.metadata.revision - b.metadata.revision);
    let newRS = all.find((rs) => rs.metadata.hash === hash);
    const maxRev = Math.max(0, ...all.map((rs) => rs.metadata.revision));
    if (!newRS) {
      const hasOld = all.some((rs) => rs.spec.replicas > 0);
      newRS = cluster.put({
        kind: 'ReplicaSet',
        metadata: { name: `${dep.metadata.name}-${hash}`, hash, owner: dep.metadata.name, revision: maxRev + 1, changeCause: dep.metadata.changeCause, labels: { ...dep.spec.template.labels } },
        spec: { replicas: hasOld && dep.spec.strategy?.type !== 'Recreate' ? 0 : 0, template: structuredCloneSafe(dep.spec.template) },
        status: { replicas: 0, readyReplicas: 0 },
      });
      dep.sim.lastProgress = cluster.time;
      dep.sim.rolloutStart = cluster.time;
      dep.sim.deadlineWarned = false;
      if (maxRev > 0) cluster.event('Normal', 'RolloutStarted', dep, `Nova revisão ${newRS.metadata.revision}: ${dep.spec.template.image}`);
    } else if (newRS.metadata.revision !== maxRev && dep.sim.activeHash !== hash) {
      // rollback para um template antigo: ele vira a revisão mais nova (como no Kubernetes)
      newRS.metadata.revision = maxRev + 1;
      dep.sim.lastProgress = cluster.time;
      dep.sim.rolloutStart = cluster.time;
      dep.sim.deadlineWarned = false;
      cluster.event('Normal', 'RolloutStarted', dep, `Voltando para ${dep.spec.template.image} (revisão ${newRS.metadata.revision})`);
    }
    dep.sim.activeHash = hash;
    const olds = cluster.ownedBy('ReplicaSet', dep.metadata.name).filter((rs) => rs !== newRS).sort((a, b) => a.metadata.revision - b.metadata.revision);
    const want = dep.spec.replicas;

    if (dep.spec.paused) { updateStatus(cluster, dep, newRS, olds); continue; }

    if (dep.spec.strategy?.type === 'Recreate') {
      // derruba tudo primeiro, depois sobe a versão nova (causa indisponibilidade de propósito)
      for (const rs of olds) scaleRS(cluster, dep, rs, 0);
      const oldPods = olds.flatMap((rs) => cluster.ownedBy('Pod', rs.metadata.name));
      if (!oldPods.length) scaleRS(cluster, dep, newRS, want);
    } else {
      const b = strategyBudget(dep);
      const total = () => [newRS, ...olds].reduce((s, rs) => s + rs.spec.replicas, 0);
      // 1) sobe a versão nova até o limite de surge
      if (newRS.spec.replicas > want) scaleRS(cluster, dep, newRS, want);
      else if (newRS.spec.replicas < want) {
        const room = b.maxTotal - total();
        const up = Math.min(room, want - newRS.spec.replicas);
        if (!olds.some((rs) => rs.spec.replicas > 0)) scaleRS(cluster, dep, newRS, want);
        else if (up > 0) scaleRS(cluster, dep, newRS, newRS.spec.replicas + up);
      }
      // 2) desce a versão antiga sem deixar a disponibilidade cair abaixo do mínimo
      const newUnavailable = newRS.spec.replicas - newRS.status.readyReplicas;
      let cleanup = total() - b.minAvailable - newUnavailable;
      for (const rs of olds) { // primeiro remove réplicas antigas que nem estavam prontas
        if (cleanup <= 0) break;
        const unhealthy = rs.spec.replicas - rs.status.readyReplicas;
        const n = Math.min(cleanup, Math.max(0, unhealthy));
        if (n > 0) { scaleRS(cluster, dep, rs, rs.spec.replicas - n); cleanup -= n; }
      }
      const readyNow = [newRS, ...olds].reduce((s, rs) => s + Math.min(rs.spec.replicas, rs.status.readyReplicas), 0);
      let budget = readyNow - b.minAvailable;
      for (const rs of olds) {
        if (budget <= 0) break;
        const n = Math.min(budget, rs.spec.replicas);
        if (n > 0) { scaleRS(cluster, dep, rs, rs.spec.replicas - n); budget -= n; }
      }
    }

    // histórico: mantém só as últimas revisões antigas (vazias)
    const limit = dep.spec.revisionHistoryLimit ?? 10;
    const emptyOld = olds.filter((rs) => rs.spec.replicas === 0 && !cluster.ownedBy('Pod', rs.metadata.name).length);
    for (const rs of emptyOld.slice(0, Math.max(0, emptyOld.length - limit))) cluster.remove('ReplicaSet', rs.metadata.name);

    updateStatus(cluster, dep, newRS, olds);
  }
}

function structuredCloneSafe(o) { return JSON.parse(JSON.stringify(o)); }

function updateStatus(cluster, dep, newRS, olds) {
  const rsAll = [newRS, ...olds];
  const pods = rsAll.flatMap((rs) => live(cluster, cluster.ownedBy('Pod', rs.metadata.name)));
  const ready = pods.filter((p) => p.status.ready).length;
  const updated = live(cluster, cluster.ownedBy('Pod', newRS.metadata.name));
  const prevUpdatedReady = dep.status?.updatedReady ?? 0;
  const updatedReady = updated.filter((p) => p.status.ready).length;
  if (updatedReady > prevUpdatedReady) dep.sim.lastProgress = cluster.time;
  const complete = newRS.spec.replicas === dep.spec.replicas && updatedReady === dep.spec.replicas && pods.length === dep.spec.replicas && olds.every((rs) => rs.spec.replicas === 0);
  const wasComplete = dep.status?.complete;
  dep.status = {
    replicas: pods.length, readyReplicas: ready, updatedReplicas: updated.length, updatedReady,
    availableReplicas: ready, unavailableReplicas: Math.max(0, dep.spec.replicas - ready),
    revision: newRS.metadata.revision, currentRS: newRS.metadata.name, complete,
    stalled: !complete && cluster.time - dep.sim.lastProgress > TIMING.progressDeadline,
  };
  if (complete && !wasComplete && dep.sim.rolloutStart !== undefined) {
    cluster.event('Normal', 'RolloutComplete', dep, `Rollout concluído: ${dep.spec.replicas}/${dep.spec.replicas} réplicas em ${dep.spec.template.image} (${((cluster.time - dep.sim.rolloutStart) / 1000).toFixed(1)}s)`);
  }
  if (dep.status.stalled && !dep.sim.deadlineWarned) {
    dep.sim.deadlineWarned = true;
    cluster.event('Warning', 'ProgressDeadlineExceeded', dep, `Rollout sem progresso há ${TIMING.progressDeadline / 1000}s. Sugestão: kubectl rollout undo deployment/${dep.metadata.name}`);
  }
}

// ---------- HorizontalPodAutoscaler ----------
// desejado = ceil(réplicas_atuais × uso_atual / uso_alvo)  (a fórmula do Kubernetes)
// Sobe rápido; desce devagar (janela de estabilização de 15s) para não ficar oscilando.
export const HPA_WINDOW = 15000;

export function reconcileHPAs(cluster) {
  for (const hpa of cluster.list('HorizontalPodAutoscaler')) {
    const dep = cluster.get('Deployment', hpa.spec.target);
    if (!dep) continue;
    const pods = cluster.podsOf(dep.spec.selector).filter((p) => p.status.ready && !cluster.isTerminating(p));
    const current = dep.spec.replicas;
    if (!pods.length) { hpa.status = { ...hpa.status, current, utilization: null }; continue; }
    const utilization = Math.round((pods.reduce((s, p) => s + p.sim.util, 0) / pods.length) * 100);
    const ratio = utilization / hpa.spec.targetCPU;
    let desired = current;
    if (Math.abs(ratio - 1) > 0.1) desired = Math.ceil(current * ratio);
    desired = Math.min(hpa.spec.max, Math.max(hpa.spec.min, desired));
    hpa.sim.recs = (hpa.sim.recs ?? []).filter((r) => cluster.time - r.t < HPA_WINDOW);
    hpa.sim.recs.push({ t: cluster.time, desired });
    let next = desired;
    if (desired < current) next = Math.max(...hpa.sim.recs.map((r) => r.desired)); // estabilização ao descer
    else if (desired > current) next = Math.min(desired, Math.max(current * 2, current + 4)); // limite de subida
    next = Math.min(hpa.spec.max, Math.max(hpa.spec.min, next));
    if (next !== current) {
      dep.spec.replicas = next;
      cluster.event('Normal', 'SuccessfulRescale', hpa, `New size: ${next}; reason: cpu utilization ${utilization}% ${next > current ? 'above' : 'below'} target ${hpa.spec.targetCPU}%`);
    }
    hpa.status = { current: next, desired, utilization };
  }
}
