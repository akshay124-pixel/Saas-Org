/**
 * OpenAI strict structured-output compatibility (used by Codex `--output-schema`, which sends `strict: true`).
 *
 * Strict mode requires every object to declare `additionalProperties: false` and list every property in
 * `required`; optional values must be expressed as nullable types. It also rejects some keywords
 * (e.g. minLength/maxLength) and free-form maps. Our canonical schemas (Zod → JSON Schema) are looser, so
 * adapters convert on the way out and normalize the reply back to the canonical contract on the way in.
 * Full validation still happens against the Zod schemas in orchestration.
 */

type Json = Record<string, unknown>;

/** Keywords strict mode rejects; constraints are still enforced by our own Zod validation afterwards. */
const UNSUPPORTED = new Set([
  "$schema",
  "minLength",
  "maxLength",
  "propertyNames",
  "patternProperties",
  "unevaluatedProperties",
  "minProperties",
  "maxProperties",
  "default",
  "examples",
  "if",
  "then",
  "else",
  "not",
  "contentEncoding",
  "contentMediaType",
]);

const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const types = (s: Json): string[] => (Array.isArray(s.type) ? (s.type as string[]) : typeof s.type === "string" ? [s.type] : []);

/** A free-form map (`z.record`): object with no declared properties and open additionalProperties. */
function isRecordSchema(s: Json): boolean {
  return types(s).includes("object") && !isObj(s.properties) && s.additionalProperties !== false;
}

function nullable(s: Json): Json {
  const t = types(s);
  if (t.includes("null")) return s;
  if (t.length && !("$ref" in s)) {
    const out: Json = { ...s, type: [...t, "null"] };
    if (Array.isArray(s.enum)) out.enum = [...(s.enum as unknown[]), null];
    return out;
  }
  if (Array.isArray(s.anyOf)) return { ...s, anyOf: [...(s.anyOf as unknown[]), { type: "null" }] };
  return { anyOf: [s, { type: "null" }] };
}

/** `{}` / `z.unknown()`: no type, composition, reference, enum or const. Strict mode cannot express "anything". */
function isUntypedSchema(s: Json): boolean {
  return !("type" in s) && !("anyOf" in s) && !("oneOf" in s) && !("allOf" in s) && !("$ref" in s) && !("enum" in s) && !("const" in s) && !isObj(s.properties);
}

function convert(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(convert);
  if (!isObj(node)) return node;
  if (isUntypedSchema(node)) {
    const desc = typeof node.description === "string" ? `${node.description} ` : "";
    return { type: "string", description: `${desc}(JSON-encoded value)`.trim() };
  }
  if (isRecordSchema(node)) {
    const desc = typeof node.description === "string" ? `${node.description} ` : "";
    return { type: "string", description: `${desc}(JSON-encoded object, e.g. "{}")`.trim() };
  }
  const out: Json = {};
  for (const [k, v] of Object.entries(node)) {
    if (UNSUPPORTED.has(k)) continue;
    if (k === "properties" && isObj(v)) out.properties = Object.fromEntries(Object.entries(v).map(([pk, pv]) => [pk, convert(pv)]));
    else if ((k === "definitions" || k === "$defs") && isObj(v)) out[k] = Object.fromEntries(Object.entries(v).map(([dk, dv]) => [dk, convert(dv)]));
    else if (k === "oneOf") out.anyOf = convert(v); // strict supports anyOf, not oneOf
    else if (k === "items" || k === "prefixItems" || k === "anyOf" || k === "allOf" || k === "additionalProperties") out[k] = convert(v);
    else out[k] = v;
  }
  if (isObj(out.properties)) {
    const props = out.properties as Json;
    const required = new Set(Array.isArray(node.required) ? (node.required as string[]) : []);
    for (const key of Object.keys(props)) if (!required.has(key)) props[key] = nullable(props[key] as Json);
    out.required = Object.keys(props);
    out.additionalProperties = false;
  } else if (types(out).includes("object")) {
    out.properties = {};
    out.required = [];
    out.additionalProperties = false;
  }
  return out;
}

