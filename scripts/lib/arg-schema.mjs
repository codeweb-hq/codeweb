// MCP-02 / MCP-18: the MCP server checks tool arguments against the SAME inputSchema object it
// publishes in tools/list. Hand-written per-argument checks drifted from the schema (only required
// args were type-checked; {graph: 123} crashed the server), so validation now reads the schema.
//
// This interprets the small JSON Schema subset the server emits, nothing more:
//   leaf:  type (string | integer | boolean), enum, const, pattern, minimum, maximum, minLength,
//          maxLength
//   object: properties, required, additionalProperties:false, dependentRequired, dependentSchemas,
//           not, anyOf, oneOf (the cross-argument keywords appear only in tool-specs.mjs RULES,
//           which the server enforces but never publishes; see the note there)
// Zero imports by design.

const KNOWN = new Set(['type', 'enum', 'const', 'pattern', 'minimum', 'maximum', 'minLength', 'maxLength', 'description',
  'properties', 'required', 'additionalProperties', 'dependentRequired', 'dependentSchemas', 'not', 'anyOf', 'oneOf']);

/** JSON type of a value, as JSON Schema names it ('integer' for whole numbers). */
export const jsonType = (v) => v === null ? 'null' : Array.isArray(v) ? 'array'
  : typeof v === 'number' ? (Number.isInteger(v) ? 'integer' : 'number') : typeof v;

const describe = (v) => {
  const t = jsonType(v);
  if (t === 'string') return JSON.stringify(v.length > 60 ? `${v.slice(0, 57)}...` : v);
  if (t === 'integer' || t === 'number') return `number ${v}`;
  if (t === 'boolean') return `boolean ${v}`;
  return t;
};
const typeOk = (type, v) => type === undefined || jsonType(v) === type || (type === 'number' && typeof v === 'number');

/** What a value of this property schema must be, in words (names the expected type). */
function expected(s) {
  if ('const' in s) return `${JSON.stringify(s.const)} (${jsonType(s.const)})`;
  if (s.enum) return `a ${s.type || 'value'}, one of ${s.enum.map((e) => JSON.stringify(e)).join(', ')}`;
  if (s.type === 'integer') return s.minimum === 0 ? 'a non-negative integer' : 'an integer';
  if (s.type === 'boolean') return 'a boolean (true or false)';
  if (s.type === 'string' && s.pattern) return `a string matching ${s.pattern}`;
  return `a ${s.type}`;
}

/** First problem with one argument value against its property schema, or null. */
export function propertyProblem(name, s, v, { required = false } = {}) {
  const bad = () => `argument ${name} must be ${expected(s)} (got ${describe(v)})`;
  if (!typeOk(s.type, v)) return bad();
  if (s.enum && !s.enum.includes(v)) return bad();
  if ('const' in s && s.const !== v) return bad();
  if (typeof v === 'string') {
    if (s.minLength !== undefined && v.length < s.minLength) return `argument ${name} must be non-empty${required ? '' : ' (omit it to use the default)'}`;
    // Checked before pattern so an oversized value is refused without running any regex over it.
    if (s.maxLength !== undefined && v.length > s.maxLength) return `argument ${name} must be at most ${s.maxLength} characters (got ${v.length})`;
    if (s.pattern !== undefined && !new RegExp(s.pattern, 'u').test(v)) return bad();
  }
  if (typeof v === 'number') {
    if (s.minimum !== undefined && v < s.minimum) return bad();
    if (s.maximum !== undefined && v > s.maximum) return bad();
  }
  return null;
}

const has = (o, k) => Object.hasOwn(o, k);

/** Full verdict of a value against a schema (any keyword in KNOWN). */
export function accepts(s, v) {
  for (const k of Object.keys(s)) if (!KNOWN.has(k)) throw new Error(`arg-schema: unsupported keyword ${k}`);
  if (propertyProblem('', s, v) !== null) return false;
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    for (const k of s.required || []) if (!has(v, k)) return false;
    for (const [k, sub] of Object.entries(s.properties || {})) if (has(v, k) && !accepts(sub, v[k])) return false;
    if (s.additionalProperties === false) for (const k of Object.keys(v)) if (!has(s.properties || {}, k)) return false;
    for (const [k, deps] of Object.entries(s.dependentRequired || {})) if (has(v, k) && deps.some((d) => !has(v, d))) return false;
    for (const [k, sub] of Object.entries(s.dependentSchemas || {})) if (has(v, k) && !accepts(sub, v)) return false;
  }
  if (s.anyOf && !s.anyOf.some((sub) => accepts(sub, v))) return false;
  if (s.oneOf && s.oneOf.filter((sub) => accepts(sub, v)).length !== 1) return false;
  if (s.not && accepts(s.not, v)) return false;
  return true;
}

/**
 * First problem with an arguments object's individual arguments, or null: missing required
 * arguments first, then each present argument against its property schema. Unknown keys are the
 * caller's to report (the server names the nearest valid key); the cross-argument rules are
 * crossArgumentProblem, run after a tool's own worded checks.
 */
export function argumentProblem(schema, args) {
  for (const k of schema.required || []) {
    if (!has(args, k) || args[k] === null) return `missing required argument: ${k}`;
  }
  for (const [k, sub] of Object.entries(schema.properties || {})) {
    if (!has(args, k)) continue;
    const p = propertyProblem(k, sub, args[k], { required: (schema.required || []).includes(k) });
    if (p) return p;
  }
  return null;
}

/** The cross-argument rules alone (dependentRequired, dependentSchemas, not). The message is the
 *  failing subschema's description, so each rule's wording lives beside the rule. */
export function crossArgumentProblem(schema, args) {
  for (const [k, deps] of Object.entries(schema.dependentRequired || {})) {
    if (!has(args, k)) continue;
    const missing = deps.filter((d) => !has(args, d));
    if (missing.length) return `\`${k}\` needs ${missing.map((d) => `\`${d}\``).join(' and ')}`;
  }
  for (const [k, sub] of Object.entries(schema.dependentSchemas || {})) {
    if (has(args, k) && !accepts(sub, args)) return sub.description || `\`${k}\` conflicts with the other arguments`;
  }
  if (schema.not && accepts(schema.not, args)) return schema.not.description || 'this combination of arguments is not allowed';
  return null;
}
