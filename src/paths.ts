import fs from "node:fs";
import path from "node:path";

let cached: string | null = null;

/**
 * The project root: the nearest directory above this file holding package.json.
 *
 * Runtime assets (prompts, widgets, the default client config) are resolved from here
 * rather than from process.cwd(), so starting the server from another directory --
 * a systemd unit, a process manager, `node /opt/app/dist/index.js` -- still works.
 */
export function appRoot(): string {
  if (cached) return cached;
  let dir = __dirname;
  for (;;) {
    if (fs.existsSync(path.join(dir, "package.json"))) {
      cached = dir;
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      cached = process.cwd();
      return cached;
    }
    dir = parent;
  }
}
