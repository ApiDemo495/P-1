// Mounts the desk assistant inside the existing page. Loaded by index.html with:
//   <script type="module" src="./site.js"></script>
// The page needs the mount markup from assistant-section.html (see __SECTION_COMMENT__).
//
// This file imports the page script by the same URL index.html loads it from, so the
// assistant reads the one live page state instead of a second copy of it.
import { App } from "./vendor/shared-ui/consent-flow.js";

/**
 * Boots the browser runtime in the page's assistant section.
 *
 * It points the runtime at this folder, so the manifest, the network and the actions load
 * from the same place as the page. Before each irreversible action it shows its own
 * confirmation dialog, written for a visitor rather than a debugger, and it runs the site's
 * own read-only check first so a dialog is never opened for a call that cannot work.
 */
export class AssistantMount {
  /**
   * The first chat message once the visitor has a key.
   */
  static GREETING = "I can look at this desk's page and at the desks it is allowed to ask. I can find circular swaps between three or four desks, tell you why a particular handover was refused, keep your own distance and condition limits in this browser, and write down a commitment slip here if you want one. Nothing I do sends your details anywhere, and I cannot make a promise that binds anybody but you.";

  /**
   * The confirmation dialog's words for each irreversible action.
   *
   * Both actions are browser-local, which is exactly why the wording says so: a visitor who
   * thinks "commit" binds another desk would be misled by a shorter sentence.
   */
  static DIALOGS = {
    commit_ring: {
      title: "Write this swap down in this browser?",
      sentence: "This saves a commitment slip for the ring below in this browser only. No desk is told, and nothing is promised to anyone.",
      confirm: "Write the commitment slip",
      decline: "Don't write it",
    },
    clear_local_data: {
      title: "Delete this desk's local data?",
      sentence: "This deletes your private limits and every commitment slip recorded on this desk in this browser. Nothing else is touched, and it cannot be undone from here.",
      confirm: "Delete this desk's local data",
      decline: "Keep it",
    },
  };

  /**
   * Boot the runtime and report the result in the status line.
   *
   * :return: The runtime engine, or null when boot failed.
   */
  static async start() {
    const status = document.querySelector("#assistant-status");
    // The published folder holds the manifest, the actions module and the bridge, and the runtime
    // insists their URLs belong to the manifest's origin. In a browser that folder is exactly where this
    // module was served from, so the page's own address is the same answer - and it is the only right
    // one when something other than a browser fetches these files (a test harness imports them from
    // disk, where import.meta.url is a file: path and the runtime correctly refuses off-origin assets).
    const here = typeof location !== "undefined" && location && location.href ? location.href : import.meta.url;
    const siteBase = new URL("./", here).href;
    try {
      // Load the runtime here, so a missing or broken runtime is reported too.
      const { boot } = await import("./runtime/index.js");
      const booted = await boot("#agent-app", {
        originUrl: siteBase,
        sandboxWorkerUrl: new URL("runtime/sandbox-worker.js", siteBase).href,
      });
      AssistantMount.engine = booted.engine;
      AssistantMount.defaultReview = booted.engine.onActionConfirm;
      booted.engine.onActionConfirm = AssistantMount.review;
      AssistantMount.defaultConsent = booted.engine.onConsent;
      booted.engine.onConsent = AssistantMount.consent;
      const needsKey = AssistantMount.needsKey(booted.engine);
      status.textContent = needsKey
        ? "The assistant needs an AI provider key. Add one in AI model settings below; the rest of the page works without it."
        : "The assistant is connected to this page.";
      if (!needsKey) {
        AssistantMount.greet();
      }
      return booted.engine;
    } catch (error) {
      // The page must keep working without the assistant.
      status.textContent = "The assistant could not load. Every button on this page still works.";
      console.error("Assistant startup failed", error);
      return null;
    }
  }

  /**
   * Tell whether the chat needs the visitor's key before it can answer.
   *
   * :param engine: The runtime's engine.
   * :return: True when the site uses a real model, does not pay for it, and has no key.
   */
  static needsKey(engine) {
    return !engine.mockLLM
      && !engine.publisherFundedLLM
      && (!engine.byokKey || engine.byokKey === "demo");
  }

