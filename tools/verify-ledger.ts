/**
 * Verify an exported Countersign ledger (JSONL) without any Atlassian access.
 *
 *   npx tsx tools/verify-ledger.ts <ledger.jsonl> [--head-seq N --head-hash HEX]
 *
 * Exit codes: 0 intact, 1 broken (prints the first bad seq), 2 usage or read error.
 * Pass the head shown with the export (the app's KVS anchor) to also catch a truncated tail
 * or a re-forged chain. The head check here is strict: if the export holds entries newer than
 * the anchor (a lost or raced anchor write; the app shows them as "not anchored yet"), this
 * reports a mismatch; export again after the next ledger entry.
 */
import { readFileSync } from "node:fs";
import { parseJsonl, verifyChain, type LedgerHead } from "../app/src/core/ledger";

function usage(msg?: string): never {
  if (msg) console.error(msg);
  console.error("usage: verify-ledger <ledger.jsonl> [--head-seq N --head-hash HEX]");
  process.exit(2);
}

const args = process.argv.slice(2);
const file = args.find((a, i) => !a.startsWith("--") && !(args[i - 1] ?? "").startsWith("--"));
if (!file) usage();
const opt = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const seqArg = opt("--head-seq");
const hashArg = opt("--head-hash");
let head: LedgerHead | null = null;
if (seqArg !== undefined || hashArg !== undefined) {
  if (!seqArg || !/^\d+$/.test(seqArg) || !hashArg || !/^[0-9a-f]{64}$/.test(hashArg)) usage("--head-seq needs an integer and --head-hash 64 hex chars");
  head = { seq: Number(seqArg), hash: hashArg };
}

let text: string;
try {
  text = readFileSync(file, "utf8");
} catch (e) {
  usage(`cannot read ${file}: ${(e as Error).message}`);
}

let result;
try {
  result = verifyChain(parseJsonl(text), head);
} catch (e) {
  console.log(`BROKEN: ${(e as Error).message}`);
  process.exit(1);
}
if (result.ok) {
  console.log(`intact: ${result.count} records, head ${result.headHash ?? "(empty)"}${head ? " (matches the given head)" : " (no head given: truncation not checked)"}`);
  process.exit(0);
}
console.log(`BROKEN at seq ${result.firstBadSeq}: ${result.error}`);
process.exit(1);
