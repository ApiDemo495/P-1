// LoopClear — commit_swap_leg: local commitment record + printable meetup slip.
// This is NOT escrow, NOT a contract, NOT a global reservation. It is a
// local, erasable record in this browser's localStorage (namespaced by desk_id).
// Demo slips are watermarked and never enter the real commitment log.

import { formatOverlapSlot } from '../engine/cycle-clear.js';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.setAttribute('class', className);
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

export function storageKey(deskId, suffix) {
  return `loopclear:${deskId}:${suffix}`;
}

export function loadCommitLog(deskId) {
  try {
    const raw = window.localStorage.getItem(storageKey(deskId, 'commit-log'));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function appendCommitRecord(deskId, record) {
  const log = loadCommitLog(deskId);
  log.push(record);
  try {
    window.localStorage.setItem(storageKey(deskId, 'commit-log'), JSON.stringify(log));
  } catch {
    // Storage full/blocked: record still shown on screen; warn via console only.
  }
  return log;
}

export function clearCommitLog(deskId) {
  try {
    window.localStorage.removeItem(storageKey(deskId, 'commit-log'));
  } catch {
    /* ignore */
  }
}

export function createNonce() {
  const buf = new Uint8Array(8);
  window.crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Canonical JSON snapshot (stable key order) for hashing. */
export function canonicalSnapshot(ring, isoTimestamp, nonce) {
  const legs = ring.edges.map((e) => ({
    edge_id: e.edge_id,
    from_desk: e.from_desk,
    to_desk: e.to_desk,
    item_id: e.item_id,
    want_id: e.want_id,
    canonical_key: e.canonical_key,
    title: e.title,
    condition_tier: e.condition_tier,
    overlap_minutes: e.overlap_minutes,
    distance_km: e.distance_km,
  }));
  return JSON.stringify({ ring_id: ring.ring_id, legs, created_at: isoTimestamp, nonce });
}

/**
 * Compute Slip Reference Code (e.g. LC-8F2A-91C4) from SHA-256 of the snapshot.
 * @param {string} snapshot canonical JSON
 * @returns {Promise<string>}
 */
export async function computeSlipReference(snapshot) {
  const data = new TextEncoder().encode(snapshot);
  const digest = await window.crypto.subtle.digest('SHA-256', data);
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
  return `LC-${hex.slice(0, 4)}-${hex.slice(4, 8)}`;
}

/**
 * Open the accessible, focus-trapped Confirmation Modal for commit_swap_leg.
 * Resolves to the committed record, or null if cancelled.
 * @param {object} args {ring, hostDesk, desksById, hostUtcOffset, isDemo, deskId}
 * @returns {Promise<object|null>}
 */
export function openCommitModal(args) {
  const { ring, hostDesk, desksById, hostUtcOffset, isDemo, deskId } = args;
  return new Promise((resolve) => {
    const backdrop = el('div', 'modal-backdrop');
    const modal = el('div', 'modal');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-labelledby', 'commit-modal-title');

    const title = el('h2', null, 'Action: commit_swap_leg — Record Local Commitment');
    title.setAttribute('id', 'commit-modal-title');
    modal.appendChild(title);

    const warning = el(
      'div',
      'warning-box',
      'This creates a local commitment record and printable slip in this browser (stored in localStorage under a desk-namespaced key). ' +
        'It does NOT reserve items on remote GitHub Pages sites and does NOT prevent double-booking. ' +
        'Confirm with all participants out-of-band before traveling. You can erase this record at any time by clearing browser data.',
    );
    modal.appendChild(warning);

    // Exact directed leg table.
    const table = document.createElement('table');
    const thead = document.createElement('thead');
    const headRow = document.createElement('tr');
    for (const h of ['Giver → Receiver', 'Item', 'Condition', 'Overlap Window', 'Zone Distance']) {
      const th = document.createElement('th');
      th.textContent = h;
      headRow.appendChild(th);
    }
    thead.appendChild(headRow);
    table.appendChild(thead);
    const tbody = document.createElement('tbody');
    for (const e of ring.edges) {
      const tr = document.createElement('tr');
      const cells = [
        `${e.from_desk} → ${e.to_desk}`,
        e.title,
        `Tier ${e.condition_tier}`,
        formatOverlapSlot(e.best_slot, hostUtcOffset),
        `${e.distance_km} km`,
      ];
      for (const c of cells) {
        const td = document.createElement('td');
        td.textContent = c;
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    modal.appendChild(table);

    // Two explicit checkboxes.
    const cb1 = document.createElement('input');
    cb1.setAttribute('type', 'checkbox');
    cb1.setAttribute('id', 'commit-cb1');
    const label1 = document.createElement('label');
    label1.setAttribute('for', 'commit-cb1');
    label1.appendChild(cb1);
    label1.appendChild(document.createTextNode('I have confirmed this swap with all participants out-of-band (not through LoopClear).'));
    modal.appendChild(label1);

    const cb2 = document.createElement('input');
    cb2.setAttribute('type', 'checkbox');
    cb2.setAttribute('id', 'commit-cb2');
    const label2 = document.createElement('label');
    label2.setAttribute('for', 'commit-cb2');
    label2.appendChild(cb2);
    label2.appendChild(document.createTextNode('I have read the Meetup Safety Box and will meet in a well-lit public daytime location.'));
    modal.appendChild(label2);

    // Type COMMIT to enable.
    const typeLabel = document.createElement('label');
    typeLabel.setAttribute('for', 'commit-type');
    typeLabel.textContent = 'Type COMMIT to enable the button:';
    const typeInput = document.createElement('input');
    typeInput.setAttribute('type', 'text');
    typeInput.setAttribute('id', 'commit-type');
    typeInput.setAttribute('autocomplete', 'off');
    typeInput.setAttribute('aria-describedby', 'commit-type-hint');
    const hint = el('p', 'muted', 'This prevents accidental clicks.');
    hint.setAttribute('id', 'commit-type-hint');
    modal.appendChild(typeLabel);
    modal.appendChild(typeInput);
    modal.appendChild(hint);

    const actions = el('div', 'actions');
    const confirmBtn = el('button', null, 'Record Local Commitment');
    confirmBtn.disabled = true;
    const cancelBtn = el('button', 'secondary', 'Cancel');
    actions.appendChild(confirmBtn);
    actions.appendChild(cancelBtn);
    modal.appendChild(actions);

    backdrop.appendChild(modal);
    document.body.appendChild(backdrop);

    const previouslyFocused = document.activeElement;
    const focusables = () =>
      [...modal.querySelectorAll('button, input, [tabindex]')].filter((n) => !n.disabled);

    function updateConfirm() {
      confirmBtn.disabled = !(cb1.checked && cb2.checked && typeInput.value === 'COMMIT');
    }
    cb1.addEventListener('change', updateConfirm);
    cb2.addEventListener('change', updateConfirm);
    typeInput.addEventListener('input', updateConfirm);

    function close(result) {
      document.removeEventListener('keydown', onKey, true);
      backdrop.remove();
      if (previouslyFocused && typeof previouslyFocused.focus === 'function') previouslyFocused.focus();
      resolve(result);
    }

    function onKey(ev) {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        close(null);
      } else if (ev.key === 'Tab') {
        const f = focusables();
        if (f.length === 0) return;
        const first = f[0];
        const last = f[f.length - 1];
        if (ev.shiftKey && document.activeElement === first) {
          ev.preventDefault();
          last.focus();
        } else if (!ev.shiftKey && document.activeElement === last) {
          ev.preventDefault();
          first.focus();
        }
      }
    }
    document.addEventListener('keydown', onKey, true);

    cancelBtn.addEventListener('click', () => close(null));
    backdrop.addEventListener('click', (ev) => {
      if (ev.target === backdrop) close(null);
    });

    confirmBtn.addEventListener('click', async () => {
      confirmBtn.disabled = true;
      const createdAt = new Date().toISOString();
      const nonce = createNonce();
      const snapshot = canonicalSnapshot(ring, createdAt, nonce);
      const slipRef = await computeSlipReference(snapshot);
      const record = {
        slip_ref: slipRef,
        action: 'commit_swap_leg',
        created_at: createdAt,
        nonce,
        is_demo: !!isDemo,
        host_desk_id: deskId,
        ring_id: ring.ring_id,
        legs: ring.edges.map((e) => ({
          edge_id: e.edge_id,
          from_desk: e.from_desk,
          to_desk: e.to_desk,
          title: e.title,
          condition_tier: e.condition_tier,
          overlap_minutes: e.overlap_minutes,
          best_slot: e.best_slot,
          distance_km: e.distance_km,
        })),
        coordination_hints: ring.edges.map((e) => {
          const giver = desksById.get(e.from_desk);
          return { desk_id: e.from_desk, hint: giver && giver.public_contact_hint ? giver.public_contact_hint : 'Coordinate via public board handle.' };
        }),
      };
      if (!isDemo) appendCommitRecord(deskId, record);
      close(record);
    });

    window.setTimeout(() => cb1.focus(), 0);
  });
}

/**
 * Render a printable Meetup Slip card (also used for the on-screen preview).
 * @param {HTMLElement} container
 * @param {object} record committed record
 * @param {string} hostUtcOffset
 */
export function renderSlip(container, record, hostUtcOffset) {
  container.textContent = '';
  const card = el('div', 'slip-card');
  card.setAttribute('aria-label', 'Printable meetup slip');

  if (record.is_demo) {
    card.appendChild(el('div', 'watermark', 'DEMO – NOT A REAL SWAP'));
  }

  const refLine = el('p', 'slip-ref', `Slip Reference: ${record.slip_ref}`);
  card.appendChild(refLine);
  card.appendChild(el('p', 'muted', `Created: ${record.created_at} · Action: commit_swap_leg (local record, not a contract)`));

  const table = document.createElement('table');
  const thead = document.createElement('thead');
  const hr = document.createElement('tr');
  for (const h of ['Leg', 'Item', 'Condition', 'Meetup Window', 'Distance']) {
    const th = document.createElement('th');
    th.textContent = h;
    hr.appendChild(th);
  }
  thead.appendChild(hr);
  table.appendChild(thead);
  const tbody = document.createElement('tbody');
  for (const leg of record.legs) {
    const tr = document.createElement('tr');
    const cells = [
      `${leg.from_desk} → ${leg.to_desk}`,
      leg.title,
      `Tier ${leg.condition_tier}`,
      formatOverlapSlot(leg.best_slot, hostUtcOffset),
      `${leg.distance_km} km`,
    ];
    for (const c of cells) {
      const td = document.createElement('td');
      td.textContent = c;
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  card.appendChild(table);

  card.appendChild(el('h3', null, 'Public coordination hints'));
  const ul = document.createElement('ul');
  for (const h of record.coordination_hints) {
    const li = document.createElement('li');
    li.textContent = `${h.desk_id}: ${h.hint}`;
    ul.appendChild(li);
  }
  card.appendChild(ul);

  card.appendChild(el('h3', null, 'Handoff check-off (paper verification)'));
  const checkList = el('ul', 'checkoff-list');
  for (const leg of record.legs) {
    const li = document.createElement('li');
    li.textContent = `${leg.from_desk} hands "${leg.title}" to ${leg.to_desk} — inspect condition, then tick.`;
    checkList.appendChild(li);
  }
  card.appendChild(checkList);

  const safety = el('div', 'safety-box');
  safety.appendChild(el('h3', null, 'Meetup Safety Box'));
  const safetyItems = [
    'Meet in a well-lit public daytime location (e.g., campus library/plaza).',
    'Consider bringing a friend.',
    'Inspect item condition before completing the handoff.',
    'Exchange zero cash or deposits.',
    'Pause the swap if any participant withdraws.',
    'Never share home addresses or government ID numbers in public manifests.',
  ];
  const safetyUl = document.createElement('ul');
  for (const s of safetyItems) {
    const li = document.createElement('li');
    li.textContent = s;
    safetyUl.appendChild(li);
  }
  safety.appendChild(safetyUl);
  card.appendChild(safety);

  card.appendChild(el('p', 'muted', 'Printed from local static client — zero payment, zero central server, not a legal contract.'));

  const printBtn = el('button', 'secondary no-print', 'Print Slip');
  printBtn.addEventListener('click', () => window.print());
  card.appendChild(printBtn);

  container.appendChild(card);
}
