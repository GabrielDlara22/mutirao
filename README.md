<div align="center">

<img src="icon.svg" width="88" alt="Mutirão" />

# Mutirão

**Um orquestrador de contêineres no estilo Kubernetes, escrito do zero e rodando inteiro no seu navegador.**

Scheduler · ReplicaSets · Deployments com rolling update e rollback · autocura · autoscaler (HPA) · Services com balanceamento · engenharia do caos · `kubectl` · manifestos YAML

[![CI](https://github.com/GabrielDlara22/mutirao/actions/workflows/deploy.yml/badge.svg)](https://github.com/GabrielDlara22/mutirao/actions)
![zero dependências](https://img.shields.io/badge/depend%C3%AAncias-0-22d3ee)
![testes](https://img.shields.io/badge/testes-21%20%2B%20500%20cen%C3%A1rios%20aleat%C3%B3rios-34d399)
![licença](https://img.shields.io/badge/licen%C3%A7a-MIT-818cf8)

### [▶ Abrir a demo](https://gabrieldlara22.github.io/mutirao)

<img src="docs/painel.jpg" alt="Painel do Mutirão" width="900" />

</div>

---

## Por quê?

Todo mundo usa Kubernetes; pouca gente já viu **por dentro** o que acontece quando digita `kubectl set image`. O Mutirão reimplementa as peças centrais do plano de controle (o armazenamento de estado, os *loops de reconciliação*, o scheduler e o kubelet) numa simulação determinística. Você enxerga cada pod nascendo, ficando pronto, recebendo tráfego e morrendo.

Não é um desenho animado: as regras são as mesmas do Kubernetes de verdade. O rolling update respeita `maxSurge`/`maxUnavailable` com as mesmas fórmulas de arredondamento. O HPA usa `⌈atual × uso/alvo⌉` com tolerância de 10% e janela de estabilização. O nó vira `NotReady` quando para de mandar *heartbeat*, e o scheduler devolve a famosa mensagem `0/3 nodes are available: 3 Insufficient cpu`.

## O que dá para fazer

| Cenário (1 clique) | O que você vê |
|---|---|
| 🚀 **Deploy do zero** | `apply` de um manifesto YAML, o scheduler espalhando réplicas entre os nós, imagem sendo baixada, *readiness* |
| 🔄 **Rolling update sem queda** | `loja:v1 → v2` trocando um pod por vez, disponibilidade travada em 100% |
| 🐛 **Deploy quebrado + rollback** | `loja:v3-bug` em `CrashLoopBackOff` com backoff exponencial, rollout **travado** sem derrubar o serviço, `kubectl logs` com o stack trace e `rollout undo` |
| 💥 **Derrubar um nó** | heartbeat some → `NotReady` → endpoints removidos → pods despejados e recriados nos nós saudáveis |
| 📈 **Black Friday** | tráfego ×4, pods saturados, latência subindo, HPA escalando de 3 para 12 réplicas e voltando depois da estabilização |
| 🧱 **Cluster lotado** | 30 réplicas onde só cabem 24, pods `Pending` com `FailedScheduling`, um nó novo resolvendo |
| ⚖️ **Recreate vs Rolling** | a mesma atualização com `strategy: Recreate` e os 503 aparecendo no gráfico |
| 💀 **Matar um pod** | o ReplicaSet percebendo a falta e repondo |

Fora dos cenários, tudo é interativo: terminal `kubectl` completo, editor do `manifesto.yaml`, botões de caos em cada nó, controle de tráfego, velocidade 1×/2×/5× e pausa.

<table>
<tr>
<td><img src="docs/rolling-update.jpg" alt="Rolling update" /><br><sub>Rolling update: v1 (ciano) e v2 (roxo) convivendo, 4/4 prontos</sub></td>
<td><img src="docs/deploy-quebrado.jpg" alt="Deploy quebrado" /><br><sub>v3-bug em CrashLoopBackOff, serviço intacto, logs e rollback</sub></td>
</tr>
<tr>
<td><img src="docs/autoscaler.jpg" alt="Autoscaler" /><br><sub>HPA: pico de tráfego, erros por ~2s, escala para 12 e volta</sub></td>
<td><img src="docs/cluster-lotado.jpg" alt="Cluster lotado" /><br><sub>Pods Pending e o evento FailedScheduling do scheduler</sub></td>
</tr>
</table>

## Rodando

Não precisa instalar nada (zero dependências). Basta ter Node 18+:

```bash
git clone https://github.com/GabrielDlara22/mutirao.git
cd mutirao
npm start        # http://localhost:5173
npm test         # 21 testes + 500 rollouts aleatórios
```

Ou abra direto a [demo no GitHub Pages](https://gabrieldlara22.github.io/mutirao).

### Comandos do terminal

```bash
kubectl get pods -o wide            # também: nodes, deploy, rs, svc, hpa, events, all
kubectl describe pod <nome>         # eventos, condições, carga atual
kubectl apply -f manifesto.yaml     # o arquivo da aba "manifesto.yaml"
kubectl set image deployment/loja loja=loja:v2
kubectl rollout status|history|undo|pause|resume|restart deployment/loja
kubectl scale deployment loja --replicas=10
kubectl autoscale deployment loja --cpu-percent=60 --min=3 --max=12
kubectl cordon|uncordon|drain no-2
kubectl top pods|nodes
kubectl logs <pod>

caos derrubar no-1 | caos religar no-1 | caos matar-pod
trafego 200 | trafego pico 4 40
no adicionar 4 8Gi
ajuda
```

Erros de digitação ganham sugestão, como no kubectl de verdade (`kubectl rolout` → *Did you mean this? rollout*).

## Arquitetura

```mermaid
flowchart LR
  subgraph UI["Navegador (src/ui)"]
    T[Terminal kubectl] --> K
    Y[Editor YAML] --> K
    M[Mapa do cluster / gráficos / eventos]
  end
  K[kubectl.js<br/>parser de comandos] --> A[api.js<br/>validação + apply]
  A --> S[(Estado do cluster<br/>estilo etcd)]
  subgraph CP["Plano de controle: um tick a cada 100 ms simulados"]
    direction TB
    KL[kubelets<br/>ciclo de vida dos pods] --> NC[node controller<br/>heartbeat, NotReady, despejo]
    NC --> DC[deployment controller<br/>rolling update, rollback]
    DC --> RC[replicaset controller<br/>desejado vs atual]
    RC --> SC[scheduler<br/>filtra e pontua nós]
    SC --> TR[tráfego<br/>Service round-robin, filas M/M/1]
    TR --> HPA[HPA<br/>a cada 1 s]
  end
  S <--> CP
  S --> M
```

| Arquivo | Responsabilidade |
|---|---|
| `src/sim/cluster.js` | Armazenamento de objetos, eventos, kubelet (Pending → ContainerCreating → Running → Ready, CrashLoopBackOff com backoff exponencial, Terminating com *grace period*), laço de `tick()` |
| `src/sim/scheduler.js` | *Filter* (nó Ready, não cordoned, CPU/memória livres) + *Score* (menos alocado, penalidade para réplicas do mesmo app no mesmo nó) |
| `src/sim/controllers.js` | Node controller, ReplicaSet controller (com ranking de qual pod apagar primeiro), Deployment controller (RollingUpdate/Recreate, revisões, `revisionHistoryLimit`, *progress deadline*) e HPA |
| `src/sim/traffic.js` | Service balanceando entre endpoints prontos, capacidade proporcional ao CPU *request*, latência por teoria de filas, 503 quando não há endpoint |
| `src/sim/yaml.js` | Parser de YAML (subconjunto: mapas, listas, inline `{}`/`[]`, múltiplos documentos `---`, erros com número da linha) |
| `src/sim/kubectl.js` | ~25 comandos com a saída formatada igual à ferramenta real |
| `src/ui/` | Painel em JS puro: nenhum framework, nenhum build |

A simulação é **determinística** (RNG com semente) e independe da interface: os testes rodam o mesmo código no Node, sem navegador. 10.000 ticks levam ~0,1 s.

## Testes

```bash
npm test
```

- **Scheduler:** espalha réplicas, respeita capacidade, ignora nós cordoned.
- **Autocura:** pod morto é reposto; nó derrubado tem os pods recriados em outro lugar.
- **Teste de propriedade do rolling update:** 40 cenários aleatórios por execução (e 500 na validação) com réplicas, `maxSurge`, `maxUnavailable` e mudanças **no meio do rollout**. Em cada tick ele verifica as invariantes do Kubernetes: nunca menos que `réplicas − maxUnavailable` pods prontos e nunca mais que `réplicas + maxSurge` pods vivos. Ao final, só a imagem nova pode estar rodando.
- **Rollout quebrado:** trava sem derrubar o serviço, emite `ProgressDeadlineExceeded`, e o `rollout undo` recupera.
- **Recreate:** comprova a janela de indisponibilidade.
- **Tráfego:** 503 sem endpoints, latência subindo com a carga, erros por saturação.
- **HPA:** escala para cima sob carga e só desce depois da janela de estabilização.
- **YAML e kubectl:** parsing, erros com linha, fluxo completo de comandos e sugestões de digitação.

A CI roda os testes no Node 18, 20 e 22 e publica no GitHub Pages.

## Limitações (de propósito)

É um simulador educacional: não roda contêineres de verdade, não tem rede entre pods, namespaces, StatefulSets, volumes nem RBAC. O foco está no que faz o Kubernetes ser o Kubernetes: **estado desejado + loops de controle que convergem para ele**.

## Licença

[MIT](LICENSE)
