// Generates the agentified desk pages under loopclear/sites/ from one shared source.
//
//   node scripts/build-agentic.mjs            # build every desk listed in agentic/sites.json
//   node scripts/build-agentic.mjs desk-b     # build one desk
//   node scripts/build-agentic.mjs --check    # rebuild and run the upstream build's checks
//
// Why a build instead of three hand-written folders: the network, the manifest, the site
// actions and the consent wording are identical in shape for every desk, and only the names,
// origins and the desk's own published facts differ. Duplicating that by hand is how the three
// desks drift into three different protocols, which is the exact failure this project is about.
//
// The published files are committed, so enabling GitHub Pages on sites/ needs no build step.
// Do not edit anything under sites/ by hand except the desk folders' own inputs: it is all
// overwritten here. agentic/runtime/ is never edited (tests/agentic.test.mjs proves it).
import { execFileSync } from 'node:child_process';
import { safeName } from '../agentic/runtime/runner.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);
const AGENTIC = path.join(ROOT, 'agentic');
const SITES_OUT = path.join(ROOT, 'sites');
const DESK_FOLDERS = ['desk-a', 'desk-b', 'desk-c'];

/**
 * The paragraph build_network.mjs expects to find unchanged in every site's partner_rules.
 *
 * The upstream template holds it as one long line, naming the site's own read action where a
 * partner's link is given. Reading it from the template, instead of retyping it, means an
 * upstream wording change shows up in the next build instead of as a warning during a demo.
 *
 * :return: The paragraph text, with the read action name still to be substituted.
 */
function templatePartnerRules() {
  const hocon = fs.readFileSync(path.join(AGENTIC, 'templates', 'network.hocon'), 'utf8');
  const quote = String.fromCharCode(34);
  const marker = 'partner_rules' + quote + ': ' + quote.repeat(3);
  const open = hocon.indexOf(marker);
  if (open < 0) {
    throw new Error('agentic/templates/network.hocon has no partner_rules block to copy.');
  }
  const triple = quote.repeat(3);
  const start = open + marker.length;
  const end = hocon.indexOf(triple, start);
  if (end < 0) {
    throw new Error('agentic/templates/network.hocon has an unclosed partner_rules block.');
  }
  // Returned exactly as the template's parser reads it, newlines included: the runtime keeps a
  // triple-quoted block's content unchanged, and the upstream build compares the two strings for
  // equality. This is a copy, not a paraphrase.
  return hocon.slice(start, end);
}

/**
 * The questions published as sample_queries in the network and in the manifest.
 *
 * Both files must show the same list or the upstream build reports a mismatch, and each desk
 * publishes its own copy of them. Keeping them here means one edit, not three template edits
 * that can drift.
 */
const SAMPLE_QUERIES = [
  'What does this desk have, what is it looking for, and when can items be handed over?',
  'Find a swap ring that gets me the item I want. Which desks are involved, and what could still go wrong?',
  'Could a ring actually deliver the arduino-uno-starter-kit here? Answer without contacting anybody if you can.',
  'Why was a leg between two desks refused?',
  'Keep my results within 3 kilometres and never show me the desk I blocked.',
  'Record the commitment slip for the best ring, and tell me honestly what that does.',
];

/**
 * Fills one template with a desk's values and fails loudly on anything left over.
 *
 * The upstream build also rejects leftover placeholders, but it only checks the network and
 * manifest; this catches a hole in any published file, including the page.
 */
class Template {
  /**
   * Read a template file.
   *
   * :param string file: Path under agentic/.
   */
  constructor(file) {
    this.file = file;
    this.text = fs.readFileSync(path.join(AGENTIC, file), 'utf8');
  }

  /**
   * Substitute every value and refuse to return a string with a hole in it.
   *
   * :param object values: Token (without angle brackets) to replacement.
   * :return: The filled text.
   * :raises Error: When a token is missing or an unknown token is left.
   */
  fill(values) {
    let out = this.text;
    for (const [token, value] of Object.entries(values)) {
      out = out.split(`<${token}>`).join(typeof value === 'string' ? value : JSON.stringify(value));
    }
    const left = [...new Set([...(out.match(/<[a-z]+(?:_[a-z]+)+>/g) || []), ...(out.match(/__[A-Z_]+__/g) || [])])];
    if (left.length > 0) {
      throw new Error(`${this.file}: unfilled placeholder(s) ${left.join(', ')}`);
    }
    if (/\bTODO\b/.test(out)) {
      throw new Error(`${this.file}: a TODO survived the build.`);
    }
    return out;
  }
}

