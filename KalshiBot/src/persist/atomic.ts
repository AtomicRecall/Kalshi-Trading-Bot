import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/** Write a file so a crash or lost connection can never leave it half-written: write a temp file, keep the previous good copy as `.bak`, then swap. */
export function writeAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, text);
  if (existsSync(path)) {
    try {
      copyFileSync(path, `${path}.bak`);
    } catch {}
  }
  renameSync(tmp, path);
}

/** Read JSON, falling back to the `.bak` copy if the main file is missing or damaged. Returns null if neither is usable. */
export function readJsonSafe<T>(path: string): { value: T; from: "main" | "backup" } | null {
  for (const [p, from] of [[path, "main"], [`${path}.bak`, "backup"]] as const) {
    if (!existsSync(p)) continue;
    try {
      return { value: JSON.parse(readFileSync(p, "utf8")) as T, from };
    } catch {}
  }
  return null;
}

/**
 * Keep dated copies of an append-only log (e.g. learning.jsonl) in `<dir>/backups`, at most one per `everyMs`, newest `keep` kept.
 * Called at start-up and periodically; cheap when nothing changed.
 */
export function rotateBackup(file: string, everyMs = 3_600_000, keep = 8, now = Date.now()): string | null {
  if (!existsSync(file)) return null;
  const dir = join(dirname(file), "backups");
  mkdirSync(dir, { recursive: true });
  const name = basename(file);
  const prefix = `${name}.`;
  const have = readdirSync(dir).filter((f) => f.startsWith(prefix) && f.endsWith(".bak")).sort();
  const stamp = (f: string) => Number(f.slice(prefix.length, -4));
  if (have.length && now - stamp(have[have.length - 1]) < everyMs) return null;
  const out = join(dir, `${prefix}${now}.bak`);
  copyFileSync(file, out);
  for (const f of have.slice(0, Math.max(0, have.length + 1 - keep))) {
    try {
      rmSync(join(dir, f));
    } catch {}
  }
  return out;
}
