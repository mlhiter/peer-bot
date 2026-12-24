# peer-bot Brand & Logo Guidelines

**Concept — Shadow Dialogue（双影对话）**  
Two equal rounded dialogue bubbles separated by a tangent-continuous negative-space arc: the solid Harbor Teal bubble represents the local host/owner, the hollow Signal Coral bubble represents the colleague-facing avatar, and the unbroken arc channel represents the hard local sandbox boundary.

---

## Brand Colours

| Role | Name | HEX | RGB | CMYK (approx.) | Pantone (approx.) | Usage |
|---|---|---|---|---|---|---|
| Primary (Light UI) | Harbor Teal | `#0D6E6E` | `13, 110, 110` | `88, 25, 45, 22` | `7718 C` | Host bubble, mono mark |
| Accent (Light UI) | Signal Coral | `#F06449` | `240, 100, 73` | `0, 72, 74, 0` | `171 C` | Avatar bubble, highlights |
| Wordmark / Ink | Deep Slate Teal | `#10343B` | `16, 52, 59` | `85, 50, 48, 52` | `5463 C` | Wordmark, headings |
| Primary (Dark UI) | Bright Teal | `#14B8A6` | `20, 184, 166` | `76, 0, 42, 0` | `3265 C` | Host bubble on dark backgrounds |
| Accent (Dark UI) | Bright Coral | `#FF7357` | `255, 115, 87` | `0, 66, 68, 0` | `170 C` | Avatar bubble on dark backgrounds |
| Wordmark (Dark UI) | Cool Slate White | `#F1F5F9` | `241, 245, 249` | `4, 2, 1, 0` | — | Wordmark on dark backgrounds |
| Avatar / Icon Tile | Ice Mist | `#F2F7F7` | `242, 247, 247` | `5, 1, 2, 0` | — | Feishu avatar & light app-icon tile |
| Dark Icon Tile | Deep Harbor | `#0C262B` | `12, 38, 43` | `88, 55, 52, 65` | — | Dark app-icon tile |

---

## Clear Space & Minimum Sizes

- **Clear space**: keep at least `0.25 × symbol height` of uncluttered space around the symbol or full lockup on all sides.
- **Minimum digital size**:
  - Symbol (standard): `24 px` height; below `24 px` (e.g., `16 px` favicon), use `peer-bot-symbol-small.svg` (widened 22u sandbox gap and bolder 34u ring wall).
  - Horizontal lockup: `110 px` width (`~29 px` height).
- **Do not**:
  - Close or shrink the negative-space arc gap between the two bubbles.
  - Stretch, skew, rotate, outline-stroke, or add drop shadows/glows to the mark.
  - Place the light-mode mark (`#0D6E6E` + `#10343B`) on dark backgrounds; switch to the `*-dark.svg` or `*-white.svg` assets instead.

---

## Asset Inventory (`assets/logo/`)

### Master SVGs (zero `<text>`, pure geometric paths)
- `peer-bot-logo-horizontal.svg` / `peer-bot-logo-horizontal-dark.svg` — Primary horizontal lockups (light & dark UI / GitHub `<picture>`).
- `peer-bot-logo-stacked.svg` / `peer-bot-logo-stacked-dark.svg` — Vertical stacked lockups for cards, slides, and social previews.
- `peer-bot-symbol.svg` / `peer-bot-symbol-dark.svg` — Standalone colour symbol (256×256).
- `peer-bot-symbol-small.svg` — Small-size cut tuned for 16–32 px favicons and tabs.
- `peer-bot-wordmark.svg` / `peer-bot-wordmark-dark.svg` — Standalone custom geometric `peer-bot` wordmark.
- `peer-bot-avatar.svg` — Full-bleed square tile (`#F2F7F7`) for circular avatar masks (Feishu / GitHub / Slack).
- `peer-bot-app-icon.svg` / `peer-bot-app-icon-dark.svg` — Rounded-square app icon tiles (512×512).

### Ready-to-Use PNGs
- `peer-bot-avatar.png` (`1024×1024`) — Upload directly as your Feishu bot avatar.
- `peer-bot-app-icon.png` / `peer-bot-app-icon-dark.png` (`1024×1024`) — Light and dark app icons.
- `peer-bot-logo-horizontal.png` (`1200×315`) & `peer-bot-logo-stacked.png` (`960×720`) — High-res transparent PNGs for docs and slides.

### Monochrome & Web Icon Set (`assets/logo/variants/`)
- `peer-bot-symbol-white.svg`, `peer-bot-symbol-mono-0d6e6e.svg`
- `peer-bot-logo-horizontal-white.svg`, `peer-bot-logo-horizontal-mono-0d6e6e.svg`
- `favicon.ico` (16/32/48), `favicon.svg`, `favicon-16.png`, `favicon-32.png`, `favicon-48.png`, `apple-touch-icon.png` (180), `icon-192.png`, `icon-512.png`, `maskable-512.png`, `site.webmanifest`, `head-snippet.html`.