/**
 * Builds the agentified sites.
 */
class AgenticBuilder {
  /**
   * Load agentic/sites.json and the upstream tooling paths.
   *
   * :param boolean check: Run the upstream network build with --check.
   */
  constructor(check = false, options = {}) {
    this.check = check;
    // --out builds somewhere else than sites/, so a test can prove a prefixed deployment without
    // touching the published tree. --base-url retargets the published path, which is the part of
    // a base that a project Pages site changes: https://<user>.github.io/<repo>/loopclear/sites/<desk>.
    this.outDir = options.out || SITES_OUT;
    this.config = JSON.parse(fs.readFileSync(path.join(AGENTIC, 'sites.json'), 'utf8'));
    if (options.baseUrl) {
      for (const [desk, site] of Object.entries(this.config.sites)) {
        site.base = options.baseUrl.replace('{desk}', desk).replace(/\/$/, '');
      }
    }
    // GitHub Pages reads _headers from the root of the folder it publishes, so a prefixed deploy
    // needs the same rules written there as well as next to the desks.
    this.headersTo = options.headersTo || '';
    this.buildScript = path.join(AGENTIC, 'scripts', 'build_network.mjs');
    if (!fs.existsSync(this.buildScript)) {
      throw new Error(`Missing ${path.relative(ROOT, this.buildScript)}. Copy the agentify-website skill's scripts/ into agentic/.`);
    }
    if (!fs.existsSync(path.join(AGENTIC, 'runtime', 'index.js'))) {
      throw new Error('Missing agentic/runtime/. Copy the agentify-website skill\'s runtime/ into agentic/.');
    }
  }

  /**
   * The desk folders to build, from sites.json, in a stable order.
   *
   * :return: List of desk ids.
   */
  desks() {
    const listed = Object.keys(this.config.sites).sort();
    const missing = listed.filter((desk) => !DESK_FOLDERS.includes(desk));
    if (missing.length > 0) {
      throw new Error(`agentic/sites.json names desks with no source folder: ${missing.join(', ')}`);
    }
    return listed;
  }

  /**
   * Read a desk's own published files, which are the only source of its facts.
   *
   * :param string desk: The desk folder.
   * :return: {desk, manifest, config}.
   */
  readDesk(desk) {
    const dir = path.join(ROOT, desk);
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    const config = JSON.parse(fs.readFileSync(path.join(dir, 'desk.config.json'), 'utf8'));
    if (manifest.desk_id !== desk || config.desk_id !== desk) {
      throw new Error(`${desk}: desk_id in its own files does not match its folder.`);
    }
    return { dir, manifest, config };
  }

