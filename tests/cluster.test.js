import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { Cluster, TIMING } from '../src/sim/cluster.js';
import { apply, deploymentManifest } from '../src/sim/api.js';
import { strategyBudget, HPA_WINDOW } from '../src/sim/controllers.js';
import { rng } from '../src/sim/util.js';

const svc = { kind: 'Service', metadata: { name: 'loja' }, spec: { selector: { app: 'loja' }, ports: [{ port: 80 }] } };
const live = (c) => c.list('Pod').filter((p) => !c.isTerminating(p));
const ready = (c) => c.list('Pod').filter((p) => p.status.ready).length;
const dep = (c) => c.get('Deployment', 'loja');

function boot(opts = {}, manifest = {}) {
  const c = new Cluster(opts);
  apply(c, deploymentManifest(manifest));
  apply(c, svc);
  c.until((x) => dep(x).status.complete);
  return c;
}

describe('scheduler', () => {
  test('espalha réplicas entre os nós', () => {
    const c = boot({}, { replicas: 3 });
    const nodes = new Set(c.list('Pod').map((p) => p.spec.nodeName));
    assert.equal(nodes.size, 3);
  });

  test('respeita a capacidade e deixa o resto Pending com o motivo', () => {
    const c = new Cluster({ nodes: 2, nodeCpu: '1' });
    apply(c, deploymentManifest({ replicas: 10, cpu: '300m' })); // cabem 3 por nó
    c.advance(10000);
    const pending = c.list('Pod').filter((p) => !p.spec.nodeName);
    assert.equal(pending.length, 4);
    assert.match(pending[0].status.message, /0\/2 nodes are available: 2 Insufficient cpu/);
    for (const n of c.list('Node')) assert.ok(c.allocated(n.metadata.name).cpu <= n.status.capacity.cpu);
    c.addNode('no-3', { cpu: '2' });
    c.until((x) => x.list('Pod').every((p) => p.spec.nodeName));
  });

  test('não agenda em nó isolado (cordon)', () => {
    const c = new Cluster();
    c.get('Node', 'no-2').spec.unschedulable = true;
    apply(c, deploymentManifest({ replicas: 6 }));
    c.advance(3000);
    assert.ok(c.list('Pod').every((p) => p.spec.nodeName !== 'no-2'));
  });
});

describe('autocura', () => {
  test('pod morto é recriado pelo ReplicaSet', () => {
    const c = boot();
    const victim = c.list('Pod')[0].metadata.name;
    c.deletePod(victim, { force: true });
    c.until((x) => ready(x) === 3 && live(x).length === 3);
    assert.ok(!c.get('Pod', victim));
  });

  test('nó que cai: NotReady em ~4s, pods recriados em outros nós', () => {
    const c = boot({}, { replicas: 6 });
    c.crashNode('no-1');
    const tNotReady = c.until((x) => !x.get('Node', 'no-1').status.ready);
    assert.ok(tNotReady >= TIMING.nodeNotReadyAfter && tNotReady <= TIMING.nodeNotReadyAfter + 1000);
    c.until((x) => ready(x) === 6 && x.list('Pod').every((p) => p.spec.nodeName !== 'no-1'), 30000);
    assert.ok(c.events.some((e) => e.reason === 'NodeLost'));
    c.recoverNode('no-1');
    c.until((x) => x.get('Node', 'no-1').status.ready);
  });
});

