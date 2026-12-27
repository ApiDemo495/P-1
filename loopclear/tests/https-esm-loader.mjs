// A test-only ESM resolve hook: it maps the published desk origin onto the folder on disk, so the
// agent runtime's dynamic import of its actions module — which is an https URL in the published
// files, as it must be — can be executed in Node instead of only in a browser.
//
// Nothing else is intercepted: any specifier that is not one of the desk origins falls through to the
// default resolver untouched. This is not shipped and not used by the desk pages; it exists because
// `node --test` cannot fetch https modules, and without it the claim "the runtime boots and renders the
// assistant" could only be read off the code, never run.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ORIGIN = 'https://loopclear.github.io';

export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith(`${ORIGIN}/`)) {
    const rel = decodeURIComponent(new URL(specifier).pathname.replace(/^\/+/, ''));
    const local = path.resolve(path.join(ROOT, 'sites'), rel);
    if (!local.startsWith(path.join(ROOT, 'sites'))) {
      throw new Error(`Refusing to map ${specifier} outside sites/`);
    }
    if (fs.existsSync(local)) {
      return { url: pathToFileURL(local).href, format: 'module', shortCircuit: true };
    }
    throw new Error(`The published file for ${specifier} is not in sites/ — rebuild with node scripts/build-agentic.mjs`);
  }
  return nextResolve(specifier, context);
}
