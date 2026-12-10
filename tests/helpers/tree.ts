/**
 * Small directory trees for tests that run a command on real files: write
 * one from a `relative path -> content` map, and list what a command left
 * behind.
 */

import * as fs from "node:fs";
import * as path from "node:path";

/** Write `files` (relative path -> content) under `dir`. */
export function writeTree(dir: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
}

/**
 * Every file under `dir`, as sorted `/`-separated relative paths (a
 * symbolic link is listed, not followed).
 */
export function listTree(dir: string, rel = ""): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(path.join(dir, rel), {
    withFileTypes: true,
  })) {
    const child = rel === "" ? e.name : `${rel}/${e.name}`;
    if (e.isDirectory()) out.push(...listTree(dir, child));
    else out.push(child);
  }
  return out.sort();
}
