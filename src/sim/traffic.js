// Tráfego: usuários mandando requisições para um Service, que distribui entre os pods prontos.
//
// Cada pod aguenta ~200 req/s por núcleo de CPU reservado. Perto do limite a fila cresce
// e a latência dispara (modelo de fila M/M/1); acima do limite, o excedente vira erro (503/timeout).
import { matches } from './util.js';
import { TICK } from './cluster.js';

export const RPS_PER_CORE = 200;
export const BASE_LATENCY = 25; // ms

export function podCapacity(pod) { return (pod.spec.requests.cpu / 1000) * RPS_PER_CORE; }

export function endpoints(cluster, svc) {
  return cluster.list('Pod').filter((p) =>
    matches(p.metadata.labels, svc.spec.selector) && p.status.ready && !cluster.isTerminating(p)
    && cluster.get('Node', p.spec.nodeName)?.status.ready);
}

export function simulateTraffic(cluster) {
  const tr = cluster.traffic;
  // uso de CPU "de base" decai quando o pod não recebe tráfego
  for (const p of cluster.list('Pod')) { p.sim.rps = 0; p.sim.util = p.status.ready ? 0.03 : 0; }

  const svc = tr.service && cluster.get('Service', tr.service);
  let rps = tr.rps;
  if (tr.spike && cluster.time < tr.spike.until) rps *= tr.spike.factor;
  const dt = TICK / 1000;
  const b = tr.bucket;

  if (svc && rps > 0) {
    const eps = endpoints(cluster, svc);
    const reqs = rps * dt;
    b.requests += reqs;
    if (!eps.length) {
      b.errors += reqs; // ninguém para atender: 503 Service Unavailable
    } else {
      const share = rps / eps.length; // round-robin: cada pod recebe a mesma fatia
      for (const p of eps) {
        const cap = podCapacity(p);
        const util = share / cap;
        p.sim.rps = share;
        p.sim.util = Math.min(1.5, util);
        const served = Math.min(share, cap) * dt;
        b.ok += served;
        b.errors += share * dt - served;
        b.latencySum += served * BASE_LATENCY / Math.max(0.08, 1 - Math.min(util, 0.92));
      }
    }
  }

  if (cluster.time % 1000 === 0) {
    const desired = cluster.list('Deployment').reduce((s, d) => s + d.spec.replicas, 0);
    cluster.metrics.push({
      t: cluster.time,
      rps: Math.round(b.requests),
      ok: Math.round(b.ok),
      errors: Math.round(b.errors),
      errorRate: b.requests > 0 ? b.errors / b.requests : 0,
      latency: b.ok > 0 ? Math.round(b.latencySum / b.ok) : 0,
      ready: cluster.list('Pod').filter((p) => p.status.ready).length,
      desired,
    });
    if (cluster.metrics.length > 600) cluster.metrics.splice(0, cluster.metrics.length - 600);
    tr.bucket = cluster.emptyBucket();
  }
}
