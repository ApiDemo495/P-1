// The reads this desk shares with other agent sites, through its action bridge.
//
// The build names this file in bridge/agent-manifest.json. When another desk's assistant
// calls this desk, the bridge loads it in a hidden frame on THIS origin, which has no page:
// no visitor is looking at it, and nothing of the visitor's is in it. So this file imports
// the rule engine only. It must never import vendor/shared-ui/consent-flow.js, which reads
// and writes the page and its local storage the moment a document exists.
//
// What a partner may therefore learn is exactly what this desk publishes for everyone: its
// items, its windows, its rules, and the rings its own deterministic engine finds under the
// published rules. A visitor's private deal limits live in that visitor's browser, are not
// published, and cannot be read here even by mistake.
import { evaluateCandidateEdges, findSwapRings } from "../vendor/engine/cycle-clear.js";
import { fetchPeerManifest } from "../vendor/engine/peer-fetch.js";
import { validateManifest, parsePeerJson } from "../vendor/engine/schema-validator.js";

/**
 * Shares this desk's published facts and its engine's answer with calling desks.
 *
 * Only the names in the manifest's "actions.agentTools" reach a partner's agents, and each
 * action's own callerOrigins list says who may call it. Nothing here changes anything: no
 * write and no irreversible action is shared, because a commitment slip is one visitor's
 * local note in their own browser, which a frame on their behalf cannot own.
 */
class DeskBridgeActions {
  /**
   * The desks allowed to ask this desk, as exact origins with the port.
   *
   * Filled in per desk by scripts/build-agentic.mjs, from agentic/sites.json.
   */
  static CALLERS = ["https://loopclear.github.io"];

  /**
   * This desk's own published manifest and config, fetched the same hardened way the page
   * fetches them: same-origin, no credentials, byte cap, strict content type and schema.
   *
   * :return: Promise of {manifest, config} or {error}.
   */
  static async readOwn() {
    const here = new URL("../", import.meta.url).href;
    const files = ["manifest.json", "desk.config.json"];
    const out = {};
    for (const file of files) {
      // Passed as a string: a URL object works in a browser but reads as an unresolved target
      // everywhere else, and this module has to behave the same in a test frame as in the page.
      const response = await fetch(new URL(file, here).href, {
        method: "GET",
        mode: "same-origin",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        cache: "no-store",
      });
      if (!response.ok) {
        return { error: `This desk's own ${file} answered ${response.status}.` };
      }
      // Read it the way the page reads its own files: a declared JSON content type, a byte cap
      // and a strict parse, so a broken or enormous file fails as data rather than as a throw.
      const contentType = response.headers.get("content-type") || "";
      if (!/application\/json/i.test(contentType)) {
        return { error: `This desk's own ${file} is served as "${contentType}", not application/json.` };
      }
      const parsed = parsePeerJson(await response.text(), { maxBytes: 65536 });
      if (!parsed.ok) {
        return { error: `This desk's own ${file} could not be read: ${parsed.error}` };
      }
      out[file] = parsed.data;
    }
    // A file: URL, as Node tests read this folder, is treated as a local page: the shipped
    // manifests name loopback peers, which only a local page may do.
    const checked = validateManifest(out["manifest.json"], {
      expectedDeskId: out["desk.config.json"].desk_id,
      hostname: here.hostname || "localhost",
      pageProtocol: here.protocol === "file:" ? "http:" : here.protocol,
    });
    if (!checked.ok) {
      return { error: `This desk's own manifest does not validate: ${checked.errors.map((e) => e.message).join(" ")}` };
    }
    return { manifest: checked.data, config: out["desk.config.json"] };
  }

  /**
   * Fetch the manifests of the desks this desk is allowed to ask, for the published graph.
   *
   * :param config: This desk's validated desk config, whose allowed_peers is the allowlist.
   * :return: Promise of the peer manifests, with any desk that did not answer listed.
   */
  static async readPeers(config) {
    const desks = [];
    const silent = [];
    for (const peer of config.allowed_peers) {
      const url = `${peer.origin.replace(/\/+$/, "")}${peer.manifest_path}`;
      const result = await fetchPeerManifest(url, {
        allowedOrigins: config.allowed_peers.map((entry) => entry.origin),
        expectedOrigin: peer.origin,
        timeoutMs: config.limits.fetch_timeout_ms,
        maxBytes: config.limits.max_manifest_bytes,
      });
      if (result.ok) {
        desks.push(result.data);
      } else {
        silent.push({ desk_id: peer.desk_id, reason: result.error });
      }
    }
    return { desks, silent };
  }

  /**
   * Describe the shared read of this desk's published facts.
   *
   * :return: The action definition.
   */
  static stateAction() {
    return {
      name: "get_desk_state",
      description: "This desk's published facts, read on this desk's own origin: the items it has with condition tiers, the items it wants with a minimum condition, its pickup windows and published rules, the desks it may ask, and where its page is. It reports nothing that belongs to one visitor: no private limits, no commitment slips, no history. A visitor's own limits are set on their browser and are not published, so an answer here cannot reflect them. Changes nothing.",
      effect: "read",
      availability: "bridge",
      callerOrigins: DeskBridgeActions.CALLERS,
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      execute: DeskBridgeActions.state,
    };
  }

