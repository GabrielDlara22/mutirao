// Leitor de YAML (o subconjunto usado em manifestos do Kubernetes):
// mapas, listas ("- "), escalares (texto, número, booleano, null), aspas, comentários e vários documentos (---).

export class YamlError extends Error {
  constructor(message, line) { super(`linha ${line}: ${message}`); this.line = line; }
}

function scalar(raw, line) {
  let s = raw.trim();
  if (s === '' || s === '~' || s === 'null') return null;
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) return s.slice(1, -1);
  if (s.startsWith('"') || s.startsWith("'")) throw new YamlError('aspas sem fechamento', line);
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (/^-?\d+$/.test(s)) return Number(s);
  if (/^-?\d+\.\d+$/.test(s)) return Number(s);
  if (s.startsWith('{') && s.endsWith('}')) {
    // mapa em linha: { app: loja, tier: web }
    const out = {};
    const body = s.slice(1, -1).trim();
    if (body) for (const part of body.split(',')) {
      const i = part.indexOf(':');
      if (i < 0) throw new YamlError(`item inválido em mapa em linha: ${part.trim()}`, line);
      out[part.slice(0, i).trim()] = scalar(part.slice(i + 1), line);
    }
    return out;
  }
  if (s.startsWith('[') && s.endsWith(']')) {
    const body = s.slice(1, -1).trim();
    return body ? body.split(',').map((x) => scalar(x, line)) : [];
  }
  return s;
}

function stripComment(text) {
  let q = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === q) q = null; continue; }
    if (ch === '"' || ch === "'") q = ch;
    else if (ch === '#' && (i === 0 || /\s/.test(text[i - 1]))) return text.slice(0, i);
  }
  return text;
}

export function parseYaml(text) {
  const docs = [];
  let lines = [];
  const flush = () => {
    const meaningful = lines.filter((l) => l.text.trim());
    if (meaningful.length) docs.push(parseBlock(meaningful));
    lines = [];
  };
  text.split('\n').forEach((raw, i) => {
    if (/^---\s*$/.test(raw)) { flush(); return; }
    if (raw.includes('\t')) throw new YamlError('YAML não aceita TAB para indentar; use espaços', i + 1);
    const t = stripComment(raw).replace(/\s+$/, '');
    lines.push({ indent: t.length - t.trimStart().length, text: t.trimStart(), line: i + 1 });
  });
  flush();
  return docs;
}

function parseBlock(lines) {
  let i = 0;

  function parseNode(indent) {
    const first = lines[i];
    if (first.text.startsWith('- ') || first.text === '-') return parseList(first.indent);
    return parseMap(first.indent);
  }

  function parseList(indent) {
    const out = [];
    while (i < lines.length && lines[i].indent === indent && (lines[i].text.startsWith('- ') || lines[i].text === '-')) {
      const l = lines[i];
      const rest = l.text === '-' ? '' : l.text.slice(2);
      if (!rest.trim()) {
        i++;
        out.push(i < lines.length && lines[i].indent > indent ? parseNode(lines[i].indent) : null);
      } else if (/^[^'"{[][^:]*:(\s|$)/.test(rest)) {
        // "- chave: valor" abre um mapa cujos outros campos vêm indentados
        const itemIndent = indent + 2;
        lines[i] = { indent: itemIndent, text: rest, line: l.line };
        out.push(parseMap(itemIndent));
      } else {
        out.push(scalar(rest, l.line));
        i++;
      }
    }
    return out;
  }

  function parseMap(indent) {
    const out = {};
    while (i < lines.length && lines[i].indent === indent) {
      const l = lines[i];
      if (l.text.startsWith('- ')) throw new YamlError('item de lista no meio de um mapa (confira a indentação)', l.line);
      const m = l.text.match(/^("[^"]*"|'[^']*'|[^:]+?)\s*:(?:\s+(.*)|\s*)$/);
      if (!m) throw new YamlError(`esperava "chave: valor", encontrei "${l.text}"`, l.line);
      const key = m[1].replace(/^["']|["']$/g, '');
      if (key in out) throw new YamlError(`chave "${key}" repetida`, l.line);
      const value = m[2];
      i++;
      if (value !== undefined && value.trim() !== '') out[key] = scalar(value, l.line);
      else if (i < lines.length && lines[i].indent > indent) out[key] = parseNode(lines[i].indent);
      else if (i < lines.length && lines[i].indent === indent && lines[i].text.startsWith('- ')) out[key] = parseList(indent); // lista no mesmo nível
      else out[key] = null;
    }
    if (i < lines.length && lines[i].indent > indent) throw new YamlError('indentação inesperada', lines[i].line);
    return out;
  }

  const result = parseNode(lines[0].indent);
  if (i < lines.length) throw new YamlError('indentação inconsistente', lines[i].line);
  return result;
}

/** Converte objeto em YAML (para `kubectl get ... -o yaml`). */
export function toYaml(v, indent = 0) {
  const pad = ' '.repeat(indent);
  if (Array.isArray(v)) {
    if (!v.length) return '[]';
    return v.map((x) => {
      if (x && typeof x === 'object' && !Array.isArray(x)) {
        const inner = toYaml(x, indent + 2).trimStart();
        return `${pad}- ${inner}`;
      }
      return `${pad}- ${fmt(x)}`;
    }).join('\n');
  }
  if (v && typeof v === 'object') {
    const entries = Object.entries(v).filter(([, x]) => x !== undefined);
    if (!entries.length) return '{}';
    return entries.map(([k, x]) => {
      if (x && typeof x === 'object' && (Array.isArray(x) ? x.length : Object.keys(x).length)) {
        return `${pad}${k}:\n${toYaml(x, Array.isArray(x) ? indent : indent + 2)}`;
      }
      return `${pad}${k}: ${x && typeof x === 'object' ? (Array.isArray(x) ? '[]' : '{}') : fmt(x)}`;
    }).join('\n');
  }
  return pad + fmt(v);
}

function fmt(x) {
  if (x === null) return 'null';
  if (typeof x === 'string' && (/^[\d.]+$/.test(x) || /[:#{}[\],]/.test(x) || x === '' || ['true', 'false', 'null'].includes(x))) return JSON.stringify(x);
  return String(x);
}
