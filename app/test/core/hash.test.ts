import { describe, expect, it } from "vitest";
import { canonical, CanonicalError } from "../../src/core/canonical";
import { payloadHash, sha256Hex, type PayloadParts } from "../../src/core/hash";

/** Small seeded PRNG so the property tests are reproducible without extra deps. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

function randomJson(r: () => number, depth = 0): Json {
  const pick = Math.floor(r() * (depth > 2 ? 4 : 6));
  switch (pick) {
    case 0: return null;
    case 1: return r() < 0.5;
    case 2: return Math.floor(r() * 2000) - 1000;
    case 3: return `s${Math.floor(r() * 1e6).toString(36)}`;
    case 4: return Array.from({ length: Math.floor(r() * 4) }, () => randomJson(r, depth + 1));
    default: {
      const o: Record<string, Json> = {};
      for (let i = 0; i < Math.floor(r() * 5); i++) o[`k${Math.floor(r() * 50)}`] = randomJson(r, depth + 1);
      return o;
    }
  }
}

/** Same object with keys inserted in reverse order at every level. */
function reorder(v: Json): Json {
  if (Array.isArray(v)) return v.map(reorder);
  if (v && typeof v === "object") {
    const out: Record<string, Json> = {};
    for (const k of Object.keys(v).reverse()) out[k] = reorder(v[k] as Json);
    return out;
  }
  return v;
}

describe("A-01 canonical()", () => {
  it("is byte-identical for equal objects regardless of key order (200 random cases)", () => {
    const r = rng(42);
    for (let i = 0; i < 200; i++) {
      const v = randomJson(r);
      expect(canonical(reorder(v))).toBe(canonical(v));
    }
  });

  it("round-trips: parsing the canonical form gives an equal value", () => {
    const r = rng(7);
    for (let i = 0; i < 100; i++) {
      const v = randomJson(r);
      expect(JSON.parse(canonical(v))).toEqual(v);
    }
  });

  it("changes for any change in a value", () => {
    const base = { op: "transition", issues: ["SHIP-3", "SHIP-9"], to: { id: "31" }, n: 1, ok: true, x: null };
    const variants = [
      { ...base, op: "edit_field" },
      { ...base, issues: ["SHIP-3", "SHIP-10"] },
      { ...base, issues: ["SHIP-9", "SHIP-3"] }, // array order matters
      { ...base, to: { id: "32" } },
      { ...base, n: 2 },
      { ...base, ok: false },
      { ...base, x: 0 },
      { ...base, extra: 1 },
      { ...base, n: "1" }, // type matters
    ];
    const c = canonical(base);
    for (const v of variants) expect(canonical(v)).not.toBe(c);
  });

  it("has a fixed vector (sorted keys, no whitespace)", () => {
    expect(canonical({ b: [2, { d: 1, c: "x" }], a: null })).toBe('{"a":null,"b":[2,{"c":"x","d":1}]}');
  });

  it("normalises strings and keys to NFC so visually identical text hashes the same", () => {
    const composed = "é"; // é
    const decomposed = "é";
    expect(canonical({ [decomposed]: decomposed })).toBe(canonical({ [composed]: composed }));
  });

  it("omits undefined object members like JSON, but refuses values JSON can't represent", () => {
    expect(canonical({ a: 1, b: undefined })).toBe('{"a":1}');
    for (const bad of [NaN, Infinity, -Infinity, 10n, () => 1, Symbol("x"), new Date(0), new Map()]) {
      expect(() => canonical({ v: bad as unknown })).toThrow(CanonicalError);
    }
    expect(() => canonical([undefined])).toThrow(CanonicalError);
  });

  it("refuses cycles", () => {
    const a: Record<string, unknown> = {};
    a.self = a;
    expect(() => canonical(a)).toThrow(CanonicalError);
  });
});

describe("sha256Hex", () => {
  it("matches the standard test vector", () => {
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});

describe("A-02 payloadHash()", () => {
  const base: PayloadParts & { reason: string; evidence: string[] } = {
    opType: "transition",
    ops: [
      { method: "POST", path: "/rest/api/3/issue/SHIP-3/transitions", body: { transition: { id: "31" } } },
      { method: "POST", path: "/rest/api/3/issue/SHIP-9/transitions", body: { transition: { id: "31" } } },
    ],
    preconditions: [
      { issueKey: "SHIP-3", updated: "2026-11-09T10:00:00.000+0000", status: "Resolved" },
      { issueKey: "SHIP-9", updated: "2026-11-09T10:05:00.000+0000", status: "Resolved" },
    ],
    reason: "Both are resolved and verified in QA",
    evidence: ["ev-1", "ev-2"],
  };
  const h = payloadHash(base);

  it("is a 64-char lowercase hex digest and stable across key order", () => {
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    const reordered = { evidence: base.evidence, reason: base.reason, preconditions: base.preconditions, ops: base.ops, opType: base.opType };
    expect(payloadHash(reordered)).toBe(h);
  });

  it("changes when the op type, any op field, issue key, target value or precondition changes", () => {
    const clone = () => structuredClone(base);
    const mutations: Array<(p: typeof base) => void> = [
      (p) => { p.opType = "edit_field"; },
      (p) => { p.ops[0]!.method = "PUT"; },
      (p) => { p.ops[0]!.path = "/rest/api/3/issue/SHIP-4/transitions"; },
      (p) => { (p.ops[1]!.body as { transition: { id: string } }).transition.id = "41"; },
      (p) => { p.ops.pop(); },
      (p) => { p.ops.reverse(); },
      (p) => { p.preconditions[0]!.updated = "2026-11-09T10:00:01.000+0000"; },
      (p) => { p.preconditions[1]!.status = "Done"; },
      (p) => { p.preconditions[0]!.issueKey = "SHIP-30"; },
    ];
    for (const m of mutations) {
      const p = clone();
      m(p);
      expect(payloadHash(p)).not.toBe(h);
    }
  });

  it("does NOT change when only the reason or the evidence changes", () => {
    const otherWords = { ...base, reason: "different words" };
    const noEvidence = { ...base, evidence: [] };
    expect(payloadHash(otherWords)).toBe(h);
    expect(payloadHash(noEvidence)).toBe(h);
  });

  it("is domain-separated from a plain hash of the same parts", () => {
    expect(h).not.toBe(sha256Hex(canonical({ opType: base.opType, ops: base.ops, preconditions: base.preconditions })));
  });
});
