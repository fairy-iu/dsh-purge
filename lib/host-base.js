// Locate the host @deepseek-ai plugin root before the patch engine is imported.
// The engine only accepts a root that contains dsh-agent-instructions/lib; any other
// guess stays silent so an invalid DSH_BASE is never trusted or leaked.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

function isValidBase(dir) {
  if (!dir || typeof dir !== "string") return false;
  try {
    return fs.statSync(path.join(path.normalize(dir), "dsh-agent-instructions", "lib")).isDirectory();
  } catch {
    return false;
  }
}

function searchRoots() {
  const roots = [];
  const push = (dir) => {
    if (!dir) return;
    const normalized = path.normalize(dir);
    if (!roots.includes(normalized)) roots.push(normalized);
  };
  // Bundled runtime: node lives beside the engine (…/node/bin/node, engine in …/dsh/node_modules).
  let dir = path.dirname(process.execPath);
  for (let up = 0; up < 6 && dir; up += 1) {
    push(dir);
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  push("/opt/dsh");
  push("/opt/dsh-go");
  push(process.env.DSH_HOME || path.join(os.homedir(), ".dsh"));
  return roots;
}

export function candidateBases() {
  const out = [];
  const seen = new Set();
  const add = (dir) => {
    if (!dir) return;
    const normalized = path.normalize(dir);
    if (seen.has(normalized)) return;
    seen.add(normalized);
    out.push(normalized);
  };
  const env = String(process.env.DSH_BASE || "").trim();
  if (env) add(env);
  for (const root of searchRoots()) {
    add(path.join(root, "node_modules", "@deepseek-ai"));
    add(path.join(root, "@deepseek-ai"));
    add(root);
    const profiles = path.join(root, "profiles");
    let names = [];
    try { names = fs.readdirSync(profiles); } catch { continue; }
    for (const name of names) add(path.join(profiles, name, "node_modules", "@deepseek-ai"));
  }
  return out;
}

export function findBase() {
  for (const dir of candidateBases()) if (isValidBase(dir)) return dir;
  return null;
}

/**
 * Resolve the host root. An explicitly configured-but-unusable DSH_BASE is never
 * silently swapped for some other host: it returns null so the caller refuses to
 * write. Auto-discovery only runs when DSH_BASE is unset.
 */
export function ensureBase() {
  const env = String(process.env.DSH_BASE || "").trim();
  if (env) return isValidBase(env) ? path.normalize(env) : null;
  const found = findBase();
  if (found) process.env.DSH_BASE = found;
  return found;
}
