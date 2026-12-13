import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  advanceAnchor,
  appendWithRetry,
  buildNext,
  DuplicateSeqError,
  GENESIS,
  parseJsonl,
  recordHash,
  toJsonl,
  verifyAgainstAnchor,
  verifyChain,
  type LedgerHead,
  type LedgerInput,
  type LedgerRecord,
  type LedgerStore,
} from "../../src/core/ledger";

const T0 = Date.parse("2026-12-01T12:00:00Z");
const input = (i: number): LedgerInput => ({
  at: new Date(T0 + i * 1000).toISOString(),
  event: (["proposed", "approved", "queued", "executed"] as const)[i % 4]!,
  proposalId: `CS-${1 + Math.floor(i / 4)}`,
  actorAccountId: i % 4 === 1 ? "alex" : "mira",
  data: { n: i, issues: ["SHIP-3", "SHIP-9"] },
});

function chain(n: number): LedgerRecord[] {
  const out: LedgerRecord[] = [];
  for (let i = 0; i < n; i++) out.push(buildNext(out.at(-1) ?? null, input(i)));
  return out;
}
const headOf = (rs: LedgerRecord[]): LedgerHead => ({ seq: rs.at(-1)!.seq, hash: rs.at(-1)!.hash });

/** In-memory store that behaves like Forge SQL with seq as PRIMARY KEY (no update/delete). */
class MemStore implements LedgerStore {
  rows = new Map<number, LedgerRecord>();
  /** the anchor (kept outside the rows) */
  head: LedgerHead | null = null;
  raceOnce = 0;
  async readHead() {
    const top = [...this.rows.values()].sort((a, b) => b.seq - a.seq)[0];
    return top ? { seq: top.seq, hash: top.hash } : null;
  }
  async insert(r: LedgerRecord) {
    if (this.raceOnce > 0) {
      this.raceOnce--;
      // someone else appended first
      const other = buildNext(await this.readHead(), { ...input(99), event: "kill_switch" });
      this.rows.set(other.seq, other);
      this.head = { seq: other.seq, hash: other.hash };
    }
    if (this.rows.has(r.seq)) throw new DuplicateSeqError(r.seq);
    this.rows.set(r.seq, r);
  }
  async writeHead(h: LedgerHead) {
    if (!this.head || h.seq > this.head.seq) this.head = h;
  }
  async anchor() {
    return this.head;
  }
  async hashAt(seq: number) {
    return this.rows.get(seq)?.hash ?? null;
  }
}

describe("A-15 hash chain", () => {
  it("a fresh chain of N events verifies, starting from GENESIS with seq 1", () => {
    const rs = chain(12);
    expect(rs[0]).toMatchObject({ seq: 1, prevHash: GENESIS });
    expect(rs[0]!.hash).toBe(recordHash(rs[0]!));
    expect(verifyChain(rs, headOf(rs))).toEqual({ ok: true, count: 12, headHash: rs.at(-1)!.hash });
    expect(verifyChain([])).toEqual({ ok: true, count: 0, headHash: null });
  });

  it("editing any field of any record fails at that seq", () => {
    for (const field of ["at", "event", "proposalId", "actorAccountId", "data"] as const) {
      const rs = chain(8);
      const bad = structuredClone(rs);
      (bad[4] as unknown as Record<string, unknown>)[field] = field === "data" ? { n: 999 } : "tampered";
      const r = verifyChain(bad, headOf(rs));
      expect(r.ok, field).toBe(false);
      expect(r.firstBadSeq, field).toBe(5);
    }
  });

  it("editing a record AND recomputing its hash still breaks the link at the next seq", () => {
    const rs = chain(8);
    const bad = structuredClone(rs);
    bad[3]!.data = { n: -1 };
    bad[3]!.hash = recordHash(bad[3]!);
    expect(verifyChain(bad, headOf(rs))).toMatchObject({ ok: false, firstBadSeq: 5 });
  });

  it("deleting, reordering or inserting a record fails at the right seq", () => {
    const rs = chain(8);
    expect(verifyChain([...rs.slice(0, 3), ...rs.slice(4)], headOf(rs))).toMatchObject({ ok: false, firstBadSeq: 4 });
    expect(verifyChain([rs[0]!, rs[2]!, rs[1]!, ...rs.slice(3)], headOf(rs))).toMatchObject({ ok: false, firstBadSeq: 2 });
    const extra = buildNext(rs[2]!, input(50));
    expect(verifyChain([...rs.slice(0, 3), extra, ...rs.slice(3)], headOf(rs))).toMatchObject({ ok: false, firstBadSeq: 5 });
  });

  it("truncating the end is caught against the head; without a head it can't be", () => {
    const rs = chain(8);
    expect(verifyChain(rs.slice(0, 6), headOf(rs))).toMatchObject({ ok: false, firstBadSeq: 7 });
    expect(verifyChain(rs.slice(0, 6)).ok).toBe(true); // documented limit
  });

  it("a fully re-forged chain passes alone but fails against the anchored head (documented limit)", () => {
    const rs = chain(5);
    const forged: LedgerRecord[] = [];
    for (let i = 0; i < 5; i++) forged.push(buildNext(forged.at(-1) ?? null, { ...input(i), data: { forged: true } }));
    expect(verifyChain(forged).ok).toBe(true);
    expect(verifyChain(forged, headOf(rs))).toMatchObject({ ok: false });
  });

  it("redacts secret-looking keys in data before hashing", () => {
    const r = buildNext(null, { ...input(0), data: { apiToken: "x", nested: { Authorization: "Bearer y", ok: 1 } } });
    expect(r.data).toEqual({ apiToken: "[REDACTED]", nested: { Authorization: "[REDACTED]", ok: 1 } });
  });

  it("refuses unknown events and non-ISO timestamps", () => {
    expect(() => buildNext(null, { ...input(0), event: "deleted" as never })).toThrow();
    expect(() => buildNext(null, { ...input(0), at: "yesterday" })).toThrow();
  });
});

