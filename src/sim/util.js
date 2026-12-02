// Utilidades da simulação: números aleatórios reproduzíveis, nomes, recursos, hash.

export function rng(seed = 1) {
  let s = seed >>> 0 || 1;
  return () => {
    s |= 0; s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ALPHA = 'bcdfghjklmnpqrstvwxz2456789';
export function suffix(rand, n = 5) {
  let s = '';
  for (let i = 0; i < n; i++) s += ALPHA[Math.floor(rand() * ALPHA.length)];
  return s;
}

/** Hash curto e estável do template (como o pod-template-hash do Kubernetes). */
export function templateHash(template) {
  const json = JSON.stringify(template, Object.keys(flatten(template)).sort());
  let h = 2166136261;
  for (let i = 0; i < json.length; i++) { h ^= json.charCodeAt(i); h = Math.imul(h, 16777619); }
  h >>>= 0;
  let out = '';
  for (let i = 0; i < 9; i++) { out += ALPHA[h % ALPHA.length]; h = Math.floor(h / ALPHA.length) || (h * 7 + i + 13); }
  return out.slice(0, 9);
}
function flatten(o, acc = {}) {
  if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) { acc[k] = 1; flatten(v, acc); }
  return acc;
}

/** CPU: "250m" -> 250, "1" -> 1000, "1.5" -> 1500 (milicores). */
export function parseCpu(v) {
  if (v === undefined || v === null || v === '') return 0;
  if (typeof v === 'number') return Math.round(v * 1000);
  const s = String(v).trim();
  if (s.endsWith('m')) return Math.round(Number(s.slice(0, -1)));
  const n = Number(s);
  if (Number.isNaN(n)) throw new Error(`Valor de CPU inválido: ${v}`);
  return Math.round(n * 1000);
}

/** Memória: "512Mi" -> 512, "1Gi" -> 1024, "300M" -> ~286 (em MiB). */
export function parseMem(v) {
  if (v === undefined || v === null || v === '') return 0;
  if (typeof v === 'number') return Math.round(v / (1024 * 1024));
  const m = String(v).trim().match(/^(\d+(?:\.\d+)?)\s*(Ki|Mi|Gi|K|M|G)?$/);
  if (!m) throw new Error(`Valor de memória inválido: ${v}`);
  const n = Number(m[1]);
  const mult = { Ki: 1 / 1024, Mi: 1, Gi: 1024, K: 1000 / 1048576, M: 1e6 / 1048576, G: 1e9 / 1048576, undefined: 1 / 1048576 }[m[2]];
  return Math.round(n * mult);
}

export const fmtCpu = (m) => (m % 1000 === 0 ? `${m / 1000}` : `${m}m`);
export const fmtMem = (mi) => (mi >= 1024 && mi % 1024 === 0 ? `${mi / 1024}Gi` : `${mi}Mi`);

/** "25%" ou 1 -> número absoluto (como intstr do Kubernetes). */
export function resolveIntOrPercent(v, total, roundUp) {
  if (typeof v === 'string' && v.endsWith('%')) {
    const x = (Number(v.slice(0, -1)) / 100) * total;
    return roundUp ? Math.ceil(x) : Math.floor(x);
  }
  return Math.max(0, Number(v) || 0);
}

/** Idade no formato do kubectl: 45s, 3m12s, 2h. */
export function age(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 120) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 10) return `${m}m${s % 60}s`;
  if (m < 120) return `${m}m`;
  return `${Math.floor(m / 60)}h`;
}

export const matches = (labels = {}, selector = {}) => Object.entries(selector).every(([k, v]) => labels[k] === v);
