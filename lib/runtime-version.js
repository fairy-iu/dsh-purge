// Capture this module's loaded identity separately from the files now on disk.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const RUNTIME_IDENTITY_FILES = [
  "package.json", "lib/index.js", "lib/core.js", "lib/rules.js", "lib/update.js",
  "lib/update-policy.js", "lib/maintenance-status.js", "lib/maintenance-snapshot.js", "lib/maintenance-lock.js",
  "lib/mobile.js", "lib/maintenance-runner.js", "lib/runtime-version.js", "bin/dsh-purge.js",
];
function readText(file) { try { return fs.readFileSync(file, "utf8").trim(); } catch { return ""; } }
function gitRevision(root) {
  let gitDir = path.join(root, ".git");
  const locator = readText(gitDir);
  if (locator.startsWith("gitdir:")) gitDir = path.resolve(root, locator.slice(7).trim());
  const head = readText(path.join(gitDir, "HEAD"));
  if (/^[0-9a-f]{40,64}$/i.test(head)) return head;
  if (!head.startsWith("ref: ")) return "";
  const ref = head.slice(5);
  if (ref.includes("..") || !/^refs\/[A-Za-z0-9_./-]+$/.test(ref)) return "";
  const direct = readText(path.join(gitDir, ref));
  if (direct) return direct;
  return readText(path.join(gitDir, "packed-refs")).split("\n").find((line) => line.endsWith(" " + ref))?.split(" ")[0] || "";
}

export function readRuntimeIdentity(packageRoot = DEFAULT_ROOT) {
  let pkg = {};
  try { pkg = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8")); } catch { /* unknown, retain evidence */ }
  const revision = String(pkg.dshPurge?.maintenance?.revision || readText(path.join(packageRoot, ".dsh-purge-revision")) || gitRevision(packageRoot));
  const hash = createHash("sha256");
  const missing = [];
  for (const rel of RUNTIME_IDENTITY_FILES) {
    try { const bytes = fs.readFileSync(path.join(packageRoot, rel)); hash.update(rel + "\0" + bytes.length + "\0").update(bytes); }
    catch { missing.push(rel); }
  }
  return {
    version: typeof pkg.version === "string" ? pkg.version : "",
    revision, hash: missing.length ? "" : hash.digest("hex"), missing,
  };
}

/** Own-package metadata only: no host tree traversal, Git command or timer. */
export function createRuntimeVersionTracker({ packageRoot = DEFAULT_ROOT, readIdentity = readRuntimeIdentity, running } = {}) {
  const loaded = structuredClone(running || readIdentity(packageRoot));
  return {
    get running() { return structuredClone(loaded); },
    status() {
      const disk = readIdentity(packageRoot);
      const reasons = ["version", "revision", "hash"].filter((key) => loaded[key] && disk[key] && loaded[key] !== disk[key]);
      if (JSON.stringify(loaded.missing || []) !== JSON.stringify(disk.missing || [])) reasons.push("missing");
      const unknown = !loaded.version || !disk.version || !loaded.hash || !disk.hash;
      return { running: structuredClone(loaded), disk, changed: reasons.length > 0, unknown, reasons, needsReload: reasons.length > 0 };
    },
  };
}

// Module-load capture prevents a first-open after disk replacement from pretending
// that already imported code was reloaded. Only the explicit own-package list is read.
export const runtimeVersionTracker = createRuntimeVersionTracker();
