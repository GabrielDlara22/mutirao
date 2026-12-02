// Scheduler: escolhe em qual nó cada pod pendente vai rodar.
//
// 1. FILTRO   — descarta nós que não servem (fora do ar, isolados com cordon, sem CPU/memória livre)
// 2. PONTUAÇÃO — entre os que servem, prefere:
//      • nós mais vazios (LeastAllocated), equilibrando CPU e memória
//      • espalhar réplicas do mesmo app por nós diferentes (se um nó cair, o app sobrevive)
// 3. VÍNCULO  — grava pod.spec.nodeName (o kubelet daquele nó assume dali em diante)

export function filterNodes(cluster, pod) {
  const reasons = {};
  const feasible = [];
  for (const node of cluster.list('Node')) {
    const name = node.metadata.name;
    let why = null;
    if (!node.status.ready) why = 'node(s) were not ready';
    else if (node.spec.unschedulable) why = 'node(s) were unschedulable';
    else {
      const a = cluster.allocated(name);
      if (a.cpu + pod.spec.requests.cpu > node.status.capacity.cpu) why = 'Insufficient cpu';
      else if (a.memory + pod.spec.requests.memory > node.status.capacity.memory) why = 'Insufficient memory';
    }
    if (why) reasons[why] = (reasons[why] ?? 0) + 1;
    else feasible.push(node);
  }
  return { feasible, reasons };
}

export function scoreNode(cluster, pod, node) {
  const a = cluster.allocated(node.metadata.name);
  const cap = node.status.capacity;
  const cpuFree = 1 - (a.cpu + pod.spec.requests.cpu) / cap.cpu;
  const memFree = 1 - (a.memory + pod.spec.requests.memory) / cap.memory;
  const leastAllocated = ((cpuFree + memFree) / 2) * 100;
  // quantas réplicas do mesmo app já estão neste nó
  const app = pod.metadata.labels.app;
  const siblings = cluster.podsOnNode(node.metadata.name).filter((p) => p.metadata.labels.app === app && !cluster.isTerminating(p)).length;
  const spread = -siblings * 40;
  return leastAllocated + spread;
}

export function schedule(cluster) {
  const pending = cluster.list('Pod')
    .filter((p) => !p.spec.nodeName && !cluster.isTerminating(p))
    .sort((a, b) => a.metadata.createdAt - b.metadata.createdAt);
  for (const pod of pending) {
    const { feasible, reasons } = filterNodes(cluster, pod);
    if (!feasible.length) {
      const total = cluster.list('Node').length;
      const detail = Object.entries(reasons).map(([r, n]) => `${n} ${r}`).join(', ');
      const msg = `0/${total} nodes are available: ${detail || 'no nodes'}`;
      if (pod.status.message !== msg || cluster.time - (pod.sim.lastSchedFail ?? -1e9) > 5000) {
        cluster.event('Warning', 'FailedScheduling', pod, msg);
        pod.sim.lastSchedFail = cluster.time;
      }
      pod.status.message = msg;
      pod.status.reason = 'Unschedulable';
      continue;
    }
    let best = feasible[0], bestScore = -Infinity;
    for (const node of feasible) {
      const s = scoreNode(cluster, pod, node);
      if (s > bestScore || (s === bestScore && node.metadata.name < best.metadata.name)) { best = node; bestScore = s; }
    }
    pod.spec.nodeName = best.metadata.name;
    pod.status.reason = null;
    pod.status.message = '';
    cluster.event('Normal', 'Scheduled', pod, `Pod alocado em ${best.metadata.name}`);
  }
}
