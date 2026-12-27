/**
 * LoopClear — commitment slip (commit_swap_leg) flow.
 *
 * commit_swap_leg creates a local, read-only-in-spirit commitment record and a
 * printable meetup slip. It is NOT atomic escrow, NOT a binding contract, and
 * NOT a global reservation. It never leaves the browser.
 */

import { stableStringify, formatSlot } from '../engine/cycle-clear.js';
import { DEMO_WATERMARK } from './demo-fixtures.js';

const HONESTY_WARNING =
  'This records a local commitment and a printable slip in this browser only. ' +
  'It is not a reservation: anyone can still offer the same item elsewhere, and this does NOT ' +
  'lock items on remote GitHub Pages sites or prevent double-booking. ' +
  'It can be erased at any time with "Clear Local Data" or by clearing browser data. ' +
  'Confirm with all participants out-of-band before traveling.';

const SAFETY_ITEMS = [
  'Meet in a well-lit public daytime location (for example a campus library or plaza).',
  'Consider bringing a friend and tell someone where you are going.',
  'Inspect item condition before completing each handoff.',
  'Exchange zero cash and zero deposits.',
  'Pause the swap if any participant withdraws.',
  'Never share home addresses or government ID numbers in public manifests.',
];

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function conditionLabel(tier) {
  return ['', 'Fair (1)', 'Good (2)', 'Like New (3)', 'New / Verified Slot (4)'][tier] || `Tier ${tier}`;
}

/** Build the deterministic snapshot that is hashed for the slip reference. */
export function buildSlipSnapshot({ ring, demo, committedAt, nonce }) {
  return {
    schema: 'loopclear-slip/1',
    demo: Boolean(demo),
    desk_cycle: ring.desk_cycle,
    hop_count: ring.hop_count,
    bottleneck_overlap_minutes: ring.bottleneck_overlap_minutes,
    total_distance_km: ring.total_distance_km_display,
    legs: ring.edges.map((edge) => ({
      from_desk: edge.from_desk,
      to_desk: edge.to_desk,
      item_id: edge.item_id,
      want_id: edge.want_id,
      canonical_key: edge.canonical_key,
      title: edge.title,
      condition_tier: edge.condition_tier,
      min_condition: edge.min_condition,
      overlap_minutes: edge.overlap_minutes,
      best_slot: edge.best_slot,
      distance_km: edge.distance_km_display,
    })),
    committed_at: committedAt,
    nonce,
  };
}

/**
 * Slip references need Web Crypto, which browsers only expose in secure contexts
 * (https:, or http://localhost / http://127.0.0.1). A community host serving plain
 * http on a LAN address would otherwise fail with an opaque TypeError.
 */
export function cryptoAvailability() {
  const missing = [];
  const c = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
  if (!c) missing.push('crypto');
  else {
    if (typeof c.getRandomValues !== 'function') missing.push('crypto.getRandomValues');
    if (!c.subtle || typeof c.subtle.digest !== 'function') missing.push('crypto.subtle.digest');
  }
  return { ok: missing.length === 0, missing };
}

function randomNonce() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Compute the short Slip Reference Code, e.g. LC-8F2A-91C4. */
export async function computeSlipRef(snapshot) {
  const encoded = new TextEncoder().encode(stableStringify(snapshot));
  const digest = await crypto.subtle.digest('SHA-256', encoded);
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
  return `LC-${hex.slice(0, 4)}-${hex.slice(4, 8)}`;
}