/** Converts a canonical JSON Schema into one accepted by OpenAI strict structured outputs. Pure; does not mutate. */
export function toStrictJsonSchema(schema: Json): Json {
  // Strict mode requires the root itself to be an object schema; inline a root-level $ref.
  let root = schema;
  const ref = typeof schema.$ref === "string" ? schema.$ref.match(/^#\/(definitions|\$defs)\/(.+)$/) : null;
  if (ref) {
    const defs = schema[ref[1]!] as Json | undefined;
    const target = defs?.[ref[2]!];
    if (isObj(target)) {
      root = { ...schema, ...target };
      delete root.$ref;
    }
  }
  return convert(root) as Json;
}

/** Lists strict-mode violations (empty when compliant). Used to fail fast instead of sending a doomed request. */
export function strictSchemaIssues(schema: Json): string[] {
  const issues: string[] = [];
  if (!types(schema).includes("object") || "anyOf" in schema || "$ref" in schema) issues.push("schema: root must be a plain object schema");
  const walk = (s: unknown, at: string) => {
    if (Array.isArray(s)) return s.forEach((x, i) => walk(x, `${at}[${i}]`));
    if (!isObj(s)) return;
    for (const k of Object.keys(s)) if (UNSUPPORTED.has(k) || k === "oneOf") issues.push(`${at}: '${k}' is not permitted`);
    const isObjectNode = types(s).includes("object") || isObj(s.properties);
    if (isObjectNode) {
      if (s.additionalProperties !== false) issues.push(`${at}: additionalProperties must be false`);
      const props = isObj(s.properties) ? Object.keys(s.properties) : [];
      const req = new Set(Array.isArray(s.required) ? (s.required as string[]) : []);
      for (const p of props) if (!req.has(p)) issues.push(`${at}.properties.${p}: must be listed in required`);
    }
    if (isObj(s.properties)) for (const [k, v] of Object.entries(s.properties)) walk(v, `${at}.properties.${k}`);
    for (const k of ["definitions", "$defs"]) if (isObj(s[k])) for (const [dk, dv] of Object.entries(s[k] as Json)) walk(dv, `${at}.${k}.${dk}`);
    if (at !== "schema" && isUntypedSchema(s) && !("not" in s)) issues.push(`${at}: schema must declare a type`);
    for (const k of ["items", "prefixItems", "anyOf", "allOf"]) if (k in s) walk(s[k], `${at}.${k}`);
    if (isObj(s.additionalProperties)) walk(s.additionalProperties, `${at}.additionalProperties`);
  };
  walk(schema, "schema");
  return issues;
}

/**
 * Maps a strict-mode reply back onto the canonical schema: drops `null` for optional properties and decodes
 * JSON-encoded free-form maps. Guided by the canonical (non-strict) schema, so required values are untouched.
 */
export function normalizeStrictOutput(schema: Json, value: unknown): unknown {
  const resolve = (s: Json): Json => {
    const ref = typeof s.$ref === "string" ? s.$ref : null;
    const m = ref?.match(/^#\/(definitions|\$defs)\/(.+)$/);
    const target = m ? ((schema[m[1]!] as Json | undefined)?.[m[2]!] as Json | undefined) : undefined;
    return target ?? s;
  };
  const norm = (raw: unknown, v: unknown): unknown => {
    if (!isObj(raw)) return v;
    const s = resolve(raw);
    for (const k of ["anyOf", "oneOf"]) {
      if (Array.isArray(s[k])) {
        const kind = Array.isArray(v) ? "array" : v === null ? "null" : typeof v === "object" ? "object" : typeof v;
        const branch = (s[k] as Json[]).map(resolve).find((b) => types(b).includes(kind) || (kind === "number" && types(b).includes("integer")));
        return branch ? norm(branch, v) : v;
      }
    }
    if (isUntypedSchema(s) && typeof v === "string") {
      try {
        return JSON.parse(v) as unknown;
      } catch {
        return v;
      }
    }
    if (isRecordSchema(s) && typeof v === "string") {
      try {
        const parsed: unknown = JSON.parse(v || "{}");
        return isObj(parsed) ? parsed : { value: parsed };
      } catch {
        return { value: v };
      }
    }
    if (isObj(s.properties) && isObj(v)) {
      const required = new Set(Array.isArray(s.required) ? (s.required as string[]) : []);
      const out: Json = {};
      for (const [k, val] of Object.entries(v)) {
        if (val === null && !required.has(k)) continue;
        const ps = (s.properties as Json)[k];
        out[k] = ps === undefined ? val : norm(ps, val);
      }
      return out;
    }
    if (Array.isArray(v) && isObj(s.items)) return v.map((x) => norm(s.items, x));
    return v;
  };
  return norm(schema, value);
}
