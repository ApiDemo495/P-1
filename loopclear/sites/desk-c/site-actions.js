// Registers this desk page's operations with the agent runtime.
// agent-manifest.json loads this module through "actions.module". Only the names in
// "actions.agentTools" become model tools, called website_<name>.
//
// Every action wraps a function the page already uses, so the assistant and a visitor
// clicking a button go through one set of rules. Nothing here decides what a legal swap is:
// engine/cycle-clear.js does that, and this file only passes arguments along.
// Operations return {ok: false, reason} when the site refuses, before changing anything.
// A throw means an unexpected failure, which the runtime reports as "unknown".
//
// Import the page script by the same URL the page uses, or the actions get a second,
// separate copy of the page state.
import { App } from "./vendor/shared-ui/consent-flow.js";

/**
 * Describes the desk page as actions an agent can call.
 *
 * The effects are chosen by what happens to the visitor, not by how the code is written.
 * A scan reaches other desks' servers, so it is a write even though the page treats it as
 * a search. Recording a commitment writes to this browser's storage and cannot be undone
 * from the assistant, so it is irreversible. Only the two actions that touch a peer, or
 * record something, are writes: the rest are reads the assistant needs to answer honestly.
 */
class DeskSiteActions {
  /**
   * Register every site action with the runtime.
   *
   * :param actions: The runtime registry facade with a register(definition) method.
   */
  static registerActions(actions) {
    actions.register(DeskSiteActions.stateAction());
    actions.register(DeskSiteActions.scanAction());
    actions.register(DeskSiteActions.findByItemAction());
    actions.register(DeskSiteActions.explainAction());
    actions.register(DeskSiteActions.limitsAction());
    actions.register(DeskSiteActions.commitAction());
    actions.register(DeskSiteActions.clearAction());
  }

  /**
   * Describe the read of the desk's published facts and the page's current state.
   *
   * :return: The action definition.
   */
  static stateAction() {
    return {
      name: "get_desk_state",
      description: "Read this desk page as it stands now: its published items, wants and pickup windows, the allowed peers, the last scan's legs and rings with any truncated flag, the commitments recorded in this browser, the visitor's private deal limits, and the state version. Call it first in every turn, and again before any action that needs a ringId or expectedVersion: the visitor can use the page while you think, and results from earlier turns are not kept.",
      effect: "read",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      execute: DeskSiteActions.state,
    };
  }

  /**
   * Return a fresh copy of the page state.
   *
   * :return: The page state as plain JSON data.
   */
  static state() {
    return App.page.getState();
  }

  /**
   * Describe the consent-gated peer scan.
   *
   * :return: The action definition.
   */
  static scanAction() {
    return {
      name: "run_ring_scan",
      // A scan contacts other desks' sites. The visitor must see that happening, so it goes
      // through the page's own scan path, which opens a consent card per origin.
      description: "Run this desk's swap search now: fetch the manifests of the desks this desk is allowed to ask, find the legal directed legs between them, and search for closed rings. The page asks the visitor to approve each desk it contacts, one card per origin, and a refused desk is left out rather than guessed about. Call it when no scan has run yet or when the visitor asks for fresh results; a scan may take some seconds. Returns the ring cycles found and the counts of accepted and refused legs. Use website_get_desk_state to read the details of one ring.",
      effect: "write",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      execute: DeskSiteActions.scan,
    };
  }

  /**
   * Start the page's own scan and wait for it to settle.
   *
   * :return: Promise of the scan summary, or {ok: false, reason}.
   */
  static scan() {
    return App.page.startScan();
  }

