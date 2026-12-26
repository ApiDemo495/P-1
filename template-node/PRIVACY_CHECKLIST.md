# LoopClear — Pre-Commit Privacy Checklist

Run through this checklist **before** pushing your desk to GitHub Pages.
LoopClear publishes only what is in `manifest.json` and `desk.config.json` —
assume both files are world-readable forever.

## Never publish

- [ ] Home addresses, hostel room numbers, or exact GPS coordinates.
      Publish only coarse zone labels (e.g. "Campus North Gate") and
      coordinates rounded to **4 decimal places** or coarser.
- [ ] Phone numbers, email addresses, or government ID numbers — unless you
      intentionally want them public.
- [ ] Private deal limits (`My Private Deal Limits` panel). These live only
      in the visitor's browser and are never written to any file you commit.
- [ ] API keys, tokens, or secrets of any kind. LoopClear needs none.

## Verify before committing

- [ ] `desk.config.json` → `allowed_peers` contains **exact origins only**
      (`https://<user>.github.io`, no paths/queries), and `manifest_path`
      values start with `/` and end with `.json`.
- [ ] Every `allowed_peers` origin is a desk you actually trust to serve
      manifests. A malicious peer can only serve data — it cannot execute
      code — but it will see visitors' IP addresses when they consent to fetch.
- [ ] `manifest.json` → `zone.lat` / `zone.lon` have at most 4 decimal places.
- [ ] `public_contact_hint` is a public coordination handle you chose to share.
- [ ] Run `node scripts/sync-vendor.mjs` so `vendor/` copies and the CSP
      `<meta>` in `index.html` match your config.
- [ ] Run `node --test` — all tests must pass (CSP/config/vendor agreement
      is enforced by tests).
- [ ] Open the desk locally (`node scripts/dev-server.mjs`) and confirm the
      scan flow works before deploying.

## Remember

- A static site **cannot** lock items or prevent double-booking. LoopClear
  slips are local records, not reservations. Always confirm out-of-band.
- Desks sharing one origin (e.g. `user.github.io/desk-b/` and
  `user.github.io/desk-c/`) can read each other's browser storage.
  Storage keys are namespaced by `desk_id`, but treat same-origin desks as
  mutually trusting.