  /**
   * Build one desk's agentified site folder.
   *
   * :param string desk: The desk id.
   * :return: A short record of what was written.
   */
  build(desk) {
    const site = this.config.sites[desk];
    const { dir, manifest, config } = this.readDesk(desk);
    const outDir = path.join(this.outDir, desk);
    const peers = this.peersFor(desk, config);
    const values = {
      network_name: site.network,
      desk_label: site.label,
      desk_host: site.host.toLowerCase(),
      site_base: site.base,
      // Agent names derive from the network name, so a desk cannot be added to
      // agentic/sites.json with a name that disagrees with its own network.
      router_agent: `${site.network}_router`,
      checker_agent: `${site.network}_checker`,
      default_model: this.config.default_model,
      theme_primary: this.config.theme_primary,
      theme_accent: this.config.theme_accent,
      peer_origins: '',
      // Every partner this desk may ask, as the front agent's tool list. A template with two
      // hand-written slots silently drops a third desk, so the list is generated.
      peer_urls: peers.map((peer) => `"${peer.url}"`).join(',\n                '),
      link_labels: '',
      link_imports: '',
      caller_origins: '',
      // A JSON array body, so one list serves both published files.
      sample_queries: SAMPLE_QUERIES.map((line) => JSON.stringify(line)).join(',\n            '),
    };
    // The name the model and the consent card see for a partner tool is derived from the
    // network URL by the runtime itself (runtime/runner.js, safeName), so the instructions can
    // only name it if the build derives it the same way.
    for (const peer of peers) {
      peer.tool = safeName(new URL(peer.url).pathname.replace(/^\//, ''));
    }
    values.peer_lines = peers
      .map((peer) => `- ${peer.tool} is ${peer.label}: ask it for published facts and the rings its own engine computes.`)
      .join('\n');
    values.partner_rules_text = templatePartnerRules().replace('website_<read_action>', 'website_get_desk_state');
    // JSON array fragments, so a template stays valid JSON-shaped before filling.
    // Both peers usually live on one GitHub Pages host, so origins are deduplicated here: the
    // published allowlist names each host once, and a duplicate reads like two different partners.
    const origins = [...new Set(peers.map((peer) => peer.origin))];
    values.peer_origins = origins.map((origin) => `"${origin}"`).join(', ');
    // The bridge answers these callers, and no others.
    values.caller_origins = values.peer_origins;
    values.link_labels = JSON.stringify(
      Object.fromEntries(peers.map((peer) => [peer.url, peer.label])),
      null,
      4
    ).replace(/\n/g, '\n    ');
    values.link_imports = peers.map((peer) => `"${peer.desk_id}": "${peer.url}"`).join(', ');

    fs.rmSync(outDir, { recursive: true, force: true });
    fs.mkdirSync(path.join(outDir, 'bridge'), { recursive: true });
    fs.cpSync(dir, outDir, { recursive: true });
    fs.cpSync(path.join(AGENTIC, 'runtime'), path.join(outDir, 'runtime'), { recursive: true });

    fs.writeFileSync(
      path.join(outDir, `${site.network}.hocon`),
      new Template('src/templates/loopclear_network.hocon').fill(values)
    );
    fs.writeFileSync(
      path.join(outDir, 'agent-manifest.json'),
      this.fillJson('src/templates/agent-manifest.json', values)
    );
    fs.writeFileSync(
      path.join(outDir, 'links.json'),
      this.fillJson('src/templates/links.json', values)
    );
    fs.writeFileSync(path.join(outDir, 'site-actions.js'), fs.readFileSync(path.join(AGENTIC, 'src', 'site-actions.js'), 'utf8'));
    fs.writeFileSync(path.join(outDir, 'site.js'), fs.readFileSync(path.join(AGENTIC, 'src', 'site.js'), 'utf8'));
    fs.writeFileSync(path.join(outDir, 'assistant.css'), fs.readFileSync(path.join(AGENTIC, 'src', 'assistant.css'), 'utf8'));
    fs.writeFileSync(
      path.join(outDir, 'bridge', 'bridge-actions.js'),
      new Template('src/bridge/bridge-actions.js').fill({ caller_origins: values.caller_origins || '"https://example.invalid"' })
    );
    fs.writeFileSync(
      path.join(outDir, 'index.html'),
      this.patchIndex(path.join(dir, 'index.html'), { site, peers, manifest })
    );
    // The upstream build writes the published files, then checks them on a second pass: with
    // --check it refuses to create anything that is missing.
    this.buildNetwork(outDir, site.network, false);
    if (this.check) this.buildNetwork(outDir, site.network, true);
    return { outDir, desk, peers };
  }

  /**
   * Fill a JSON template and hand back validated text, so a bad substitution fails here
   * rather than as a confusing parse error in someone else's browser.
   *
   * :param string file: Template path under agentic/.
   * :param object values: Tokens to values.
   * :return: The filled JSON text.
   * :raises Error: When the result is not valid JSON.
   */
  fillJson(file, values) {
    const text = new Template(file).fill(values);
    try {
      JSON.parse(text);
    } catch (error) {
      throw new Error(`${file}: the build produced invalid JSON: ${error.message}`);
    }
    return text;
  }

  /**
   * The desks this desk may ask, as network URLs.
   *
   * A network URL's last path component is the network name and everything before it is that
   * site's base (MVP spec 3.2), so the base comes from the peer's own published manifest_path.
   *
   * :param string desk: The desk being built, for its own entry in sites.json.
   * :param object config: The desk's validated desk.config.json.
   * :return: List of {desk_id, url, origin, label}.
   */
  peersFor(desk, config) {
    const peers = [];
    for (const peer of config.allowed_peers) {
      const target = this.config.sites[peer.desk_id];
      if (!target) {
        throw new Error(`${desk}: allowed_peers lists "${peer.desk_id}", which agentic/sites.json does not describe.`);
      }
      const base = target.base.replace(/\/+$/, '');
      const parsed = new URL(base);
      // The peer must live on an origin this desk is allowed to reach: the page's own allowlist
      // in desk.config.json and the network's partner list have one source of truth, not two.
      if (parsed.origin !== new URL(String(peer.origin)).origin) {
        throw new Error(`${desk}: allowed_peers lists ${peer.desk_id} at ${peer.origin}, but agentic/sites.json places it at ${base}.`);
      }
      peers.push({
        desk_id: peer.desk_id,
        label: peer.label || target.label,
        origin: parsed.origin,
        url: `${base}/${target.network}`,
      });
    }
    return peers.sort((a, b) => (a.desk_id < b.desk_id ? -1 : 1));
  }

  /**
   * Rebuild the page's published index.html with the assistant mounted.
   *
   * Three changes only, so the page a visitor already knows stays the page they get:
   * the CSP gains the origins the assistant needs, the assistant section is added inside
   * <main>, and two tags load its stylesheet and module.
   *
   * :param string indexFile: The source index.html.
   * :param object options: {site, peers, manifest}.
   * :return: The new page text.
   */
  patchIndex(indexFile, { site, peers }) {
    const html = fs.readFileSync(indexFile, 'utf8');
    // Only origins the page does not already allow, so the published CSP stays readable and a
    // same-origin partner is not listed twice.
    const extra = [...new Set([
      ...peers.map((peer) => peer.origin),
      ...(this.config.byok_origins || []),
    ])].filter((origin) => !html.includes(`connect-src 'self' ${origin}`) && !html.includes(` ${origin};`) && !html.includes(` ${origin} `));
    const frameSrc = [...new Set(peers.map((peer) => peer.origin))].join(' ');
    let out = html.replace(/(<meta http-equiv="Content-Security-Policy" content=")([^"]*)(")/, (all, open, csp, close) => {
      let next = csp;
      if (!/connect-src/.test(next)) {
        throw new Error(`${site.network}: the page CSP has no connect-src to extend.`);
      }
      next = next.replace(/connect-src([^;]*)/, (m) => `${m.trimEnd()} ${extra.join(' ')}`);
      next = next.replace(/(; ?form-action)/, `; frame-src 'self'${frameSrc ? ` ${frameSrc}` : ''}; worker-src 'self'$1`);
      return `${open}${next}${close}`;
    });
    if (out === html) {
      throw new Error(`${site.network}: could not find the CSP meta to extend.`);
    }
    out = out.replace(/([ \t]*)<\/head>/, (_all, indent) => {
      const pad = indent || '  ';
      return `${pad}<link rel="stylesheet" href="./assistant.css">\n${pad}<link rel="agent-manifest" href="./agent-manifest.json">\n${indent}</head>`;
    });
    const section = new Template('src/templates/assistant-section.html').fill({ desk_label: site.label });
    if (!out.includes('</main>')) {
      throw new Error(`${site.network}: the page has no </main> to mount the assistant in.`);
    }
    out = out.replace(/([ \t]*)<\/main>/, (_all, closeIndent) => {
      // Shift the block so its first level sits with the page's own sibling sections, whatever
      // indentation the source page uses; relative indentation is preserved.
      const lines = section.split('\n').filter((line, i) => line.trim() !== '' || i < section.split('\n').length - 1);
      const base = Math.min(...lines.filter((line) => line.trim() !== '').map((line) => line.match(/^ */)[0].length));
      const shift = ' '.repeat(Math.max(0, closeIndent.length + 2 - base));
      const body = lines.map((line) => (line.trim() === '' ? '' : shift + line)).join('\n');
      return `\n${shift}${closeIndent}</main>`.replace(`${shift}${closeIndent}</main>`, `${body}\n\n${closeIndent}</main>`);
    });
    if (!out.includes('src="./vendor/shared-ui/consent-flow.js"')) {
      throw new Error(`${site.network}: cannot tell where the page scripts end, so site.js was not added.`);
    }
    out = out.replace(/(<script type="module" src="\.\/vendor\/shared-ui\/consent-flow\.js"><\/script>)/,
      `$1\n  <script type="module" src="./site.js"></script>`);
    return out;
  }

  /**
   * Expand the HOCON into the published network file and check it.
   *
   * :param string outDir: The site folder.
   * :param string network: The network name.
   */
  buildNetwork(outDir, network, checkOnly) {
    const args = [
      this.buildScript,
      path.join(outDir, `${network}.hocon`),
      '--manifest', path.join(outDir, 'agent-manifest.json'),
      '--runtime', path.join(outDir, 'runtime'),
    ];
    if (checkOnly) args.push('--check');
    try {
      const stdout = execFileSync(process.execPath, args, { encoding: 'utf8', cwd: outDir });
      if (stdout.trim()) process.stdout.write(`${network}: ${stdout.trim()}\n`);
    } catch (error) {
      const detail = `${error.stdout || ''}${error.stderr || ''}`.trim() || error.message;
      throw new Error(`${network}: the network build failed.\n${detail}`);
    }
  }

  /**
   * Build every desk, then write the CORS file a static host needs.
   *
   * :param string[] only: Desk ids to build, or all when empty.
   * :return: List of build records.
   */
  run(only = []) {
    const wanted = only.length > 0 ? only : this.desks();
    for (const desk of wanted) {
      if (!this.desks().includes(desk)) {
        throw new Error(`No entry for "${desk}" in agentic/sites.json.`);
      }
    }
    fs.mkdirSync(this.outDir, { recursive: true });
    const built = wanted.map((desk) => this.build(desk));
    fs.writeFileSync(path.join(this.outDir, 'index.html'), this.landing());
    fs.writeFileSync(path.join(this.outDir, '_headers'), this.headers(built));
    if (this.headersTo) {
      fs.mkdirSync(this.headersTo, { recursive: true });
      fs.writeFileSync(path.join(this.headersTo, '_headers'), this.headers(built));
    }
    this.reportOrigins();
    this.reportHeadersPlacement();
    return built;
  }

  /**
   * Say where the CORS rules have to live, because a prefixed deploy is easy to get wrong.
   *
   * Pages applies the _headers file at the root of the published folder. Two shapes work, and the
   * difference is invisible until every partner read fails: publish sites/ itself as the Pages folder
   * (URLs https://<user>.github.io/<repo>/desk-a/, rules in sites/_headers), or publish the repository
   * root (URLs .../loopclear/sites/desk-a/, and the rules must ALSO be at the repository root, where
   * nothing reads a copy buried a folder down).
   *
   * :return: undefined.
   */
  reportHeadersPlacement() {
    const paths = Object.values(this.config.sites).map((site) => new URL(site.base).pathname);
    const bare = paths.every((pathname) => /^\/desk-[^/]+$/.test(pathname));
    if (bare) {
      process.stdout.write('NOTE: each desk is published at the top of the site, so sites/_headers is the file '
        + 'GitHub Pages reads. Publish loopclear/sites/ as the Pages folder for that to hold.\n');
      return;
    }
    if (this.headersTo) return;
    process.stdout.write(`NOTE: the desks are published under a path (${paths[0]}), which means Pages is serving `
      + 'a folder ABOVE sites/ - so the CORS rules must be at that folder\'s root too. Re-run with '
      + '--headers-to <that folder> (e.g. the repository root) or the public files will be served without '
      + 'Access-Control-Allow-Origin and every partner call will fail as CORS.\n');
  }

  /**
   * Say out loud when every desk is published on one origin.
   *
   * The reference runtime asks the visitor to approve a contact with another ORIGIN. Three desks
   * under one host - which is what a single GitHub Pages site gives - are same-origin, so that
   * approval step cannot be reached there, and neither can the conformance check's page.asks
   * result. This is a note rather than an error because the site is correct either way, and a
   * warning that fires on every build of the shipped demo is a warning nobody reads.
   *
   * :return: undefined.
   */
  reportOrigins() {
    const origins = new Set(Object.values(this.config.sites).map((site) => new URL(site.base).origin));
    if (origins.size > 1 || origins.size === 0) return;
    const names = Object.keys(this.config.sites).sort().join(', ');
    process.stdout.write(`NOTE: ${names} all publish on one origin ([${[...origins].join(', ')}]), so a partner call is`
      + ` same-origin and the runtime shows no consent card for it. Publish any one desk on a second host`
      + ` (another <user>.github.io, Netlify, Cloudflare Pages) to exercise that step for real.\n`);
  }

  /**
   * The CORS and privacy headers for a static host.
   *
   * Another desk's browser must be able to read these files, and only these: the network, the
   * manifest and links.json are public by design. Nothing else is opened up, so a mistake in a
   * partner's page cannot read a visitor's own files from this host.
   *
   * :param object[] built: The build records.
   * :return: The _headers text for GitHub Pages.
   */
  headers(built) {
    // Rules are keyed by the published path, not by the desk folder name: a project Pages site
    // serves this folder under /<repo>/loopclear/sites/desk-a/, and a rule written as /desk-a/...
    // simply never matches there, so every partner read would fail with a CORS error that looks
    // like a broken peer. The base URL's pathname is the only place that knows the real prefix.
    const lines = [
      '# Generated by scripts/build-agentic.mjs. Published so another desk\'s browser can run',
      '# this site\'s network: the manifest, the network file and links.json are public (spec 3.4).',
      '# Nothing else sends a cross-origin read header, and no published file holds a secret.',
      '',
    ];
    for (const record of built) {
      const files = ['agent-manifest.json', 'links.json', `${this.config.sites[record.desk].network}.network.json`];
      const published = new URL(this.config.sites[record.desk].base).pathname.replace(/\/$/, '');
      for (const file of files) {
        lines.push(`${published}/${file}`);
        lines.push('  Access-Control-Allow-Origin: *');
        lines.push('  Cache-Control: no-store');
        lines.push('  Referrer-Policy: no-referrer');
      }
    }
    return `${lines.join('\n')}\n`;
  }

  /**
   * A plain landing page for the published root, so a judge who opens the host lands on the
   * three desks instead of a directory listing.
   *
   * :return: The index.html text.
   */
  landing() {
    const cards = Object.entries(this.config.sites).map(([desk, site]) => {
      const { manifest } = this.readDesk(desk);
      const haves = manifest.haves.map((have) => have.title).join(', ');
      const wants = manifest.wants.map((want) => want.title).join(', ');
      return `      <li><a href="./${desk}/"><strong>${site.label}</strong></a> — publishes ${haves}; wants ${wants}. Network: <code>${site.network}</code></li>`;
    }).join('\n');
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; style-src 'self'; img-src 'self' data:; connect-src 'none'; form-action 'none'; base-uri 'none'">
  <link rel="stylesheet" href="./desk-a/vendor/shared-ui/styles.css">
  <title>LoopClear · three desks, three agent networks</title>
</head>
<body>
  <main class="app" id="main">
    <section class="card">
      <h1>LoopClear</h1>
      <p>
        Three campus desks that find circular item swaps between each other. Each page publishes
        an agent network that its own visitors run in their browser, and that the other two
        desks' assistants can ask - after the visitor approves each contact on a card.
      </p>
      <p>
        Nothing here runs a server, takes payment, or holds personal data. Each desk publishes
        <code>agent-manifest.json</code>, its network file and <code>links.json</code>.
      </p>
      <ul>
${cards}
      </ul>
      <p class="small muted">
        Start at any desk. The assistant needs your own AI provider key, which stays in this
        browser; the deterministic search works with no key at all.
      </p>
    </section>
  </main>
</body>
</html>
`;
  }
}

const argv = process.argv.slice(2);
const check = argv.includes('--check');
function flagValue(name) {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : '';
}
const options = { out: flagValue('--out'), baseUrl: flagValue('--base-url'), headersTo: flagValue('--headers-to') };
const skip = new Set(['--out', '--base-url', '--headers-to']);
const only = argv.filter((arg, i) => !arg.startsWith('--') && !skip.has(argv[i - 1]));
const builder = new AgenticBuilder(check, options);
const built = builder.run(only);
for (const record of built) {
  const peers = record.peers.map((peer) => peer.url).join('\n    ') || 'none';
  process.stdout.write(`${record.desk} -> ${path.relative(ROOT, record.outDir)}\n  partners:\n    ${peers}\n`);
}
const hint = new URL(builder.config.sites[built[0].desk].base).pathname;
process.stdout.write(`\nPublished files are committed. To self-check with the organizers' tool:\n`
  + `  npm run self-check\n`
  + `Once deployed: node conformance/check_site.mjs https://<host>${hint}\n`);