describe("appendWithRetry (optimistic, seq is the primary key)", () => {
  it("appends in order and moves the head", async () => {
    const s = new MemStore();
    for (let i = 0; i < 5; i++) await appendWithRetry(s, input(i));
    const rows = [...s.rows.values()].sort((a, b) => a.seq - b.seq);
    expect(verifyChain(rows, s.head!)).toMatchObject({ ok: true, count: 5 });
  });

  it("re-reads the head and retries when another writer took the seq", async () => {
    const s = new MemStore();
    await appendWithRetry(s, input(0));
    s.raceOnce = 2;
    const r = await appendWithRetry(s, input(1));
    const rows = [...s.rows.values()].sort((a, b) => a.seq - b.seq);
    expect(r.seq).toBe(4);
    expect(verifyChain(rows, s.head!)).toMatchObject({ ok: true, count: 4 });
  });

  it("gives up after the retry budget", async () => {
    const s = new MemStore();
    s.raceOnce = 99;
    await expect(appendWithRetry(s, input(0), 3)).rejects.toThrow(/ledger append failed/);
  });

  it("F-05 keeps recording but leaves the anchor where it is once the stored chain no longer holds it", async () => {
    const s = new MemStore();
    for (let i = 0; i < 4; i++) await appendWithRetry(s, input(i));
    const anchored = { ...s.head! };
    s.rows.delete(4); // truncation by someone with store access
    s.rows.delete(3);
    for (let i = 4; i < 9; i++) await appendWithRetry(s, input(i));
    expect(s.rows.size).toBe(7);
    expect(s.head).toEqual(anchored);
    const rows = [...s.rows.values()].sort((a, b) => a.seq - b.seq);
    expect(verifyAgainstAnchor(rows, s.head)).toMatchObject({ ok: false, firstBadSeq: 4 });
  });

  it("F-05 an anchor behind the stored tip (lost anchor write) is moved on by the next append", async () => {
    const s = new MemStore();
    for (let i = 0; i < 3; i++) await appendWithRetry(s, input(i));
    s.rows.set(4, buildNext(await s.readHead(), input(3))); // inserted, anchor write lost
    expect(s.head!.seq).toBe(3);
    const r = await appendWithRetry(s, input(4));
    expect(s.head).toEqual({ seq: 5, hash: r.hash });
  });
});

