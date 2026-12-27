/**
 * LoopClear — offline demo fixtures.
 *
 * Used ONLY by the clearly-labelled "Offline Preview (local fixture — zero
 * network requests)" mode. These fixtures are also valid inputs for the
 * schema validator and the deterministic engine.
 */

export const DEMO_WATERMARK = 'DEMO – NOT A REAL SWAP';

export const DEMO_DESKS = {
  'desk-a': {
    schema_version: '1.0',
    desk_id: 'desk-a',
    display_name: 'North Hall Desk',
    updated_at: '2026-12-20T10:00:00Z',
    zone: {
      label: 'Campus North Gate',
      lat: 20.0,
      lon: 75.0,
      precision_note: 'Illustrative rounded zone coordinate (2 decimal places), not a home address or room number.',
    },
    rules: {
      max_distance_km: 5,
      min_overlap_minutes: 30,
      max_hops: 4,
      pickup_windows: [
        { day: 'Sat', start: '10:00', end: '14:00', utc_offset: '+05:30' },
        { day: 'Mon', start: '17:00', end: '20:00', utc_offset: '+05:30' },
      ],
    },
    haves: [
      {
        item_id: 'a-lin-alg',
        canonical_key: 'linear-alg-textbook-5e',
        title: 'Linear Algebra Textbook (5th Ed.)',
        item_type: 'physical',
        condition_tier: 3,
        condition_note: 'Like New — minimal markings',
        quantity: 1,
      },
      {
        item_id: 'a-worn-calc',
        canonical_key: 'sci-calc-fx991',
        title: 'Backup Scientific Calculator (cracked lid)',
        item_type: 'physical',
        condition_tier: 1,
        condition_note: 'Fair — cracked lid, fully working',
        quantity: 1,
      },
    ],
    wants: [
      {
        want_id: 'a-want-arduino',
        canonical_key: 'arduino-uno-starter-kit',
        title: 'Arduino Uno Starter Kit',
        item_type: 'physical',
        min_condition: 2,
        max_distance_km: 5,
        min_overlap_minutes: 30,
        notes: 'Prefer a complete starter kit.',
      },
    ],
    peer_hints: [
      { desk_id: 'desk-b', manifest_url: 'https://loopclear.github.io/desk-b/manifest.json' },
      { desk_id: 'desk-c', manifest_url: 'https://loopclear.github.io/desk-c/manifest.json' },
    ],
  },
  'desk-b': {
    schema_version: '1.0',
    desk_id: 'desk-b',
    display_name: 'Engineering Co-op Desk',
    updated_at: '2026-12-20T10:05:00Z',
    zone: {
      label: 'Maker Annex Plaza',
      lat: 20.008,
      lon: 75.004,
      precision_note: 'Illustrative rounded zone coordinate (3 decimal places), not a home address or room number.',
    },
    rules: {
      max_distance_km: 5,
      min_overlap_minutes: 30,
      max_hops: 4,
      pickup_windows: [
        { day: 'Sat', start: '11:00', end: '15:00', utc_offset: '+05:30' },
        { day: 'Wed', start: '16:00', end: '19:00', utc_offset: '+05:30' },
      ],
    },
    haves: [
      {
        item_id: 'b-calc',
        canonical_key: 'sci-calc-fx991',
        title: 'Scientific Calculator (fx-991 class)',
        item_type: 'physical',
        condition_tier: 3,
        condition_note: 'Like New — includes case',
        quantity: 1,
      },
    ],
    wants: [
      {
        want_id: 'b-want-lin-alg',
        canonical_key: 'linear-alg-textbook-5e',
        title: 'Linear Algebra Textbook (any recent edition)',
        item_type: 'physical',
        min_condition: 2,
        max_distance_km: 5,
        min_overlap_minutes: 30,
        notes: '5th edition preferred.',
      },
    ],
    peer_hints: [
      { desk_id: 'desk-a', manifest_url: 'https://loopclear.github.io/desk-a/manifest.json' },
      { desk_id: 'desk-c', manifest_url: 'https://loopclear.github.io/desk-c/manifest.json' },
    ],
  },
  'desk-c': {
    schema_version: '1.0',
    desk_id: 'desk-c',
    display_name: 'Maker & Study Desk',
    updated_at: '2026-12-20T10:10:00Z',
    zone: {
      label: 'Central Library Steps',
      lat: 20.005,
      lon: 75.012,
      precision_note: 'Illustrative rounded zone coordinate (3 decimal places), not a home address or room number.',
    },
    rules: {
      max_distance_km: 5,
      min_overlap_minutes: 30,
      max_hops: 4,
      pickup_windows: [
        { day: 'Sat', start: '11:30', end: '14:30', utc_offset: '+05:30' },
        { day: 'Fri', start: '17:00', end: '20:00', utc_offset: '+05:30' },
      ],
    },
    haves: [
      {
        item_id: 'c-arduino',
        canonical_key: 'arduino-uno-starter-kit',
        title: 'Uno Microcontroller Starter Kit',
        item_type: 'physical',
        condition_tier: 3,
        condition_note: 'Like New — all cables included',
        quantity: 1,
      },
    ],
    wants: [
      {
        want_id: 'c-want-calc',
        canonical_key: 'sci-calc-fx991',
        title: 'Scientific Calculator (fx-991 class)',
        item_type: 'physical',
        min_condition: 2,
        max_distance_km: 5,
        min_overlap_minutes: 30,
        notes: 'Must power on and pass a quick button test.',
      },
    ],
    peer_hints: [
      { desk_id: 'desk-a', manifest_url: 'https://loopclear.github.io/desk-a/manifest.json' },
      { desk_id: 'desk-b', manifest_url: 'https://loopclear.github.io/desk-b/manifest.json' },
    ],
  },
};

