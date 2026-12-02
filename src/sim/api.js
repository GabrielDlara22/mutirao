// API do cluster: aplica manifestos (como `kubectl apply`) validando os campos.
import { parseCpu, parseMem } from './util.js';

export class ApiError extends Error {}

function need(cond, msg) { if (!cond) throw new ApiError(msg); }

/** Converte um manifesto Deployment (formato do Kubernetes) no objeto interno. */
function deploymentFrom(m) {
  const name = m.metadata?.name;
  need(name, 'Deployment sem metadata.name');
  const spec = m.spec ?? {};
  const selector = spec.selector?.matchLabels;
  need(selector && Object.keys(selector).length, `Deployment ${name}: faltou spec.selector.matchLabels`);
  const tpl = spec.template ?? {};
  const labels = tpl.metadata?.labels ?? {};
  for (const [k, v] of Object.entries(selector)) {
    need(labels[k] === v, `Deployment ${name}: o selector ${k}=${v} não bate com os labels do template (spec.template.metadata.labels)`);
  }
  const containers = tpl.spec?.containers;
  need(Array.isArray(containers) && containers.length, `Deployment ${name}: faltou spec.template.spec.containers`);
  const c = containers[0];
  need(c.image, `Deployment ${name}: o contêiner precisa de "image"`);
  const req = c.resources?.requests ?? {};
  const requests = { cpu: parseCpu(req.cpu ?? '250m'), memory: parseMem(req.memory ?? '256Mi') };
  need(requests.cpu > 0, `Deployment ${name}: resources.requests.cpu precisa ser maior que zero`);
  const replicas = spec.replicas ?? 1;
  need(Number.isInteger(replicas) && replicas >= 0 && replicas <= 200, `Deployment ${name}: replicas precisa ser um inteiro entre 0 e 200`);
  const st = spec.strategy ?? {};
  return {
    name,
    spec: {
      replicas,
      selector,
      template: { labels, image: String(c.image), requests },
      strategy: { type: st.type ?? 'RollingUpdate', maxSurge: st.rollingUpdate?.maxSurge ?? '25%', maxUnavailable: st.rollingUpdate?.maxUnavailable ?? '25%' },
      revisionHistoryLimit: spec.revisionHistoryLimit ?? 10,
      paused: !!spec.paused,
    },
  };
}

export function apply(cluster, manifest) {
  need(manifest && typeof manifest === 'object', 'Manifesto vazio');
  const kind = manifest.kind;
  need(kind, 'Manifesto sem "kind"');

  if (kind === 'Deployment') {
    const d = deploymentFrom(manifest);
    const existing = cluster.get('Deployment', d.name);
    if (existing) {
      const hpa = cluster.list('HorizontalPodAutoscaler').find((h) => h.spec.target === d.name);
      const replicas = hpa ? existing.spec.replicas : d.spec.replicas; // com HPA, quem manda nas réplicas é ele
      existing.spec = { ...d.spec, replicas };
      if (existing.metadata.changeCause !== manifest.metadata?.annotations?.['kubernetes.io/change-cause']) {
        existing.metadata.changeCause = manifest.metadata?.annotations?.['kubernetes.io/change-cause'];
      }
      return `deployment.apps/${d.name} configured`;
    }
    cluster.put({ kind: 'Deployment', metadata: { name: d.name, labels: manifest.metadata.labels ?? {}, changeCause: manifest.metadata?.annotations?.['kubernetes.io/change-cause'] }, spec: d.spec, status: {}, sim: { lastProgress: cluster.time } });
    return `deployment.apps/${d.name} created`;
  }

  if (kind === 'Service') {
    const name = manifest.metadata?.name;
    need(name, 'Service sem metadata.name');
    const selector = manifest.spec?.selector;
    need(selector && Object.keys(selector).length, `Service ${name}: faltou spec.selector`);
    const port = manifest.spec?.ports?.[0]?.port ?? 80;
    const existed = !!cluster.get('Service', name);
    cluster.put({ kind: 'Service', metadata: { name, createdAt: cluster.get('Service', name)?.metadata.createdAt }, spec: { selector, port, type: manifest.spec?.type ?? 'ClusterIP' }, status: {} });
    if (!cluster.traffic.service) cluster.traffic.service = name;
    return `service/${name} ${existed ? 'configured' : 'created'}`;
  }

  if (kind === 'HorizontalPodAutoscaler') {
    const name = manifest.metadata?.name;
    need(name, 'HorizontalPodAutoscaler sem metadata.name');
    const s = manifest.spec ?? {};
    const target = s.scaleTargetRef?.name;
    need(target, `HPA ${name}: faltou spec.scaleTargetRef.name`);
    need(cluster.get('Deployment', target), `HPA ${name}: o deployment "${target}" não existe`);
    const metric = (s.metrics ?? []).find((x) => x.resource?.name === 'cpu');
    const targetCPU = metric?.resource?.target?.averageUtilization ?? s.targetCPUUtilizationPercentage ?? 70;
    const min = s.minReplicas ?? 1, max = s.maxReplicas;
    need(Number.isInteger(max) && max >= min, `HPA ${name}: maxReplicas precisa ser ≥ minReplicas`);
    const existed = cluster.get('HorizontalPodAutoscaler', name);
    cluster.put({ kind: 'HorizontalPodAutoscaler', metadata: { name, createdAt: existed?.metadata.createdAt }, spec: { target, min, max, targetCPU }, status: existed?.status ?? {}, sim: existed?.sim ?? {} });
    return `horizontalpodautoscaler.autoscaling/${name} ${existed ? 'configured' : 'created'}`;
  }

  throw new ApiError(`Tipo de recurso não suportado: ${kind} (suportados: Deployment, Service, HorizontalPodAutoscaler)`);
}

/** Manifestos de exemplo (o app "loja"). */
export function deploymentManifest({ name = 'loja', image = 'loja:v1', replicas = 3, cpu = '250m', memory = '256Mi', maxSurge = 1, maxUnavailable = 0 } = {}) {
  return {
    apiVersion: 'apps/v1', kind: 'Deployment',
    metadata: { name, labels: { app: name } },
    spec: {
      replicas,
      selector: { matchLabels: { app: name } },
      strategy: { type: 'RollingUpdate', rollingUpdate: { maxSurge, maxUnavailable } },
      template: {
        metadata: { labels: { app: name } },
        spec: { containers: [{ name, image, resources: { requests: { cpu, memory } } }] },
      },
    },
  };
}