describe("F-05 advanceAnchor and verifyAgainstAnchor", () => {
  it("advanceAnchor: first anchor is set; forward only; refused when the anchored row is gone or changed", async () => {
    const s = new MemStore();
    const rs = chain(4);
    for (const r of rs.slice(0, 2)) s.rows.set(r.seq, r);
    expect(await advanceAnchor(s, headOf(rs.slice(0, 2)))).toBe(true);
    expect(await advanceAnchor(s, headOf(rs.slice(0, 1)))).toBe(false);
    s.rows.set(3, rs[2]!);
    expect(await advanceAnchor(s, headOf(rs.slice(0, 3)))).toBe(true);
    s.rows.set(3, { ...rs[2]!, hash: "f".repeat(64) }); // rewritten row (in a real store: delete + insert)
    s.rows.set(4, rs[3]!);
    expect(await advanceAnchor(s, headOf(rs))).toBe(false);
    expect(s.head).toEqual(headOf(rs.slice(0, 3)));
    s.rows.delete(3);
    expect(await advanceAnchor(s, headOf(rs))).toBe(false);
  });

  it("verifyAgainstAnchor: equal → intact; behind with matching row → intact with unanchored count; ahead or mismatched → broken", () => {
    const rs = chain(6);
    expect(verifyAgainstAnchor(rs, null)).toEqual(verifyChain(rs));
    expect(verifyAgainstAnchor(rs, headOf(rs))).toEqual({ ok: true, count: 6, headHash: rs[5]!.hash });
    expect(verifyAgainstAnchor(rs, headOf(rs.slice(0, 4)))).toEqual({ ok: true, count: 6, headHash: rs[5]!.hash, unanchored: 2 });
    expect(verifyAgainstAnchor(rs.slice(0, 4), headOf(rs))).toMatchObject({ ok: false, count: 4, firstBadSeq: 5, error: expect.stringMatching(/truncated/) });
    expect(verifyAgainstAnchor(rs, { seq: 4, hash: "e".repeat(64) })).toMatchObject({ ok: false, firstBadSeq: 4 });
    expect(verifyAgainstAnchor(rs, { seq: 0, hash: GENESIS })).toMatchObject({ ok: false });
    const tampered = rs.map((r) => ({ ...r }));
    tampered[1]!.actorAccountId = "x";
    expect(verifyAgainstAnchor(tampered, headOf(rs.slice(0, 1)))).toMatchObject({ ok: false, firstBadSeq: 2 });
  });

  it("F-05 a truncated-then-regrown chain never verifies, however long it grows", () => {
    const rs = chain(5);
    const anchor = headOf(rs);
    const regrown = rs.slice(0, 3);
    for (let i = 10; i < 20; i++) regrown.push(buildNext(regrown.at(-1)!, input(i)));
    expect(verifyChain(regrown).ok).toBe(true);
    expect(verifyAgainstAnchor(regrown, anchor)).toMatchObject({ ok: false, firstBadSeq: 5 });
  });

  it("verifyChain (the offline tool's check) stays strict about an anchor behind the chain", () => {
    const rs = chain(6);
    expect(verifyChain(rs, headOf(rs.slice(0, 4)))).toMatchObject({ ok: false });
  });
});

describe("JSONL export", () => {
  it("round-trips and keeps the chain verifiable", () => {
    const rs = chain(6);
    const text = toJsonl(rs);
    expect(text.split("\n").filter(Boolean)).toHaveLength(6);
    expect(verifyChain(parseJsonl(text), headOf(rs)).ok).toBe(true);
  });

  it("a non-JSON line is reported with its line number", () => {
    const rs = chain(3);
    const lines = toJsonl(rs).split("\n");
    lines[1] = "{not json";
    expect(() => parseJsonl(lines.join("\n"))).toThrow(/line 2/);
  });
});

describe("A-16 append-only", () => {
  it("the store interface has no update or delete", () => {
    const s: LedgerStore = new MemStore();
    const methods = ["readHead", "insert", "writeHead", "anchor", "hashAt"];
    expect(Object.keys(Object.getOwnPropertyDescriptors(MemStore.prototype)).filter((k) => k !== "constructor").sort()).toEqual(methods.sort());
    expect(s).not.toHaveProperty("update");
  });

  it("no source file updates or deletes ledger rows", () => {
    const files: string[] = [];
    const walk = (d: string) => {
      for (const n of readdirSync(d)) {
        const p = join(d, n);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(ts|tsx)$/.test(n)) files.push(p);
      }
    };
    walk(join(__dirname, "..", "..", "src"));
    for (const f of files) expect(readFileSync(f, "utf8"), f).not.toMatch(/\b(UPDATE\s+ledger|DELETE\s+FROM\s+ledger|TRUNCATE\s+(TABLE\s+)?ledger|DROP\s+TABLE\s+(IF\s+EXISTS\s+)?ledger)\b/i);
  });
});

describe("A-28 tools/verify-ledger.ts", () => {
  const TOOL = join(__dirname, "..", "..", "..", "tools", "verify-ledger.ts");
  const TSX = join(__dirname, "..", "..", "node_modules", ".bin", "tsx");
  const run = (args: string[]) => {
    try {
      return { code: 0, out: execFileSync(TSX, [TOOL, ...args], { encoding: "utf8" }) };
    } catch (e) {
      const err = e as { status: number; stdout: string; stderr: string };
      return { code: err.status, out: `${err.stdout}${err.stderr}` };
    }
  };
  const dir = mkdtempSync(join(tmpdir(), "cs-ledger-"));

  it("exits 0 on an intact export (with and without head)", () => {
    const rs = chain(7);
    const f = join(dir, "ok.jsonl");
    writeFileSync(f, toJsonl(rs));
    const h = headOf(rs);
    expect(run([f])).toMatchObject({ code: 0 });
    const r = run([f, "--head-seq", String(h.seq), "--head-hash", h.hash]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("intact");
  }, 20_000);

  it("exits 1 and names the first bad seq on a tampered export", () => {
    const rs = chain(7);
    const lines = toJsonl(rs).trimEnd().split("\n");
    lines[2] = lines[2]!.replace('"n":2', '"n":20');
    const f = join(dir, "bad.jsonl");
    writeFileSync(f, `${lines.join("\n")}\n`);
    const r = run([f]);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/seq 3/);
  }, 20_000);

  it("exits 2 on usage errors", () => {
    expect(run([]).code).toBe(2);
  }, 20_000);
});