  /**
   * Describe the item-first search, which reads the manifests without a consent card.
   *
   * :return: The action definition.
   */
  static findByItemAction() {
    return {
      name: "find_ring_for_item",
      description: "Answer one question without contacting any desk: can the ring that would deliver a named item to this desk close at all, given what the allowed peers published in the last scan. Pass the canonical item key from website_get_desk_state. Returns the desks that hold that item, the chain of gives that would have to work, and which link in that chain is missing. It reads only data already in this page; it never fetches, so nothing leaves this browser and no consent card appears. Call it before website_run_ring_scan when the visitor named an item, so a pointless scan is not run.",
      effect: "read",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["canonicalKey"],
        properties: {
          canonicalKey: {
            type: "string",
            maxLength: 120,
            description: "The item's canonical_key, exactly as published in a desk's wants or haves, such as arduino-uno-starter-kit.",
          },
        },
      },
      execute: DeskSiteActions.findByItem,
    };
  }

  /**
   * Trace whether a named item can reach this desk through the published graphs.
   *
   * :param args: The validated arguments with canonicalKey.
   * :return: The chain, or a refusal naming the keys that do exist.
   */
  static findByItem(args) {
    return App.page.findRingForItem(args.canonicalKey);
  }

  /**
   * Describe the deterministic explanation of one ring.
   *
   * :return: The action definition.
   */
  static explainAction() {
    return {
      name: "explain_ring",
      description: "Read one ring back from this page's current results, exactly as the deterministic rule engine computed it: the desk cycle, each directed leg with its item, condition tier, walking distance and agreed meetup window, the bottleneck overlap, the total distance, the trade-offs the engine recorded, and every leg it refused between those desks with the engine's reason. Call it before recommending a ring, and pass its ringId to website_commit_ring. An id that is not in the current results is refused, and the refusal lists the ids that are.",
      effect: "read",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["ringId"],
        properties: {
          ringId: {
            type: "string",
            // A ring id is the engine's canonical key over its directed legs, so it is long: about
            // 40 characters per hop. 80 would reject a three-leg ring, which is the common case.
            maxLength: 256,
            description: "A ring_id from website_get_desk_state or website_run_ring_scan, verbatim.",
          },
        },
      },
      execute: DeskSiteActions.explain,
    };
  }

  /**
   * Explain one ring with the site's own deterministic code.
   *
   * :param args: The validated arguments with ringId.
   * :return: The explanation, or {ok: false, reason}.
   */
  static explain(args) {
    return App.page.explainRing(args.ringId);
  }

  /**
   * Describe setting the visitor's browser-local deal limits.
   *
   * :return: The action definition.
   */
  static limitsAction() {
    return {
      name: "set_private_limits",
      description: "Save the visitor's private deal limits in this browser: a maximum walking distance in kilometres, a minimum condition tier from 1 to 4, a minimum overlap in minutes, desk ids to block, and canonical item keys to exclude. These hide results on this page only; they are never sent to another desk and they change nothing on any other desk's site. Only call it when the visitor asks for a limit. It goes through this desk's own validator, which refuses an out-of-range or malformed value and changes nothing. Returns what was stored and the number of rings that survive under it, so you can tell the visitor when a limit hides everything.",
      effect: "write",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          maxDistanceKm: {
            type: "number",
            minimum: 0.1,
            maximum: 100,
            description: "Refuse any leg whose handover is further to walk than this, in kilometres.",
          },
          minCondition: {
            type: "integer",
            minimum: 1,
            maximum: 4,
            description: "Refuse any leg whose item is in worse condition than this tier.",
          },
          minOverlapMinutes: {
            type: "integer",
            minimum: 15,
            maximum: 240,
            description: "Refuse any leg whose shared pickup window is shorter than this.",
          },
          blockedDeskIds: {
            type: "array",
            maxItems: 10,
            items: { type: "string", maxLength: 40 },
            description: "Desk ids never to contact or accept a leg from.",
          },
          excludedCanonicalKeys: {
            type: "array",
            maxItems: 10,
            items: { type: "string", maxLength: 120 },
            description: "Canonical item keys never to show.",
          },
        },
      },
      execute: DeskSiteActions.setLimits,
    };
  }

  /**
   * Store limits through the page's own validator.
   *
   * :param args: The validated arguments.
   * :return: What was applied, or {ok: false, reason}.
   */
  static setLimits(args) {
    return App.page.setPrivateLimits(args);
  }

  /**
   * Describe recording a local commitment slip.
   *
   * :return: The action definition.
   */
  static commitAction() {
    const options = App.page.safe(() => App.page.ringOptions(), []);
    return {
      name: "commit_ring",
      // The reference is deliberately not a person's name: nothing about the visitor needs
      // to pass through the model to record a ring, and an agent that invents a name would
      // print it on a slip a visitor might show someone else.
      description: "Record a local commitment slip for one ring, after the visitor has agreed to it. The browser shows the exact leg table, the item that sets the bottleneck overlap and the meetup windows, and asks the visitor to confirm before anything is written. This writes to this browser's own storage only: it is not a contract, not escrow, not sent to anyone, and no other desk can see it. It needs the ringId and the expectedVersion from the website_get_desk_state you read in this turn, and the site refuses a stale version, a ring that is already recorded, and a page where no scan has run. Only call it when the visitor clearly asked to record or commit.",
      // The rules cannot be undone from the assistant, and it starts a real-world plan the
      // visitor may act on, so the runtime opens its confirmation dialog first.
      effect: "irreversible",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["ringId", "expectedVersion"],
        properties: {
          ringId: {
            type: "string",
            // A ring id is the engine's canonical key over its directed legs, so it is long: about
            // 40 characters per hop. 80 would reject a three-leg ring, which is the common case.
            maxLength: 256,
            description: "A ring_id from the current results, verbatim.",
          },
          expectedVersion: {
            type: "integer",
            minimum: 0,
            description: "The version from the website_get_desk_state you read in this turn, or from a change made after it. The site refuses when the page has moved on.",
          },
        },
      },
      execute: DeskSiteActions.commit,
    };
  }

  /**
   * Record the commitment through the page's own function.
   *
   * :param args: The validated, visitor-confirmed arguments.
   * :return: The slip receipt, or {ok: false, reason}.
   */
  static commit(args) {
    return App.page.recordCommitment(args);
  }

  /**
   * Describe erasing this desk's local data.
   *
   * :return: The action definition.
   */
  static clearAction() {
    return {
      name: "clear_local_data",
      description: "Erase this desk's local data in this browser: the visitor's private deal limits and every commitment slip recorded here. It deletes the visitor's own records, which nothing else can restore and no other desk holds a copy of, so the browser asks the visitor to confirm. It cannot undo a handover already made, and it removes nothing from any desk's published manifest. Call it only when the visitor explicitly asks to clear or delete their local data.",
      effect: "irreversible",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      execute: DeskSiteActions.clearData,
    };
  }

  /**
   * Clear local data through the page's own function.
   *
   * :return: {ok: true} with the new version.
   */
  static clearData() {
    return App.page.clearLocalData();
  }
}

// The runtime calls the module's registerActions export.
export const registerActions = DeskSiteActions.registerActions;