  /**
   * Read the published facts only.
   *
   * :return: Promise of the desk's published data, or a refusal.
   */
  static async state() {
    const own = await DeskBridgeActions.readOwn();
    if (own.error) {
      return { ok: false, reason: own.error };
    }
    const manifest = own.manifest;
    return {
      ok: true,
      desk_id: manifest.desk_id,
      display_name: manifest.display_name,
      page_url: new URL("../index.html", import.meta.url).href,
      shared_from: "action bridge",
      haves: manifest.haves.map((have) => ({
        canonical_key: have.canonical_key,
        title: have.title,
        condition_tier: have.condition_tier,
        quantity: have.quantity,
      })),
      wants: manifest.wants.map((want) => ({
        canonical_key: want.canonical_key,
        title: want.title,
        min_condition: want.min_condition,
      })),
      pickup_windows: manifest.rules.pickup_windows,
      published_rules: {
        min_overlap_minutes: manifest.rules.min_overlap_minutes,
        max_distance_km: manifest.rules.max_distance_km,
        zone_label: manifest.zone ? manifest.zone.label : null,
      },
      contact_hint: own.config.public_contact_hint,
      may_ask: own.config.allowed_peers.map((peer) => ({ desk_id: peer.desk_id, label: peer.label })),
      not_shared: [
        "This visitor's private deal limits, which are not published and live in their browser.",
        "Any commitment slip, which is one visitor's local note.",
        "Any payment, escrow or booking: this desk offers none.",
      ],
    };
  }

  /**
   * Describe the shared search for rings that deliver a named item to this desk.
   *
   * :return: The action definition.
   */
  static findRingsAction() {
    return {
      name: "find_rings_for_item",
      description: "Run this desk's own deterministic swap search for one item, under this desk's PUBLISHED rules only, and return the closed rings that would deliver that canonical_key to this desk: the desk cycle, each directed leg with the item it moves, the bottleneck overlap in minutes and the total walking distance in kilometres. It fetches this desk's own manifest and the manifests this desk is allowed to ask, so a caller gets an answer computed here rather than a guess from a summary. It never applies a visitor's private limits, because those are not shared, so a ring returned here may still be one the visitor has hidden. Changes nothing.",
      effect: "read",
      availability: "bridge",
      callerOrigins: DeskBridgeActions.CALLERS,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["canonicalKey"],
        properties: {
          canonicalKey: {
            type: "string",
            maxLength: 120,
            description: "The item's canonical_key, as published by some desk. Never a name, email, phone number or code.",
          },
        },
      },
      execute: DeskBridgeActions.findRings,
    };
  }

  /**
   * Search for published rings that end with the asked-for item reaching this desk.
   *
   * :param args: The validated arguments with canonicalKey.
   * :return: Promise of the matching rings, or a refusal naming what failed.
   */
  static async findRings(args) {
    const key = typeof args.canonicalKey === "string" ? args.canonicalKey.trim() : "";
    if (!key) {
      return { ok: false, reason: "No canonical_key was given." };
    }
    const own = await DeskBridgeActions.readOwn();
    if (own.error) {
      return { ok: false, reason: own.error };
    }
    const peers = await DeskBridgeActions.readPeers(own.config);
    if (peers.silent.length > 0) {
      // Fail closed and say so: a ring computed from half the graph would look complete.
      return {
        ok: false,
        reason: `Cannot answer honestly because ${peers.silent.map((s) => s.desk_id).join(", ")} did not answer.`,
        desks_that_did_not_answer: peers.silent,
      };
    }
    const desks = [own.manifest, ...peers.desks];
    const evaluation = evaluateCandidateEdges(desks, {
      hostDeskId: own.manifest.desk_id,
      localLimits: {},
      configMinOverlapMinutes: own.config.limits.min_overlap_minutes,
      maxCandidateEdges: 200,
    });
    const ringsResult = findSwapRings(evaluation.validEdges, {
      minHops: 2,
      maxHops: own.config.limits.max_hops,
      maxRings: 25,
      maxSteps: 20000,
      evaluatedPairs: evaluation.stats.evaluatedPairs,
      rejectedEdges: evaluation.stats.rejectedEdges,
    });
    const matching = ringsResult.rings.filter((ring) =>
      ring.edges.some((edge) => edge.to_desk === own.manifest.desk_id && edge.canonical_key === key)
    );
    return {
      ok: true,
      desk_id: own.manifest.desk_id,
      canonical_key: key,
      rules_applied: "published rules only; no visitor's private limits",
      computed_here: true,
      rings: matching.map((ring) => ({
        desk_cycle: ring.desk_cycle_display,
        hop_count: ring.hop_count,
        bottleneck_overlap_minutes: ring.bottleneck_overlap_minutes,
        total_distance_km: ring.total_distance_km_display,
        legs: ring.edges.map((edge) => ({
          from_desk: edge.from_desk,
          to_desk: edge.to_desk,
          canonical_key: edge.canonical_key,
          title: edge.title,
          condition_tier: edge.condition_tier,
          distance_km: edge.distance_km_display,
        })),
      })),
      other_rings_found: ringsResult.rings.length - matching.length,
      partial: {
        edges_truncated: Boolean(evaluation.stats.candidateEdgesTruncated),
        search_truncated: Boolean(ringsResult.truncated),
      },
      note: matching.length === 0
        ? "No closed ring under these published rules brings that item to this desk. That is an answer, not a failure."
        : "A ring is a plan, not a promise: nobody has agreed to anything.",
    };
  }

  /**
   * Register the shared reads.
   *
   * :param actions: The runtime registry facade with a register(definition) method.
   */
  static registerActions(actions) {
    actions.register(DeskBridgeActions.stateAction());
    actions.register(DeskBridgeActions.findRingsAction());
  }
}

// The bridge calls the module's registerActions export.
export const registerActions = DeskBridgeActions.registerActions;
