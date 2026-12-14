import { InterfaceNameSchema, type CodeEvidence, type EvidenceRef } from '../schema/pack.js';
import type { Source, Token } from './source-tokens.js';

interface Field {
  name: string;
  start: number;
  end: number;
}
export interface Registration {
  ref: EvidenceRef;
  kind: CodeEvidence['kind'];
  name: string;
  handler: string;
  inputs?: string[];
  constants: string[];
}
export interface Definition {
  name: string;
  ref: EvidenceRef;
  parent?: string;
  inputs?: string[];
}

function op(tokens: Token[], i: number) {
  const t = tokens[i];
  return t && !t.literal ? t.value : '';
}

function fields(tokens: Token[], open: number): Field[] | undefined {
  if (op(tokens, open) !== '{') return;
  const close = tokens[open]?.close;
  if (close === undefined) return;
  const result: Field[] = [];
  for (let i = open + 1; i < close;) {
    const name = tokens[i]!.value;
    if (!/^[\w$-]+$/.test(name) || op(tokens, i + 1) !== ':') return;
    const start = i + 2;
    i = start;
    while (i < close && op(tokens, i) !== ',') i = (tokens[i]!.close ?? i) + 1;
    if (i === start) return;
    result.push({ name, start, end: i });
    i++;
  }
  return result;
}

function cite(source: Source, role: EvidenceRef['role'], i: number, end?: number): EvidenceRef {
  const line = source.tokens[i]!.line;
  const last = end === undefined ? line : source.tokens[end]?.line ?? line;
  return { role, path: source.path, line, ...(last > line ? { end: last } : {}) };
}

// Recognize a literal parameter map, not an evaluated schema. Spreads,
// computed properties and imported factories are deliberately unresolved.
function tool(source: Source, i: number, name: string, close: number): Registration {
  const t = source.tokens;
  const options = i + 4;
  const shape = fields(t, options)?.find((f) => f.name === 'inputSchema');
  const at = shape?.start;
  const object = at !== undefined && op(t, at) === 'z' && op(t, at + 1) === '.' &&
    ['object', 'strictObject'].includes(op(t, at + 2)) && op(t, at + 3) === '(' ? at + 4 : at;
  const params = shape && object !== undefined &&
    t[object]?.close === shape.end - (object === at ? 1 : 2) ? fields(t, object) : undefined;
  const ref = cite(source, 'registration', i, object !== undefined ? t[object]?.close : undefined);
  const constants = new Set<string>();
  const inputs = params?.map((p) => p.name);
  if (params) {
    const limits: string[] = [];
    for (const field of params) {
      for (let j = field.start; j + 4 < field.end; j++) {
        const method = op(t, j + 1);
        const value = op(t, j + 3);
        if (op(t, j) !== '.' || !['max', 'default'].includes(method) ||
            op(t, j + 2) !== '(' || op(t, j + 4) !== ')' || !/^(?:[\d_]+|[A-Z][A-Z_\d]+)$/.test(value)) continue;
        if (/^[A-Z]/.test(value)) constants.add(value);
        limits.push(field.name + '.' + method + '=' + value);
      }
    }
    ref.detail = ['inputs [' + inputs!.join(', ') + ']', ...limits].join(' ');
  }
  const callback = (t[options]?.close ?? options) + 2;
  const last = op(t, close - 1) === ',' ? close - 1 : close;
  const camel = name.replace(/[-_]([a-z])/g, (_, letter: string) => letter.toUpperCase());
  let handler = '';
  if (callback + 1 === last) handler = op(t, callback);
  if (callback + 3 === last && op(t, callback + 1) === '.') handler = op(t, callback + 2);
  for (let j = callback; j < close; j++) {
    if (op(t, j) === '.' && op(t, j + 2) === '(' && op(t, j + 1) === camel) handler = camel;
    if (op(t, j) === 'handlers' && op(t, j + 1) === '.' && op(t, j + 3) === '(') {
      handler = op(t, j + 2);
      break;
    }
  }
  return { kind: 'tool', ref, name, handler, inputs, constants: [...constants] };
}