  /**
   * Replace the runtime's general first chat message with GREETING.
   */
  static greet() {
    const first = document.querySelector("#ns-msgs .ns-msg.bot");
    if (first) {
      first.textContent = AssistantMount.GREETING;
    }
  }

  /**
   * Ask the visitor to confirm actions before they run.
   *
   * :param items: The actions waiting for confirmation, each with action, origin, effect
   *   and arguments.
   * :return: True when the visitor confirms.
   * :raises Error: The site's reason, when its own check refuses the action, or when a
   *   chat form bundles one of this page's DIALOGS actions with other actions.
   */
  static async review(items) {
    let confirmed = false;
    const pageOrigin = new URL(document.URL).origin;
    // A bundled call would skip this page's details and its own check, so nothing runs.
    if (items.length > 1) {
      for (const item of items) {
        if (item.origin === pageOrigin && Object.hasOwn(AssistantMount.DIALOGS, item.action)) {
          throw new Error(`Nothing ran. "${AssistantMount.DIALOGS[item.action].confirm}" needs its own confirmation, so ask the assistant to do that on its own.`);
        }
      }
    }
    // A partner's action can share a name with one of this page's. It gets the runtime's
    // dialog, which names the partner's origin, and this page's check never runs.
    const own = items.length === 1 && items[0].origin === pageOrigin;
    if (own && Object.hasOwn(AssistantMount.DIALOGS, items[0].action)) {
      const content = AssistantMount.dialogContent(items[0]);
      if (content.refusal) {
        throw new Error(content.refusal);
      }
      confirmed = await new Promise(AssistantMount.openDialog.bind(null, content));
    } else {
      confirmed = await AssistantMount.defaultReview(items);
    }
    AssistantMount.keepFocusInChat();
    return confirmed;
  }

  /**
   * Ask the visitor, with the runtime's consent card, whether to contact another desk.
   *
   * :param info: What the card shows, such as the partner's label and host and the request.
   * :return: The card's answer, unchanged: "allow", "always" or "decline".
   */
  static async consent(info) {
    const answer = AssistantMount.defaultConsent(info);
    AssistantMount.focusConsentCard();
    const decision = await answer;
    AssistantMount.keepFocusInChat();
    return decision;
  }

  /**
   * Name the newest consent card after its title, for screen readers, and focus it.
   */
  static focusConsentCard() {
    const cards = document.querySelectorAll("#ns-msgs .ns-consent");
    const card = cards[cards.length - 1];
    const title = card ? card.querySelector(".ns-consent-title") : null;
    if (!title) {
      return;
    }
    card.setAttribute("role", "group");
    card.setAttribute("aria-label", title.textContent);
    // A visitor typing in the page's own form keeps focus, and their keystrokes.
    const active = document.activeElement;
    if (active && active !== document.body && !active.closest("#agent-app")) {
      return;
    }
    title.tabIndex = -1;
    title.focus();
  }

  /**
   * Work out what the dialog says for one action.
   *
   * :param item: An action waiting for confirmation, with action, origin, effect and
   *   arguments.
   * :return: The title, sentence, button labels, details, exact call text and refusal.
   */
  static dialogContent(item) {
    let details = {};
    try {
      details = AssistantMount.reviewDetails(item.action, item.arguments) || {};
    } catch (error) {
      // The dialog then opens the exact call, and the visitor decides.
      console.error("Could not add details to the confirmation dialog", error);
    }
    return {
      ...AssistantMount.DIALOGS[item.action],
      details: details,
      refusal: details.refusal,
      exact: `${item.action} on ${item.origin} (${item.effect})\n${JSON.stringify(item.arguments, null, 2)}`,
    };
  }

