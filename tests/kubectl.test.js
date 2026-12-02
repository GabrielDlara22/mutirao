import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { Cluster } from '../src/sim/cluster.js';
import { run } from '../src/sim/kubectl.js';
import { parseYaml, toYaml } from '../src/sim/yaml.js';
import { parseCpu, parseMem, resolveIntOrPercent, templateHash } from '../src/sim/util.js';

const MANIFEST = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: loja   # app de exemplo
spec:
  replicas: 3
  selector:
    matchLabels:
      app: loja
  strategy:
    rollingUpdate: { maxSurge: 1, maxUnavailable: 0 }
  template:
    metadata:
      labels:
        app: loja
    spec:
      containers:
        - name: loja
          image: loja:v1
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
  - port: 80`;

describe('utilidades', () => {
  test('CPU, memória e porcentagens como no Kubernetes', () => {
    assert.equal(parseCpu('250m'), 250);
    assert.equal(parseCpu('1.5'), 1500);
    assert.equal(parseCpu(2), 2000);
    assert.equal(parseMem('512Mi'), 512);
    assert.equal(parseMem('2Gi'), 2048);
    assert.equal(resolveIntOrPercent('25%', 10, true), 3);
    assert.equal(resolveIntOrPercent('25%', 10, false), 2);
    assert.equal(resolveIntOrPercent(1, 10, true), 1);
  });

  test('hash do template é estável e muda com a imagem', () => {
    const a = { labels: { app: 'x' }, image: 'x:v1', requests: { cpu: 1, memory: 2 } };
    assert.equal(templateHash(a), templateHash(JSON.parse(JSON.stringify(a))));
    assert.notEqual(templateHash(a), templateHash({ ...a, image: 'x:v2' }));
  });
});

describe('YAML', () => {
  test('manifesto real com vários documentos, listas e mapas em linha', () => {
    const [d, s] = parseYaml(MANIFEST);
    assert.equal(d.spec.template.spec.containers[0].image, 'loja:v1');
    assert.equal(d.spec.strategy.rollingUpdate.maxSurge, 1);
    assert.deepEqual(s.spec.ports, [{ port: 80 }]);
  });

  test('ida e volta (toYaml → parseYaml)', () => {
    const obj = { a: 1, b: 'texto: com dois pontos', c: [1, { x: true, y: null }], d: { e: '25%' } };
    assert.deepEqual(parseYaml(toYaml(obj))[0], obj);
  });

  test('erros com número da linha', () => {
    assert.throws(() => parseYaml('a: 1\n\tb: 2'), /linha 2: .*TAB/);
    assert.throws(() => parseYaml('a: 1\na: 2'), /linha 2: chave "a" repetida/);
  });
});

describe('kubectl', () => {
  const sh = (c, l, files) => run(c, l, { files });

  test('apply -f, get, rollout e logs', () => {
    const c = new Cluster();
    assert.equal(sh(c, 'kubectl apply -f app.yaml', { 'app.yaml': MANIFEST }), 'deployment.apps/loja created\nservice/loja created');
    c.advance(8000);
    const pods = sh(c, 'kubectl get pods');
    assert.match(pods, /^NAME\s+READY\s+STATUS\s+RESTARTS\s+AGE/);
    assert.equal((pods.match(/1\/1\s+Running/g) ?? []).length, 3);
    assert.match(sh(c, 'kubectl get svc'), /loja\s+ClusterIP\s+10\.96\.\S+\s+<none>\s+80\/TCP\s+3/);
    assert.match(sh(c, 'k rollout status deployment/loja'), /successfully rolled out/);
    sh(c, 'kubectl set image deployment/loja loja=loja:v2');
    c.advance(1000);
    assert.match(sh(c, 'kubectl rollout status deploy/loja'), /Waiting for deployment "loja" rollout to finish/);
    c.advance(30000);
    assert.match(sh(c, 'kubectl rollout history deployment/loja'), /1\s+loja:v1[\s\S]*2\s+loja:v2/);
    assert.match(sh(c, 'kubectl rollout undo deployment/loja'), /rolled back/);
    c.advance(30000);
    assert.match(sh(c, 'kubectl get deploy -o wide'), /loja\s+3\/3\s+3\s+3\s+\S+\s+loja:v1/);
    const pod = c.list('Pod')[0].metadata.name;
    assert.match(sh(c, `kubectl logs ${pod}`), /servidor ouvindo/);
    assert.match(sh(c, `kubectl describe pod ${pod}`), /Controlled By:\s+ReplicaSet\/loja-/);
  });

  test('scale, drain e top', () => {
    const c = new Cluster();
    sh(c, 'kubectl create deployment loja --image=loja:v1 --replicas=2');
    sh(c, 'kubectl scale deployment/loja --replicas=6');
    c.advance(8000);
    assert.match(sh(c, 'kubectl get deploy'), /loja\s+6\/6/);
    const out = sh(c, 'kubectl drain no-1');
    assert.match(out, /node\/no-1 cordoned[\s\S]*node\/no-1 drained/);
    c.advance(8000);
    assert.ok(c.list('Pod').every((p) => p.spec.nodeName !== 'no-1'));
    assert.match(sh(c, 'kubectl get nodes'), /no-1\s+Ready,SchedulingDisabled/);
    assert.match(sh(c, 'kubectl top nodes'), /NAME\s+CPU\(cores\)\s+CPU%/);
  });

  test('erros no estilo do kubectl, com sugestões', () => {
    const c = new Cluster();
    assert.throws(() => sh(c, 'kubectl get pdos'), /doesn't have a resource type "pdos"[\s\S]*Você quis dizer "pods"/);
    assert.throws(() => sh(c, 'kubectl scael deploy/x'), /unknown command "scael"[\s\S]*scale/);
    assert.throws(() => sh(c, 'kubectl describe pod nada'), /NotFound/);
    assert.throws(() => sh(c, 'kubectl apply -f x.yaml', {}), /does not exist/);
    assert.throws(() => sh(c, 'kubectl apply -f x.yaml', { 'x.yaml': 'kind: Deployment\nmetadata:\n  name: a\nspec:\n  selector:\n    matchLabels:\n      app: a\n  template:\n    metadata:\n      labels:\n        app: b\n    spec:\n      containers:\n        - image: a:1' }), /não bate com os labels/);
    assert.throws(() => sh(c, 'kubeclt get pods'), /Você quis dizer "kubectl"/);
  });

  test('comandos de caos e tráfego', () => {
    const c = new Cluster();
    assert.match(sh(c, 'caos derrubar no-2'), /no-2 saiu do ar/);
    c.advance(5000);
    assert.match(sh(c, 'kubectl get nodes'), /no-2\s+NotReady/);
    assert.match(sh(c, 'no adicionar 4 8Gi'), /no-4 adicionado/);
    assert.match(sh(c, 'trafego 120'), /120 req\/s/);
  });
});