/** Create the printable slip element. */
export function createSlipElement(record) {
  const { ring, slip_ref, committed_at, demo, hostOffsetMinutes, desksById, hostDeskId } = record;
  const offset = typeof hostOffsetMinutes === 'number' ? hostOffsetMinutes : 0;
  const desks = desksById || {};

  const slip = el('article', 'slip');
  slip.setAttribute('aria-label', 'Printable meetup slip');

  const header = el('div', 'slip__header');
  const headerLeft = el('div');
  headerLeft.appendChild(el('div', 'slip__ref', slip_ref));
  headerLeft.appendChild(el('div', 'small muted', `Created ${committed_at}`));
  header.appendChild(headerLeft);
  if (demo) header.appendChild(el('div', 'slip__watermark', DEMO_WATERMARK));
  slip.appendChild(header);

  slip.appendChild(el('h3', null, `Ring ${ring.desk_cycle_display} — ${ring.hop_count} directed legs`));
  const summary = el('dl', 'kv');
  const addKv = (term, value) => {
    summary.appendChild(el('dt', null, term));
    summary.appendChild(el('dd', null, value));
  };
  addKv('Bottleneck overlap', `${ring.bottleneck_overlap_minutes} minutes`);
  addKv('Total travel', `~${ring.total_distance_km_display} km`);
  if (ring.shared_slot_overlap && ring.shared_slot_overlap.slot) {
    addKv('Simultaneous overlap', `${ring.shared_slot_overlap.minutes} min (${formatSlot(ring.shared_slot_overlap.slot, offset)})`);
  }
  addKv('Host desk', hostDeskId || 'unknown');
  slip.appendChild(summary);

  slip.appendChild(el('h3', null, 'Directed legs (Giver → Receiver)'));
  const tableWrap = el('div', 'table-wrap');
  const table = document.createElement('table');
  const caption = el('caption', null, 'Every leg must be confirmed out-of-band before meeting.');
  table.appendChild(caption);
  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  for (const heading of ['Giver → Receiver', 'Item', 'Condition', 'Overlap window', 'Zone distance']) {
    headRow.appendChild(el('th', null, heading));
  }
  thead.appendChild(headRow);
  table.appendChild(thead);
  const tbody = document.createElement('tbody');
  for (const edge of ring.edges) {
    const row = document.createElement('tr');
    const giver = desks[edge.from_desk];
    const receiver = desks[edge.to_desk];
    row.appendChild(
      el('td', null, `${giver ? giver.display_name : edge.from_desk} → ${receiver ? receiver.display_name : edge.to_desk}`),
    );
    row.appendChild(el('td', null, `${edge.title} (${edge.canonical_key})`));
    row.appendChild(el('td', null, `${conditionLabel(edge.condition_tier)} (min ${edge.min_condition})`));
    row.appendChild(el('td', null, `${edge.overlap_minutes} min — ${formatSlot(edge.best_slot, offset)}`));
    row.appendChild(el('td', null, `${edge.distance_km_display} km`));
    tbody.appendChild(row);
  }
  table.appendChild(tbody);
  tableWrap.appendChild(table);
  slip.appendChild(tableWrap);

  slip.appendChild(el('h3', null, 'Coordination hints'));
  const hints = el('ul');
  const hostHint = record.contactHint;
  const hintItem = el('li', null, hostHint || 'Ask each desk for its public coordination handle.');
  hints.appendChild(hintItem);
  const generic = el('li', null, 'No private contact data is published in manifests; coordinate only through public handles.');
  hints.appendChild(generic);
  slip.appendChild(hints);

  slip.appendChild(el('h3', null, 'Participant handoff check-off'));
  for (const edge of ring.edges) {
    const line = el('div', 'checkline');
    line.appendChild(el('span', 'checkbox-box'));
    line.appendChild(
      el('span', null, `Desk ${edge.from_desk} hands "${edge.title}" to desk ${edge.to_desk} — condition inspected and accepted.`),
    );
    slip.appendChild(line);
  }

  slip.appendChild(el('h3', null, 'Meetup safety box'));
  const safety = el('div', 'safety-box');
  const safetyList = el('ul');
  for (const item of SAFETY_ITEMS) safetyList.appendChild(el('li', null, item));
  safety.appendChild(safetyList);
  slip.appendChild(safety);

  slip.appendChild(
    el(
      'p',
      'slip__note',
      'Printed from local static client — zero payment, zero central server, not a legal contract. ' +
        'This slip is a local commitment record, not a reservation; static GitHub Pages hosts cannot lock items globally.',
    ),
  );
  return slip;
}

/* ------------------------------------------------------------------ */
/* local commitment log (localStorage, namespaced by desk_id)          */
/* ------------------------------------------------------------------ */