  /**
   * Give the readable details of one irreversible action from the page's own operations,
   * so no rule is copied here.
   *
   * :param action: The action name.
   * :param args: The action's arguments.
   * :return: Details by label, {refusal: reason}, or {} when the action has none.
   */
  static reviewDetails(action, args) {
    if (action === "commit_ring") {
      // One read-only check before the irreversible call, as the site's own rules state
      // them, so a dialog is never offered for a ring that cannot be recorded.
      const check = App.page.explainRing(args.ringId);
      if (!check.ok) {
        return { refusal: `Nothing was written. ${check.reason}` };
      }
      const state = App.page.getState();
      if (Number.isFinite(args.expectedVersion) && args.expectedVersion !== state.version) {
        return {
          refusal: "Nothing was written. The page changed after the assistant read it, so it has to read the state again before recording anything.",
        };
      }
      if (check.already_recorded) {
        return {
          refusal: "Nothing was written. This ring is already recorded as a commitment in this browser.",
        };
      }
      return {
        "Desks in the ring": check.cycle,
        "Legs": check.legs.map((leg) => `${leg.from_desk} gives "${leg.title}" to ${leg.to_desk}`).join(" / "),
        "Meetup window": check.shared_meetup_window,
        "Shortest overlap": `${check.bottleneck_overlap_minutes} min`,
        "Total walking distance": `${check.total_distance_km} km`,
        "Where it is stored": "This browser only",
        "What it is not": "Not a contract, not escrow, not sent to any desk",
      };
    }
    if (action === "clear_local_data") {
      const state = App.page.getState();
      const slips = state.commitments.real.length + state.commitments.demo.length;
      const limits = state.private_limits_in_effect ? "set" : "none";
      return {
        "Commitment slips deleted": String(slips),
        "Private limits": limits,
        "Never affected": "Any desk's published manifest, or another browser",
      };
    }
    return {};
  }

  /**
   * Open the confirmation dialog: a question, a plain sentence, the readable details,
   * the exact call under "Technical details", and two named buttons.
   *
   * :param content: What the dialog says, from dialogContent().
   * :param resolve: Receives true when the visitor confirms, and false otherwise.
   */
  static openDialog(content, resolve) {
    const dialog = document.createElement("dialog");
    dialog.className = "assistant-review";
    dialog.setAttribute("aria-labelledby", "assistant-review-title");
    const heading = document.createElement("h2");
    heading.id = "assistant-review-title";
    heading.textContent = content.title;
    // Start on the heading, which Enter cannot activate, so a stray Enter confirms nothing.
    heading.tabIndex = -1;
    heading.autofocus = true;
    const sentence = document.createElement("p");
    sentence.textContent = content.sentence;
    dialog.append(heading, sentence);
    const exact = document.createElement("details");
    const exactLabel = document.createElement("summary");
    exactLabel.textContent = "Technical details";
    const exactText = document.createElement("pre");
    exactText.textContent = content.exact;
    exact.append(exactLabel, exactText);
    const entries = Object.entries(content.details);
    if (entries.length) {
      const list = document.createElement("dl");
      for (const [label, value] of entries) {
        const term = document.createElement("dt");
        term.textContent = label;
        const description = document.createElement("dd");
        description.textContent = String(value);
        list.append(term, description);
      }
      dialog.append(list);
    } else {
      exact.open = true;
    }
    const confirmButton = document.createElement("button");
    confirmButton.textContent = content.confirm;
    confirmButton.addEventListener("click", dialog.close.bind(dialog, "confirm"));
    const declineButton = document.createElement("button");
    declineButton.className = "assistant-decline";
    declineButton.textContent = content.decline;
    declineButton.addEventListener("click", dialog.close.bind(dialog, "decline"));
    dialog.addEventListener("close", AssistantMount.finishDialog.bind(null, dialog, resolve));
    dialog.append(exact, confirmButton, declineButton);
    document.body.append(dialog);
    dialog.showModal();
  }

  /**
   * Remove the closed dialog and report the visitor's choice.
   *
   * :param dialog: The dialog that just closed.
   * :param resolve: Receives true when the visitor pressed the confirm button.
   */
  static finishDialog(dialog, resolve) {
    dialog.remove();
    resolve(dialog.returnValue === "confirm");
  }

  /**
   * Put focus back in the chat input when a dialog or the card left it on the page body.
   */
  static keepFocusInChat() {
    if (document.activeElement === document.body || document.activeElement === null) {
      document.querySelector("#ns-input")?.focus();
    }
  }
}

// Boot only in a browser. Node tests import this file to check the dialog's words.
if (typeof window !== "undefined") {
  await AssistantMount.start();
}
