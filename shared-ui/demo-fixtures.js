// LoopClear — offline demo fixtures (zero network requests).
// These manifests MUST deep-equal desk-b/manifest.json and desk-c/manifest.json.
// tests/cycle-clear.test.mjs enforces this; regenerate with: node scripts/sync-vendor.mjs

export const DEMO_FIXTURES = [
  {
    "desk_id": "desk-b",
    "display_name": "Engineering Co-op Desk",
    "origin": "https://apidemo495.github.io",
    "manifest_path": "/desk-b/manifest.json",
    "source": "demo-fixture",
    "manifest": {
      "schema_version": "1.0",
      "desk_id": "desk-b",
      "display_name": "Engineering Co-op Desk",
      "updated_at": "2026-12-01T09:00:00+05:30",
      "zone": {
        "label": "Maker Annex Plaza",
        "lat": 20.008,
        "lon": 75.004,
        "precision_note": "Rounded to 4 decimal places. Illustrative placeholder zone coordinates only — publish coarse zone labels, never exact locations."
      },
      "rules": {
        "max_distance_km": 5,
        "min_overlap_minutes": 30,
        "max_hops": 4,
        "pickup_windows": [
          {
            "day": "Sat",
            "start": "11:00",
            "end": "15:00",
            "utc_offset": "+05:30"
          },
          {
            "day": "Wed",
            "start": "16:00",
            "end": "19:00",
            "utc_offset": "+05:30"
          }
        ]
      },
      "haves": [
        {
          "item_id": "b-calc",
          "canonical_key": "sci-calc-fx991",
          "title": "Scientific Calculator (fx-991 class)",
          "item_type": "physical",
          "condition_tier": 3,
          "condition_note": "Like New: barely used, fresh battery.",
          "quantity": 1
        }
      ],
      "wants": [
        {
          "want_id": "b-want-lin-alg",
          "canonical_key": "linear-alg-textbook-5e",
          "title": "Linear Algebra Textbook (5th Ed.)",
          "item_type": "physical",
          "min_condition": 2,
          "max_distance_km": 5,
          "notes": "5th edition preferred; any recent edition acceptable."
        }
      ],
      "peer_hints": [
        {
          "desk_id": "desk-a",
          "manifest_url": "https://apidemo495.github.io/desk-a/manifest.json"
        },
        {
          "desk_id": "desk-c",
          "manifest_url": "https://apidemo495.github.io/desk-c/manifest.json"
        }
      ]
    }
  },
  {
    "desk_id": "desk-c",
    "display_name": "Maker & Study Desk",
    "origin": "https://apidemo495.github.io",
    "manifest_path": "/desk-c/manifest.json",
    "source": "demo-fixture",
    "manifest": {
      "schema_version": "1.0",
      "desk_id": "desk-c",
      "display_name": "Maker & Study Desk",
      "updated_at": "2026-12-01T09:00:00+05:30",
      "zone": {
        "label": "Central Library Steps",
        "lat": 20.005,
        "lon": 75.012,
        "precision_note": "Rounded to 4 decimal places. Illustrative placeholder zone coordinates only — publish coarse zone labels, never exact locations."
      },
      "rules": {
        "max_distance_km": 5,
        "min_overlap_minutes": 30,
        "max_hops": 4,
        "pickup_windows": [
          {
            "day": "Sat",
            "start": "11:30",
            "end": "14:30",
            "utc_offset": "+05:30"
          },
          {
            "day": "Fri",
            "start": "17:00",
            "end": "20:00",
            "utc_offset": "+05:30"
          }
        ]
      },
      "haves": [
        {
          "item_id": "c-arduino",
          "canonical_key": "arduino-uno-starter-kit",
          "title": "Uno Microcontroller Starter Kit",
          "item_type": "physical",
          "condition_tier": 3,
          "condition_note": "Like New: complete kit, tested working.",
          "quantity": 1
        }
      ],
      "wants": [
        {
          "want_id": "c-want-calc",
          "canonical_key": "sci-calc-fx991",
          "title": "Scientific Calculator (fx-991 class)",
          "item_type": "physical",
          "min_condition": 2,
          "max_distance_km": 5,
          "notes": "fx-991 class or equivalent; cracked-lid units not accepted."
        }
      ],
      "peer_hints": [
        {
          "desk_id": "desk-a",
          "manifest_url": "https://apidemo495.github.io/desk-a/manifest.json"
        },
        {
          "desk_id": "desk-b",
          "manifest_url": "https://apidemo495.github.io/desk-b/manifest.json"
        }
      ]
    }
  }
];