function logKey(deskId, demo) {
  return `loopclear:${deskId}:${demo ? 'demo-commitments' : 'commitments'}`;
}

export function loadCommitments(deskId, demo = false) {
  try {
    const raw = localStorage.getItem(logKey(deskId, demo));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * Find an existing local record for the same canonical ring. The slip nonce makes
 * every reference code unique, so ring_id (the rotated edge_id sequence) is the
 * only stable identity to guard re-commits with.
 */
export function findCommitmentByRing(deskId, ringId, demo = false) {
  return loadCommitments(deskId, demo).find((item) => item.ring && item.ring.ring_id === ringId) || null;
}

export function saveCommitment(deskId, record, demo = false) {
  const list = loadCommitments(deskId, demo);
  const existing = list.find((item) => item.ring && record.ring && item.ring.ring_id === record.ring.ring_id);
  if (existing) return list; // refuse an accidental re-commit of the same ring
  if (!list.some((item) => item.slip_ref === record.slip_ref)) {
    list.push(record);
  }
  localStorage.setItem(logKey(deskId, demo), JSON.stringify(list));
  return list;
}

export function clearCommitments(deskId, demo = false) {
  localStorage.removeItem(logKey(deskId, demo));
}

/* ------------------------------------------------------------------ */
/* confirmation modal                                                  */
/* ------------------------------------------------------------------ */

function focusableElements(modal) {
  return [
    ...modal.querySelectorAll(
      'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ),
  ];
}

function trapTab(modal, event) {
  if (event.key !== 'Tab') return;
  const focusables = focusableElements(modal);
  if (focusables.length === 0) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

/**
 * Open the accessible commitment confirmation modal.
 * @returns {{ close: Function }}
 */
/**
 * Build and store one commitment record. Shared by the commit modal and by the agent
 * site action, so an assistant can never apply weaker rules than a visitor clicking the
 * button: same ring lookup, same duplicate refusal, same snapshot and slip reference.
 *
 * :param {{ring: object, hostDeskId: string, hostOffsetMinutes?: number, demo?: boolean,
 *   contactHint?: string}} options
 * :return: Promise resolving to {ok: true, record} or {ok: false, reason}.
 */
export async function recordCommitment({ ring, hostDeskId, hostOffsetMinutes = 0, demo = false, contactHint = '' }) {
  if (!ring || !ring.ring_id) {
    return { ok: false, reason: 'No ring was given. Ask for a ring id from the current results.' };
  }
  if (!hostDeskId) {
    return { ok: false, reason: 'This page does not know which desk it belongs to.' };
  }
  const existing = findCommitmentByRing(hostDeskId, ring.ring_id, demo);
  if (existing) {
    return {
      ok: false,
      reason: `This ring is already recorded locally as ${existing.slip_ref}. Clear local data first if you mean to replace it.`,
    };
  }
  const available = cryptoAvailability();
  if (!available.ok) {
    return {
      ok: false,
      reason: `Recording a commitment needs Web Crypto (${available.missing.join(', ')}), which this page does not have. It needs a secure context.`,
    };
  }
  const nonce = randomNonce();
  const committedAt = new Date().toISOString();
  const snapshot = buildSlipSnapshot({ ring, demo, committedAt, nonce });
  const slipRef = await computeSlipRef(snapshot);
  const record = {
    slip_ref: slipRef,
    committed_at: committedAt,
    nonce,
    demo: Boolean(demo),
    ring: {
      ring_id: ring.ring_id,
      desk_cycle: ring.desk_cycle,
      desk_cycle_display: ring.desk_cycle_display,
      hop_count: ring.hop_count,
      bottleneck_overlap_minutes: ring.bottleneck_overlap_minutes,
      total_distance_km_display: ring.total_distance_km_display,
      shared_slot_overlap: ring.shared_slot_overlap,
      edges: ring.edges,
    },
    snapshot,
    hostDeskId,
    hostOffsetMinutes,
    contactHint,
  };
  const saved = saveCommitment(hostDeskId, record, demo);
  if (saved && saved.ok === false) {
    return { ok: false, reason: saved.reason || 'This browser refused to store the commitment.' };
  }
  return { ok: true, record };
}

/**
 * Report a refused or failed commitment inside the open modal.
 *
 * :param string message: The reason to show.
 */
function showCommitError(message) {
  const backdrop = document.querySelector ? document.querySelector('.modal-backdrop') : null;
  const target = backdrop || (typeof document !== 'undefined' ? document.body : null);
  if (!target) return;
  const existing = target.querySelector ? target.querySelector('.commit-error') : null;
  if (existing) existing.remove();
  const note = el('p', 'notice notice--danger commit-error', message);
  note.setAttribute('role', 'alert');
  const confirmButton = target.querySelector ? target.querySelector('.modal__actions') : null;
  if (confirmButton) confirmButton.appendChild(note);
  else target.appendChild(note);
}

export function openCommitModal({ ring, desksById = {}, hostDeskId, hostOffsetMinutes = 0, demo = false, contactHint = '', onConfirmed = () => {} }) {
  const backdrop = el('div', 'modal-backdrop');
  const modal = el('div', 'modal');
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-labelledby', 'commit-modal-title');

  const title = el('h2', 'modal__title', 'Action: commit_swap_leg (Record Local Commitment)');
  title.id = 'commit-modal-title';
  modal.appendChild(title);

  modal.appendChild(el('p', 'muted small', `Ring ${ring.desk_cycle_display} — ${ring.hop_count} directed legs.`));

  // 1. exact directed leg table
  modal.appendChild(el('h3', null, 'Directed leg table'));
  const tableWrap = el('div', 'table-wrap');
  const table = document.createElement('table');
  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  for (const heading of ['Giver → Receiver', 'Item', 'Condition', 'Overlap Window', 'Zone Distance']) {
    headRow.appendChild(el('th', null, heading));
  }
  thead.appendChild(headRow);
  table.appendChild(thead);
  const tbody = document.createElement('tbody');
  for (const edge of ring.edges) {
    const row = document.createElement('tr');
    row.appendChild(el('td', null, `${edge.from_desk} → ${edge.to_desk}`));
    row.appendChild(el('td', null, edge.title));
    row.appendChild(el('td', null, `${conditionLabel(edge.condition_tier)}`));
    row.appendChild(el('td', null, formatSlot(edge.best_slot, hostOffsetMinutes)));
    row.appendChild(el('td', null, `${edge.distance_km_display} km`));
    tbody.appendChild(row);
  }
  table.appendChild(tbody);
  tableWrap.appendChild(table);
  modal.appendChild(tableWrap);

  // 2. honesty warning
  const warning = el('p', null, HONESTY_WARNING);
  warning.className = 'notice notice--danger';
  modal.appendChild(warning);
  const storageNote = el(
    'p',
    'small muted',
    'The commitment log is stored in this browser’s localStorage under a desk-namespaced key and is never transmitted. ' +
      'Clearing browser data erases it.',
  );
  modal.appendChild(storageNote);

  // 3. two explicit checkboxes + typed COMMIT
  const coord = document.createElement('label');
  coord.className = 'checkbox';
  const coordInput = document.createElement('input');
  coordInput.type = 'checkbox';
  coordInput.id = 'commit-coord';
  coord.appendChild(coordInput);
  coord.appendChild(document.createTextNode('I have an out-of-band coordination plan with all participants.'));
  modal.appendChild(coord);

  const safety = document.createElement('label');
  safety.className = 'checkbox';
  const safetyInput = document.createElement('input');
  safetyInput.type = 'checkbox';
  safetyInput.id = 'commit-safety';
  safety.appendChild(safetyInput);
  safety.appendChild(document.createTextNode('I have read the physical meetup safety checklist.'));
  modal.appendChild(safety);

  const commitField = el('div', 'field');
  commitField.appendChild(el('label', null, 'Type COMMIT to enable the button'));
  commitField.querySelector('label').setAttribute('for', 'commit-typed');
  const commitInput = document.createElement('input');
  commitInput.type = 'text';
  commitInput.id = 'commit-typed';
  commitInput.autocomplete = 'off';
  commitInput.addEventListener('input', () => {
    commitInput.setAttribute('aria-invalid', commitInput.value === 'COMMIT' ? 'false' : 'true');
    updateConfirmState();
  });
  commitField.appendChild(commitInput);
  modal.appendChild(commitField);

  const actions = el('div', 'modal__actions');
  const cancelBtn = el('button', 'btn--ghost', 'Cancel');
  cancelBtn.type = 'button';
  const confirmBtn = el('button', 'btn--primary', 'Record Local Commitment');
  confirmBtn.type = 'button';
  confirmBtn.disabled = true;
  actions.appendChild(cancelBtn);
  actions.appendChild(confirmBtn);
  modal.appendChild(actions);

  const status = el('p', 'visually-hidden', '');
  status.setAttribute('aria-live', 'polite');
  modal.appendChild(status);

  // Without Web Crypto there is no nonce and no slip reference: refuse up front
  // instead of failing on the final click.
  const cryptoCheck = cryptoAvailability();
  if (!cryptoCheck.ok) {
    const blocker = el(
      'p',
      'notice notice--danger',
      'A commitment slip cannot be created in this browser context: ' +
        `${cryptoCheck.missing.join(', ')} is unavailable. Web Crypto requires a secure ` +
        'context (https://, or http://localhost / http://127.0.0.1). Re-open this desk over https ' +
        'or localhost. Nothing has been recorded.',
    );
    blocker.setAttribute('data-crypto-block', '1');
    modal.appendChild(blocker);
    coordInput.disabled = true;
    safetyInput.disabled = true;
    commitInput.disabled = true;
    confirmBtn.disabled = true;
    cancelBtn.textContent = 'Close';
    status.textContent = 'Commitment disabled: Web Crypto unavailable in this context.';
  }

  backdrop.appendChild(modal);

  const previouslyFocused = document.activeElement;

  function updateConfirmState() {
    const ready = coordInput.checked && safetyInput.checked && commitInput.value === 'COMMIT';
    confirmBtn.disabled = !ready;
    status.textContent = ready ? 'Commitment button enabled.' : 'Complete all confirmations to enable the commitment button.';
  }

  function close() {
    document.removeEventListener('keydown', onKeyDown);
    if (backdrop.parentNode) backdrop.parentNode.removeChild(backdrop);
    if (previouslyFocused && typeof previouslyFocused.focus === 'function') previouslyFocused.focus();
  }

  function onKeyDown(event) {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
      return;
    }
    trapTab(modal, event);
  }

  cancelBtn.addEventListener('click', close);
  coordInput.addEventListener('change', updateConfirmState);
  safetyInput.addEventListener('change', updateConfirmState);

  confirmBtn.addEventListener('click', async () => {
    if (confirmBtn.disabled) return;
    // Guard: the same canonical ring is already recorded in this browser's log.
    const existing = findCommitmentByRing(hostDeskId, ring.ring_id, demo);
    if (existing) {
      status.textContent =
        `This ring is already recorded locally as slip ${existing.slip_ref}. ` +
        'Use "Clear Local Data" before recording it again.';
      confirmBtn.disabled = false;
      confirmBtn.textContent = 'Record Local Commitment';
      return;
    }
    confirmBtn.disabled = true;
    confirmBtn.textContent = 'Recording…';
    try {
      const outcome = await recordCommitment({ ring, hostDeskId, hostOffsetMinutes, demo, contactHint });
      if (!outcome.ok) {
        showCommitError(outcome.reason);
        return;
      }
      const record = outcome.record;
      close();
      onConfirmed(record);
    } catch (err) {
      confirmBtn.disabled = false;
      confirmBtn.textContent = 'Record Local Commitment';
      status.textContent = `Could not create the slip: ${err && err.message ? err.message : 'unknown error'}.`;
    }
  });

  document.addEventListener('keydown', onKeyDown);
  document.body.appendChild(backdrop);
  const firstFocusable = focusableElements(modal)[0];
  if (firstFocusable) firstFocusable.focus();
  updateConfirmState();

  return { close };
}