function command(source: Source, i: number, name: string, close: number): Registration {
  const t = source.tokens;
  const flags = new Set<string>();
  let handler = '';
  let last = close;
  const python = op(t, i) === 'add_parser';
  const variable = op(t, i - 4);
  for (let j = close + 1; j < t.length;) {
    if (python && op(t, j++) !== variable) break;
    if (op(t, j) !== '.' || op(t, j + 2) !== '(' || !t[j + 2]!.close) break;
    const method = op(t, j + 1);
    if (['command', 'add_parser'].includes(method)) break;
    if (['option', 'requiredOption', 'add_argument'].includes(method)) {
      const flag = t[j + 3];
      const long = flag?.literal && flag.value.match(/--[\w-]+/);
      if (long) flags.add(long[0]);
    }
    if (method === 'action') handler = op(t, j + 3);
    last = t[j + 2]!.close!;
    j = last + 1;
  }
  const ref = cite(source, 'registration', i, last);
  if (flags.size) ref.detail = [...flags].join(' ');
  return { kind: 'command', name, handler, ref, constants: [] };
}

export function registrations(source: Source): Registration[] {
  const t = source.tokens;
  const result: Registration[] = [];
  if (source.test) return result;
  for (let i = 2; i < t.length; i++) {
    if (op(t, i - 1) !== '.' || op(t, i + 1) !== '(' || !t[i + 2]?.literal) continue;
    const close = t[i + 1]!.close;
    if (!close || ![',', ')'].includes(op(t, i + 3))) continue;
    const method = op(t, i);
    const raw = t[i + 2]!.value;
    const name = method === 'command' ? raw.split(/\s+/)[0]! : raw;
    if (!InterfaceNameSchema.safeParse(name).success) continue;
    if (method === 'registerTool') result.push(tool(source, i, name, close));
    else if (['command', 'add_parser'].includes(method)) result.push(command(source, i, name, close));
    else if (/^(?:get|put|post|delete|patch)$/.test(method) && name.startsWith('/') &&
             /^(?:app|api|server|router)$/i.test(op(t, i - 2))) {
      const ref = cite(source, 'registration', i, close);
      ref.detail = method.toUpperCase();
      const handler = op(t, close - 1);
      result.push({ kind: 'route', name, ref, handler: /^\w+$/.test(handler) ? handler : '', constants: [] });
    }
  }
  return result;
}

/** Follow direct function -> Schema.parse -> Base.extend links by exact identifier.
 * A second definition is ambiguous, so callers never pick the first by file order. */
export function definitions(source: Source, names: Set<string>): Definition[] {
  const t = source.tokens;
  const out: Definition[] = [];
  for (let i = 0; i < t.length; i++) {
    const name = op(t, i);
    if (!names.has(name)) continue;
    const prev = op(t, i - 1);
    const declared = /^(?:const|let|var)$/.test(prev) && op(t, i + 1) === '=';
    if (declared && /^\d[\d_]*$/.test(op(t, i + 2)) &&
        (op(t, i + 3) === ';' || op(t, i + 3) === 'as' || !t[i + 3] || t[i + 3]!.line > t[i]!.line)) {
      out.push({ name, ref: { ...cite(source, 'constant', i), detail: name + '=' + op(t, i + 2) } });
      continue;
    }
    if (declared && op(t, i + 3) === '.' && /^(?:object|strictObject|extend)$/.test(op(t, i + 4)) &&
        op(t, i + 5) === '(') {
      const params = fields(t, i + 6);
      const parent = op(t, i + 4) === 'extend' ? op(t, i + 2) : undefined;
      const ref = cite(source, 'schema', i, t[i + 6]?.close);
      out.push({ name, ref: { ...ref, detail: name }, parent, inputs: params?.map((p) => p.name) });
      continue;
    }
    const afterArgs = (t[i + 1]?.close ?? i) + 1;
    const method = op(t, i + 1) === '(' && (['async', 'function', 'def'].includes(prev) ||
      (['{', ','].includes(prev) && op(t, afterArgs) === '{'));
    const arrow = (declared || op(t, i + 1) === ':') && ['async', '('].includes(op(t, i + 2));
    if (!method && !arrow) continue;
    if (arrow) {
      const arg = op(t, i + 2) === 'async' ? i + 3 : i + 2;
      const end = t[arg]?.close ?? arg;
      if (op(t, end + 1) !== '=>' || (!declared && op(t, end + 2) !== '{')) continue;
    }
    const e = Math.min(i + 100, t.length);
    let schema: string | undefined;
    for (let j = i + 2; j < e; j++) {
      if (op(t, j) === '}' || op(t, j) === 'function') break;
      if (/Schema$/.test(op(t, j)) && op(t, j + 1) === '.' && /^(?:parse|safeParse)$/.test(op(t, j + 2))) {
        schema = op(t, j);
        break;
      }
    }
    out.push({ name, ref: { ...cite(source, 'handler', i), detail: name }, parent: schema });
  }
  return out;
}