/** Demo host config: mirrors the production desk.config.json peer allowlist. */
export const DEMO_CONFIGS = {
  'desk-a': {
    schema_version: '1.0',
    desk_id: 'desk-a',
    display_name: 'North Hall Desk',
    allowed_peers: [
      {
        desk_id: 'desk-b',
        origin: 'https://loopclear.github.io',
        manifest_path: '/desk-b/manifest.json',
        label: 'Engineering Co-op Desk',
      },
      {
        desk_id: 'desk-c',
        origin: 'https://loopclear.github.io',
        manifest_path: '/desk-c/manifest.json',
        label: 'Maker & Study Desk',
      },
    ],
    limits: {
      max_hops: 4,
      max_peers_per_run: 8,
      fetch_timeout_ms: 5000,
      max_manifest_bytes: 65536,
      min_overlap_minutes: 30,
    },
    public_contact_hint: 'Confirm via campus board handle @north-desk before meetup.',
  },
  'desk-b': {
    schema_version: '1.0',
    desk_id: 'desk-b',
    display_name: 'Engineering Co-op Desk',
    allowed_peers: [
      {
        desk_id: 'desk-a',
        origin: 'https://loopclear.github.io',
        manifest_path: '/desk-a/manifest.json',
        label: 'North Hall Desk',
      },
      {
        desk_id: 'desk-c',
        origin: 'https://loopclear.github.io',
        manifest_path: '/desk-c/manifest.json',
        label: 'Maker & Study Desk',
      },
    ],
    limits: {
      max_hops: 4,
      max_peers_per_run: 8,
      fetch_timeout_ms: 5000,
      max_manifest_bytes: 65536,
      min_overlap_minutes: 30,
    },
    public_contact_hint: 'Confirm via co-op board handle @maker-annex before meetup.',
  },
  'desk-c': {
    schema_version: '1.0',
    desk_id: 'desk-c',
    display_name: 'Maker & Study Desk',
    allowed_peers: [
      {
        desk_id: 'desk-a',
        origin: 'https://loopclear.github.io',
        manifest_path: '/desk-a/manifest.json',
        label: 'North Hall Desk',
      },
      {
        desk_id: 'desk-b',
        origin: 'https://loopclear.github.io',
        manifest_path: '/desk-b/manifest.json',
        label: 'Engineering Co-op Desk',
      },
    ],
    limits: {
      max_hops: 4,
      max_peers_per_run: 8,
      fetch_timeout_ms: 5000,
      max_manifest_bytes: 65536,
      min_overlap_minutes: 30,
    },
    public_contact_hint: 'Confirm via library desk handle @central-library before meetup.',
  },
};

export function getDemoManifest(deskId) {
  const manifest = DEMO_DESKS[deskId];
  return manifest ? JSON.parse(JSON.stringify(manifest)) : null;
}

export function getDemoConfig(deskId) {
  const config = DEMO_CONFIGS[deskId];
  return config ? JSON.parse(JSON.stringify(config)) : null;
}
