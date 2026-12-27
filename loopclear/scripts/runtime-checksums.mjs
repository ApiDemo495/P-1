// Records the hash of every vendored file, so a silent edit to the reference runtime, the build
// script or a template fails a test instead of quietly changing what the demo proves.
//
//   node scripts/runtime-checksums.mjs            # write agentic/runtime-checksums.json
//
// The agentify-website skill says never to edit runtime/: it is the shared implementation the
// conformance checker's own examples run on. If upstream changes, copy the new files over and
// regenerate this record here, so the change is a commit that says so.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
// Each of these folders came from the agentify-website skill and is either published or used to
// publish. The skill says not to edit runtime/; the same argument covers its scripts and templates,
// because a tuned template or build step changes what a passing conformance run actually means.
const VENDORED = ['runtime', 'scripts', 'templates'];

/**
 * Walk a folder and hash every file.
 *
 * :param string dir: Folder to walk.
 * :param string prefix: Path prefix to strip from each key.
 * :param object files: Accumulator of relative path to sha256.
 */
function walk(dir, prefix, files) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const full = path.join(dir, entry.name);
    const rel = path.join(prefix, entry.name);
    if (entry.isDirectory()) walk(full, rel, files);
    else files[rel] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
  }
}

const files = {};
for (const folder of VENDORED) walk(path.join(ROOT, 'agentic', folder), folder, files);
const out = {
  source: 'https://github.com/cognizant-ai-labs/agentic-web, skills/agentify-website/runtime (Apache License 2.0)',
  regenerated: new Date().toISOString().slice(0, 10),
  count: Object.keys(files).length,
  files,
};
fs.writeFileSync(path.join(ROOT, 'agentic', 'runtime-checksums.json'), `${JSON.stringify(out, null, 2)}\n`);
process.stdout.write(`Recorded ${out.count} vendored files (${VENDORED.join(', ')}).\n`);
