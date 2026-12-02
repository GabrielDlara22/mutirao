# Como contribuir

Obrigado pelo interesse! 🏗️

1. Faça um fork e crie uma branch: `git checkout -b feat/statefulset`
2. Rode `npm test`. **O teste de propriedade do rolling update precisa continuar passando**: ele garante as invariantes de `maxSurge`/`maxUnavailable` em cenários aleatórios.
3. Controller novo? Ele deve ser um *loop de reconciliação* puro (lê o estado desejado, compara com o atual, age) e entrar no `tick()` de `src/sim/cluster.js`.
4. Use [Conventional Commits](https://www.conventionalcommits.org/pt-br/).

## Ideias

- `StatefulSet` com identidade estável e ordem de criação
- `PodDisruptionBudget` respeitado pelo `drain`
- Liveness probes separadas das readiness probes
- Taints, tolerations e node affinity no scheduler
- Cluster autoscaler (adicionar nós quando houver pods Pending)
- Namespaces e `ResourceQuota`