describe('rolling update', () => {
  test('propriedade: em 40 cenários aleatórios, nunca fica abaixo do mínimo nem acima do máximo', () => {
    const rand = rng(99);
    for (let k = 0; k < 40; k++) {
      const replicas = 1 + Math.floor(rand() * 9);
      const pick = () => (rand() < 0.5 ? Math.floor(rand() * 3) : `${[0, 25, 50, 100][Math.floor(rand() * 4)]}%`);
      const m = { replicas, maxSurge: pick(), maxUnavailable: pick() };
      const c = boot({ seed: k + 1, nodes: 4 }, m);
      apply(c, deploymentManifest({ ...m, image: 'loja:v2' }));
      const b = strategyBudget(dep(c));
      let minReady = Infinity, maxLive = 0;
      c.until((x) => {
        minReady = Math.min(minReady, ready(x));
        maxLive = Math.max(maxLive, live(x).length);
        return dep(x).status.complete && dep(x).status.revision === 2;
      }, 180000);
      assert.ok(minReady >= b.minAvailable, `cenário ${JSON.stringify(m)}: ${minReady} prontos < mínimo ${b.minAvailable}`);
      assert.ok(maxLive <= b.maxTotal, `cenário ${JSON.stringify(m)}: ${maxLive} pods > máximo ${b.maxTotal}`);
      assert.ok(live(c).every((p) => p.spec.image === 'loja:v2'), 'só sobram pods novos (os antigos estão em Terminating)');
    }
  });

  test('versão quebrada: o rollout trava sem derrubar o serviço; undo restaura', () => {
    const c = boot({}, { replicas: 4, maxSurge: 1, maxUnavailable: 1 });
    c.traffic.rps = 100;
    apply(c, deploymentManifest({ replicas: 4, maxSurge: 1, maxUnavailable: 1, image: 'loja:v3-bug' }));
    let minReady = Infinity;
    for (let i = 0; i < 400; i++) { c.tick(); minReady = Math.min(minReady, ready(c)); }
    assert.ok(minReady >= 3, `prontos caiu para ${minReady}`);
    assert.equal(dep(c).status.complete, false);
    assert.ok(c.list('Pod').some((p) => p.status.reason === 'CrashLoopBackOff'));
    assert.ok(c.events.some((e) => e.reason === 'ProgressDeadlineExceeded'));
    const last = c.metrics.at(-1);
    assert.equal(last.errors, 0, 'o tráfego continua sendo atendido pela versão antiga');
    // rollback
    const old = c.ownedBy('ReplicaSet', 'loja').find((r) => r.spec.template.image === 'loja:v1');
    dep(c).spec.template = JSON.parse(JSON.stringify(old.spec.template));
    c.until((x) => dep(x).status.complete);
    assert.ok(c.list('Pod').every((p) => p.spec.image === 'loja:v1' && p.status.ready));
  });

  test('estratégia Recreate derruba tudo antes de subir a nova (há indisponibilidade)', () => {
    const c = boot();
    const d = dep(c);
    d.spec.strategy = { type: 'Recreate' };
    d.spec.template = { ...d.spec.template, image: 'loja:v2' };
    let sawZero = false;
    c.until((x) => { if (ready(x) === 0) sawZero = true; return dep(x).status.complete && x.list('Pod').every((p) => p.spec.image === 'loja:v2'); });
    assert.ok(sawZero);
  });

  test('histórico limitado de ReplicaSets', () => {
    const c = boot();
    dep(c).spec.revisionHistoryLimit = 2;
    for (let v = 2; v <= 6; v++) { dep(c).spec.template = { ...dep(c).spec.template, image: `loja:v${v}` }; c.until((x) => dep(x).status.complete && x.list('Pod').every((p) => p.spec.image === `loja:v${v}`)); }
    c.advance(1000);
    assert.equal(c.ownedBy('ReplicaSet', 'loja').length, 3); // atual + 2 antigas
  });
});

describe('tráfego e autoscaler', () => {
  test('sem pods prontos, todas as requisições falham (503)', () => {
    const c = new Cluster();
    apply(c, svc);
    c.traffic.rps = 50;
    c.advance(2000);
    assert.equal(c.metrics.at(-1).errorRate, 1);
  });

  test('latência sobe com a utilização; acima da capacidade vira erro', () => {
    const c = boot({}, { replicas: 2 }); // capacidade = 2 × 50 req/s
    c.traffic.rps = 40; c.advance(2000);
    const low = c.metrics.at(-1);
    c.traffic.rps = 90; c.advance(2000);
    const high = c.metrics.at(-1);
    c.traffic.rps = 200; c.advance(2000);
    const over = c.metrics.at(-1);
    assert.ok(high.latency > low.latency * 2);
    assert.equal(low.errors + high.errors, 0);
    assert.ok(Math.abs(over.errorRate - 0.5) < 0.02);
  });

  test('HPA sobe rápido com pico e desce devagar (janela de estabilização)', () => {
    const c = boot({ nodes: 4 }, { replicas: 2 });
    apply(c, { kind: 'HorizontalPodAutoscaler', metadata: { name: 'loja' }, spec: { scaleTargetRef: { name: 'loja' }, minReplicas: 2, maxReplicas: 10, metrics: [{ resource: { name: 'cpu', target: { averageUtilization: 50 } } }] } });
    c.traffic.rps = 300;
    c.until((x) => dep(x).spec.replicas >= 6, 20000);
    c.until((x) => x.metrics.at(-1).errors === 0 && dep(x).status.complete, 40000);
    c.traffic.rps = 20;
    const before = dep(c).spec.replicas;
    c.advance(HPA_WINDOW - 3000);
    assert.equal(dep(c).spec.replicas, before, 'não pode descer antes da janela de estabilização');
    c.until((x) => dep(x).spec.replicas === 2, 60000);
    assert.ok(c.events.some((e) => e.reason === 'SuccessfulRescale'));
  });
});
