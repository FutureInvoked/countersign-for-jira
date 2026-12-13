/**
 * Canonical JSON: the one byte form every hash in Countersign is computed over.
 *
 * - object keys sorted (by UTF-16 code unit, like Array.prototype.sort), no whitespace;
 * - strings and keys normalised to NFC, so visually identical text hashes the same;
 * - undefined object members are omitted (as JSON.stringify does);
 * - anything JSON can't represent exactly is refused: NaN/Infinity, bigint, functions,
 *   symbols, Dates, Maps/Sets/class instances, undefined inside arrays, and cycles.
 *
 * Ported in spirit from Cash Desk's approval hash (reference/cash-desk/approval.py).
 * Pure: no @forge imports.
 */
export class CanonicalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CanonicalError";
  }
}

export function canonical(value: unknown): string {
  return write(value, "$", new Set<object>());
}

function write(v: unknown, path: string, stack: Set<object>): string {
  if (v === null) return "null";
  switch (typeof v) {
    case "boolean":
      return v ? "true" : "false";
    case "number":
      if (!Number.isFinite(v)) throw new CanonicalError(`${path}: non-finite number`);
      return JSON.stringify(Object.is(v, -0) ? 0 : v);
    case "string":
      return JSON.stringify(v.normalize("NFC"));
    case "object":
      break;
    default:
      throw new CanonicalError(`${path}: ${typeof v} is not JSON`);
  }
  const obj = v as object;
  if (stack.has(obj)) throw new CanonicalError(`${path}: cycle`);
  stack.add(obj);
  try {
    if (Array.isArray(obj)) {
      return `[${obj
        .map((item, i) => {
          if (item === undefined) throw new CanonicalError(`${path}[${i}]: undefined in array`);
          return write(item, `${path}[${i}]`, stack);
        })
        .join(",")}]`;
    }
    const proto = Object.getPrototypeOf(obj);
    if (proto !== Object.prototype && proto !== null) {
      throw new CanonicalError(`${path}: only plain objects are allowed (got ${proto?.constructor?.name ?? "unknown"})`);
    }
    const entries: Array<[string, unknown]> = [];
    const seen = new Set<string>();
    for (const [k, val] of Object.entries(obj)) {
      if (val === undefined) continue;
      const nk = k.normalize("NFC");
      if (seen.has(nk)) throw new CanonicalError(`${path}: keys collide after NFC normalisation (${JSON.stringify(nk)})`);
      seen.add(nk);
      entries.push([nk, val]);
    }
    entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, val]) => `${JSON.stringify(k)}:${write(val, `${path}.${k}`, stack)}`).join(",")}}`;
  } finally {
    stack.delete(obj);
  }
}
