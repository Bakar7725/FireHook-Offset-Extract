# FireHawk Panels — Bones & Offset Finder

A fully client-side web tool that extracts player bones, core offsets,
gameplay patches and anti-detect bypasses (with dual AOB scan/replace
data) from an IL2CPP `dump.cs` file. When a matching
`libil2cpp.so` is also provided, it additionally decodes the
**InitBase** family and the **Clothes** TypeInfo slot directly from
the binary and extracts original Scan AOB bytes.

Everything runs locally in the browser — your dump files are never
uploaded anywhere. No login, no backend, no build step.

## Features

- Player bones (21-field positional window + Neck aliases + Engine bones)
- Core offsets (LocalPlayer, MatchStatus, weapons, sAim group,
  Avatar/UMAData, profile fields, camera, collider, Clothes, ...)
- 20 gameplay patches + 7 anti-detect bypasses with RVA, Scan AOB
  and Replace AOB
- Works on 32-bit (ARMv7) and 64-bit (ARM64) dumps, including
  dumps whose type-reference names are scrambled
- Exports: offsets `.txt`, C++ header, C# class, JSON,
  GameGuardian Lua, Frida JS
- Live dump search and code generator
- Black/Red UI with a collapsible merged sidebar

## Verified totals (dump-only)

| Dump | Bones | Core | Patches + Anti-Detect | Total |
|---|---|---|---|---|
| OB54 (32-bit) | 38 | 89 | 21 + 9 | 157 |
| OB55 (32-bit) | 38 | 91 | 21 + 9 | 159 |
| OB56 (32-bit) | 38 | 91 | 21 + 9 | 159 |
| OB55 V8A (64-bit) | 38 | 88 | 20 + 7 | 153 |

With a matching `libil2cpp.so` loaded, the InitBase family
(`InitBase`, `InitBase_VAddr`, `InitBase_File`, `GameFacade_Script`),
the `Clothes` offset and per-patch Scan AOBs are added
(OB55 dump + .so = 164).

## Run locally

Any static server works:

```bash
npx serve .
# or
python3 -m http.server 8000
```

Then open http://localhost:8000 — load your `dump.cs`, optionally
drop the matching `libil2cpp.so`, and click **ANALYZE**.

## Deploy on Vercel

This is a zero-configuration static site (see `vercel.json`:
`framework: null`, clean URLs, long-lived immutable caching for the
versioned CSS/JS/logo assets). No build command and no environment
variables are required.

### Option 1 — Import from GitHub (recommended)

1. Push this folder to a GitHub repository (see below).
2. Go to [vercel.com](https://vercel.com) → **Add New → Project**.
3. Import your repository. Vercel auto-detects it as a static site
   (Framework Preset: **Other**).
4. Click **Deploy** — done. Your site is live at
   `https://<your-project>.vercel.app`.

Every `git push` to the connected branch redeploys automatically.

### Option 2 — Vercel CLI

```bash
npm i -g vercel
vercel --prod
```

### Push this project to GitHub

```bash
cd firehawk-vercel
git init
git add .
git commit -m "FireHawk Panels - Bones & Offset Finder"
git branch -M main
git remote add origin https://github.com/<your-username>/firehawk-panels.git
git push -u origin main
```

## Project structure

```
firehawk-vercel/
├── index.html      # App shell: navbar, sidebar, tabs, footer
├── style.css       # Black/Red theme + layout
├── app.js          # Dump parser, structural resolver, ELF decoder, exports
├── logo.png        # FireHawk logo
├── vercel.json     # Vercel config (framework: null, cleanUrls, cache headers)
├── package.json    # npm metadata + local dev script (no dependencies)
├── .gitignore
└── README.md
```

## Notes

- Assets are referenced with cache-busting query strings
  (`style.css?v=11`, `app.js?v=15`); bump them when you ship changes.
- The `libil2cpp.so` file is optional — without it you still get all
  dump-only offsets; the binary unlocks InitBase/Clothes decoding
  and exact Scan AOB extraction.
- Works on any static host (Vercel, Netlify, GitHub Pages, any
  plain web server) — just serve the folder root.
