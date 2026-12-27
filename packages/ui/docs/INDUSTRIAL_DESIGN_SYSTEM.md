# Bungee Industrial Design System

> **Status:** authoritative · **Audience:** anyone (human or AI) touching
> `packages/ui/`, plugin native widgets, or any HTML that ships under
> the management UI.
> **Mantra:** dark carbon surfaces · single orange accent · hard edges ·
> monospaced numerics · zero gloss.

This document is the **single source of truth** for the Bungee UI visual
language. When a design or implementation question arises and this file
contradicts a design tool or an old screenshot — this file wins. Update
this file *first*, then update code.

---

## 1. Why this exists

The Bungee dashboard is operational software. Operators stare at it
during incidents. The visual language should feel like **a piece of
industrial control equipment**: durable, legible, deliberate, with
information density traded only against scannability — never against
ornament.

Three properties we optimise for:

1. **Confidence.** Status colours map to a single canonical meaning
   (orange = primary action / focus; emerald = healthy; amber = warning;
   red = fault). Operators learn the mapping once.
2. **Legibility under load.** Numerics are mono-spaced and bold display
   type. Labels are uppercase with letterspacing. Type contrast against
   the dark carbon background is high.
3. **Hardware feel.** Hard edges, 2px borders, L-shaped corner
   brackets, hairline dividers, no rounded "card" shadow gloss, no
   glassmorphism.

If a design choice violates *any* of these three, it's wrong.

---

## 2. Tokens

All tokens are defined in
`packages/ui/tailwind.theme.js` and exposed through Tailwind utility classes. The runtime still marks the
root with `<html data-theme="industrial">` for app-level theme identity.
Always use the named token, never a hex literal.

### 2.1 Colour palette

| Group       | Token            | Hex       | Role                                    |
|-------------|------------------|-----------|-----------------------------------------|
| **Carbon**  | `carbon-950`     | `#0a0b0e` | Page background (deepest)               |
|             | `carbon-900`     | `#15171c` | Primary panel surface                   |
|             | `carbon-800`     | `#1a1d24` | Raised panel surface                    |
|             | `carbon-700`     | `#21252e` | Hover surface                           |
|             | `carbon-600`     | `#2a2f3a` | Edge / divider (default)                |
|             | `carbon-500`     | `#373d4a` | Edge strong / input border              |
| **Nexus**   | `nexus-500`      | `#f97316` | **Primary accent (orange)**             |
|             | `nexus-400`      | `#fb923c` | Hover state                             |
|             | `nexus-300`      | `#fdba74` | Subtle accent                           |
| **Hazard**  | `emerald-400/500`| `#10b981` | Healthy / OK                            |
|             | `amber-400/500`  | `#f59e0b` | Caution / standby                       |
|             | `red-400/500`    | `#ef4444` | Fault / alarm                           |
|             | `sky-400/500`    | `#38bdf8` | Info / secondary signal                 |
| **Text**    | `zinc-50/100`    | `#f4f4f5` | Primary text / display                  |
|             | `zinc-200`       | `#e4e4e7` | Normal field value                       |
|             | `zinc-300`       | `#d4d4d8` | Body text                               |
|             | `zinc-400`       | `#a1a1aa` | Field labels, placeholders, necessary help |
|             | `zinc-500`       | `#71717a` | Secondary metadata / decorative captions |
|             | `zinc-600`       | `#52525b` | Nonessential decorative marks only       |

**Rules:**
- The **primary accent is orange**, full stop. Don't introduce cyan,
  blue, purple, etc. as a second "brand colour".
- Status colours are *only* for status. Don't paint a button red because
  it looks cool; red means failure.
- Categorical bar chart series use a fixed, data-only palette based on the
  design-page signals and existing chart families, in dataset order:
  `#f97316 → #38bdf8 → #8b5cf6 → #f472b6 → #34d399 → #f6c445 → #2563eb →
  #a3e635 → #ff8f7a`, cycling after the ninth series. Remove the near
  sky/cyan and emerald/teal duplicates, and separate violet/rose and
  sky/deep-blue by lightness, so nine series stay distinct.
  Keep them bright on carbon; these are data channels, not UI accents, and
  categorical charts are the exception that may reuse a status hue. Do not
  use alarm reds such as `#ef4444` / `#ff0000` for ordinary categories.
  Unknown/other series stay neutral (`#71717a` / `#373d4a`). The design
  page's COLOR SYSTEM exposes this shared `BarChart` palette.

### 2.2 Typography

Three families, all loaded via Google Fonts in `index.html`:

| Family        | Use case                                                | Examples                              |
|---------------|---------------------------------------------------------|---------------------------------------|
| **Inter**     | Body text, paragraphs, descriptions                     | "Bungee 是一个反向代理…"                |
| **DM Mono**   | Labels, IDs, status badges, captions, time codes        | `REQ-7F2A`, `// LABEL`, `12:34:56`    |
| **Orbitron**  | Display numerics, headlines, HUD clock                  | `99.9`, `4.2`, `BUNGEE`               |

Apply via Tailwind utilities or convenience classes:

```html
<p class="font-sans text-sm text-zinc-300">Body copy uses Inter.</p>
<p class="font-mono text-label uppercase tracking-command">LABEL TEXT</p>
<p class="nx-display text-3xl text-zinc-50">99.9</p>
<p class="nx-metric">128</p>           <!-- shorthand: Orbitron 3xl -->
<p class="nx-label">// SECTION</p>     <!-- shorthand: DM Mono 10px, uppercase, chiseled tracking, zinc-500 -->
```

**Letterspacing scale** (in `tailwind.theme.js`):

| Class                  | Value     | Use for                       |
|------------------------|-----------|-------------------------------|
| `tracking-industrial`  | `0.08em`  | Headlines                     |
| `tracking-command`     | `0.12em`  | Most labels / nav / buttons   |
| `tracking-chiseled`    | `0.16em`  | Small captions / sub-labels   |
| `tracking-signage`     | `0.24em`  | Banner / hero text            |

### 2.3 Form text roles

Field labels identify an action or input; they are not decorative captions.
Use the existing `ui/label` primitive, or `nx-field-label` on a native label
or its title span. Both share one CSS definition in `app.css`.

| Role | Colour and typography | Contract |
|------|-----------------------|----------|
| Field label | `zinc-400`, `text-sm`, `font-semibold`, DM Mono, `tracking-command` | `nx-field-label`; do not use `nx-label` / `nx-label-sm` |
| Normal value | `zinc-200`, normal weight | Includes valid “All / 全部” filter states; never style a valid value as a placeholder |
| True placeholder | `zinc-400`, normal weight | Empty input hint only; never replaces an accessible field label |
| Necessary help | `zinc-400`, `text-sm`, normal weight | Instructions needed to understand or complete the field must stay readable |
| Metadata / decorative caption | Existing `nx-label` / `nx-label-sm`, `zinc-500` | Section overlines, IDs and supplementary telemetry; not input titles |
| Disabled | Explicit disabled state, existing cursor and opacity treatment | Independent of empty, readonly and unfiltered states; avoid stacking dimming |

The root is **14px**, set once in `app.css` as `html { font-size: 14px }`
(**1rem = 14px**). `text-sm` is **12.25px**, `text-xs` is **10.5px**,
`text-label` is 11px, `text-2xs` is 10px and `text-3xs` is 9px (12px
line-height). `text-3xs` is reserved for compact bordered tags on topology
node cards (12px line-height + 1px borders = 14px tag height); it does not
replace `text-2xs` secondary rows or any form text role. Check Chinese
glyphs as well as English; an AA contrast ratio alone does not establish
comfortable reading at small sizes. Preserve input sizes, panel geometry and
the orange accent when migrating text.

**BSelect single-value reset:** `value=""` selects the explicitly declared
empty-string option when one exists (for example “全部类型 / All types”).
Without such an option it displays the placeholder. Clear always resets to
`""`; at that reset target the clear button is hidden. This API does **not**
represent two different states with the same empty string. Nonempty values
remain visible even before dynamic options load, using the option label or
the existing value fallback. Multiple/tags values and callbacks are unchanged.
The interactive “选择与重置 / Select reset” reference demonstrates both cases.

### 2.4 Geometry

| Property              | Value           | Notes                                |
|-----------------------|-----------------|--------------------------------------|
| Base font-size        | `14px` (`html { font-size: 14px }` in `app.css`, `1rem = 14px`) | Declared once in `app.css`; never set `font-size` on `html` anywhere else — `check:architecture` rejects it |
| Control size ladder   | `control-sm` 1.8571rem (26px) · `control-md` 2.25rem (31.5px) · `control-lg` 2.8571rem (40px) · `control-touch` 3.1429rem (44px) | `h-*`, `min-h-*`, `w-*`, `min-w-*` tokens in `tailwind.theme.js` |
| Border radius default | `2px`           | Hard edges; never `rounded-lg+`      |
| Panel border          | `1px carbon-600`| Default; orange on hover when `nx-bracketed` |
| Button border         | `2px`           | Hardware-key feel; borders, radii and shadows stay px |

**Units rule:** sizes that follow the text scale (font sizes, control heights,
spacing) are rem — Tailwind's scale or the `control-*` tokens; absolute
decoration (borders, radii, shadows) stays px. Never mix `rem`-scaled
controls with `px` heights: a control sized `h-[34px]` next to an `h-9`
control misaligns as soon as the root font size changes.
| Spacing scale         | `6 / 12 / 18 / 24 px` (i.e. `gap-1.5/3/4.5/6`) |  |
| Grid gap              | `12 / 20 / 24 px` typical             |  |
| Animation             | `120–200ms ease-out`                  | Never bouncy / spring |

**Hard rule:** no `rounded-lg`, no `rounded-xl`, no `rounded-full`
(except `nx-dot` which is `rounded-full` for the indicator dot itself).

---

## 3. Component Library

All reusable industrial UI components live in
**`packages/ui/src/components/industrial/`** and are re-exported
from `industrial/index.ts`. Import via the barrel:

```ts
import {
  PanelCard, KpiCard, CornerBrackets,
  StatusDot, StatusBadge,
  SectionDivider, MetricBar,
  SegmentedControl, HudClock,
  SystemAlertBar, IconButton,
  IndustrialToggle,
} from '$components/industrial';

// Shell and domain support components have their own entry points:
import PluginIcon from '$components/shell/PluginIcon.svelte';
import ConfirmDialog from '$components/shell/ConfirmDialog.svelte';
import FeatureBadge from '$components/domain/route/FeatureBadge.svelte';
import HealthSummary from '$components/domain/service/HealthSummary.svelte';
import RelationshipLink from '$components/domain/service/RelationshipLink.svelte';
```

For every component the **prop signature, default behaviour, and
required parent context** are documented inline in the `.svelte` file's
top-of-file comment. Read the source — it's the spec.

### 3.1 Quick reference

| Component        | Purpose                                                   | Where you'd use it                                  |
|------------------|-----------------------------------------------------------|-----------------------------------------------------|
| `PanelCard`      | Generic panel: orange stripe + title + right-side tag     | Wraps every chart, list, form group, or section    |
| `IndustrialDialog` | Shared complex modal: industrial chassis, stationary header/footer, body snippets | Multi-step flows and forms; no domain logic |
| `KpiCard`        | Single headline metric (label + display number + unit)    | Dashboard KPI strip, summary cards                  |
| `BKpiMetric`     | Shared KPI number, unit and optional right-side graphic  | KpiCard body and plugin KPI widgets                 |
| `CornerBrackets` | The 4 L-shaped chassis indicators                         | Internal; PanelCard/KpiCard render it by default    |
| `StatusDot`      | Tiny luminous indicator (ok/warn/danger/idle/accent)      | Anywhere status needs a glance                      |
| `StatusBadge`    | Outlined pill (active/standby/online/fault/muted/info)    | Top-right of panel headers, list rows, KPI footers  |
| `SectionDivider` | Two thin rules + `// LABEL` between them                  | Logical region break inside a long page             |
| `MetricBar`      | Horizontal progress bar with recessed diagonal track, auto-tone &amp; segmented mode | Load / utilisation / capacity / breakdown rows      |
| `SegmentedControl` | Radio group with a recessed carbon track, 2px inset, neutral raised keycaps and a 4px orange indicator; optional `count` and `leading` snippet (replaces the indicator) | `md` (default) for toolbars and ranges; `sm` for dense forms and sidebar filters |
| `HudClock`       | Display-style clock for the top bar                       | Top bar only (don't duplicate elsewhere)            |
| `SystemAlertBar` | Full-width attention strip with action                    | Bottom of a page; maintenance notices               |
| `IconButton`     | Square hardware-key button for icon-only actions          | Toolbars; header controls                           |
| `IndustrialToggle` | Hard-edged switch with explicit OFF/ON text | Settings that need a visible state label inside the track (see §4.6) |
| `LoadingIndicator` | Loading status with a size-scaled motif | Inline, button, panel, or page loading states |
| `BEmptyState` | Domain-agnostic empty content with an optional icon and actions | Empty lists and panels; use a dashed recessed slot and concise next step |
| `BSegmentedControl` | Bindable single selection using `SegmentedControl` | Toolbars, range pickers, and compact filters |
| `BDropdownAction` | Shared trigger and dropdown action menu | Compact menus for row or toolbar actions |
| `BCheckbox` | Labeled checkbox with optional description and indeterminate state | Independent options or partial selection |
| `BRadioGroup` | Labeled single-choice group with optional descriptions | Mutually exclusive choices in forms |
| `BSwitch` | Switch with optional label and description | Binary settings in forms |
| `BCarouselList` | Measured rows grouped into horizontal carousel pages | Dashboard overview and quota lists that must fit a fixed card height |
| `BCarousel` | Content-first rotation with subtle indicators and contextual navigation | Notices, feature tours, or grouped summaries inside a PanelCard |
| `BSelect` searchable single mode | Field-integrated local filtering or remote incremental loading | Model catalogs, recorded client models and editable aliases |

**BEmptyState contract:** use for a genuinely empty collection or panel,
not for loading or error states. `title` is required; `description` is optional
and explains why the area is empty or what to do next. The `md` size is the
standard panel treatment; use `size="sm"` for a compact slot. `framed` defaults
to `true`, which renders a recessed carbon surface with a dashed border. Set
it to `false` when an existing frame already defines the content boundary.

`icon` is an optional decorative snippet placed inside a hard-edged square;
never put essential information or controls in this slot. `actions` is an
optional snippet for a clear, contextual next step. Use one prominent action
and at most one secondary alternative; omit actions when none are relevant.
The caller supplies labels and behavior. `class` adds wrapper utilities, and
`dataTestId` sets the wrapper's `data-testid`.

**MetricBar contract:** use `size="sm"` (default) for dense rows and `size="md"` when the track needs more visual weight. `headless` hides the visible label and value, not the accessible meter; supply a meaningful `label` in either mode. Set `value` and `max` to the measured quantity and capacity. In single-fill mode, `tone="auto"` switches to warning at 70% and danger at 90% by default; override the thresholds or provide a semantic tone when the status is known.

Use `segments` to show how the filled portion breaks down. Provide each segment's value, label and tone. Positive finite segments share the fill in proportion to their values, and their sum fills only its share of `max`; the recessed track shows the remainder. Keep the meter's `value` and visible labels consistent with the represented total; the component does not derive the accessible value from the segments. Do not render unknown usage as zero.

**Searchable BSelect contract:** use `searchable` for local single-select
filtering or `remoteSearch` for server-backed results. `creatable` shares the
same single-select renderer. Multiple/tags and ordinary local single-select
behavior remain unchanged. Table/list pagination remains explicit.

- Search is typed in the field itself. The popup contains candidates and a
  subtle loading/count/retry footer, never a second search input or page buttons.
  An optional `searchHeader` snippet can supply domain filters above the candidates;
  the shared renderer owns its boundary and padding and does not interpret the filter.
  Opening clears the search and starts page 1, preserving the confirmed value
  as the placeholder; closing restores the confirmed value.
- Nonempty remote searches debounce by 250ms and cancel previous work
  immediately. Clearing search loads immediately. Search/provider/catalog
  changes discard accumulated results and reset scroll to the top.
- Scrolling near the bottom requests the next page once and appends results
  without moving focus, resetting scroll or removing previously loaded items.
  Deduplicate by value. Stop when the server's final page is reached.
- Arrow Up/Down navigate enabled candidates; Arrow Down at the loaded boundary
  requests the next page and moves only after it arrives. Enter confirms an
  active candidate, never an arbitrary catalog ID. Creatable values require
  explicit confirmation. IME composition and native editing keys stay native.
- Loading the next page leaves existing options usable. A failed page keeps
  earlier results and exposes retry for that page. A short footer reports
  loaded/total, loading, completion or failure using translated labels; its
  boundary is low contrast, with orange focus emphasis on the field outer edge.
- Escape closes only this dropdown and restores field focus/value. Tab can
  reach retry/custom confirmation; leaving the field and popup dismisses it.
  Outside dismissal, disabling and unmounting cancel requests. Late responses
  cannot replace the current query. Values outside loaded pages remain visible.

Model routing bindings group source and destination separately. Provider fields
reuse searchable BSelect. Route/service references use two fields: target type, then a searchable target
list filtered by that type. They share the provider/model two-column grid on
desktop and stack vertically on narrow screens.
Changing the type clears the target ID. An unset target shows a translated
placeholder, never its encoded internal key. Receiving protocols belong to the
binding editor; route/service editors contain transport settings. The binding
editor uses IndustrialDialog with a scrolling body and stationary actions. Its
searchable BSelect popups use fixed positioning outside the body clipping
container; ordinary inline Bits UI selects keep scrollBody=false. Plugin
summaries use translated labels and readable model pairs, not object coercion.

Model bindings and collaboration relay use flat PanelCard containers without
corner brackets, with the same field labels, padding and spacing. The relay
enable switch belongs in the panel header; disabled relay shows only the header.
Relay models reuse the catalog selector filtered to OpenAI; arbitrary typed
names cannot be confirmed. Its Responses protocol is fixed internally and has
no form field.

Model mapping rules use flat, headless PanelCard containers with a compact rule
toolbar. Request and upstream names align on one row with a directional arrow;
source provider filtering belongs inside the source search popup. An optional
capability catalog association appears below as a readable provider/model summary,
with associate/change and clear actions. Its provider/model picker opens only on
request; confirmation closes it, cancellation preserves the declaration, and neither
action changes the upstream name. Narrow layouts stack the names and turn the arrow
downward. Field labels and required help retain the standard readable text roles.

The shared renderer knows no provider or API. Domain adapters supply options,
page status, translated labels and search/cancel callbacks, reusing the existing
abort/generation search service. No global styles or alternate data protocol
are added. The interactive reference is at `/#/design`. Keyboard/combobox
semantics follow the [WAI-ARIA combobox pattern](https://www.w3.org/WAI/ARIA/apg/patterns/combobox/).

**BCarousel contract:** import from the industrial barrel. Pass `items` and a
`children(item, index)` snippet; no parent context is required. `index` is
zero-based and bindable. `autoplay` and `loop` default to true, `interval` to
5000ms (minimum 1000ms; invalid values fall back to 5000ms). `onchange(index)`
reports manual/timed navigation. `ariaLabel`, `labels`, `class` and an optional
`empty` snippet customize presentation and accessible copy.

Previous/next arrows, small indicator targets, touch swipes, and
Left/Right/Home/End on the focusable viewport provide manual navigation.
Nested controls retain their own keys and touch interactions.
Autoplay pauses while hovered, focused, or the document is hidden; each
resumption/navigation starts a full interval. A separate pause/play key keeps
the user's pause choice. Reduced-motion preference disables autoplay and
transitions. Non-looping playback stops at the last item; empty/single-item
lists do not start timers or expose navigation. Dynamic lists clamp the index.
Inactive slides are inert and hidden from assistive technology; manual changes
are announced without reading automatic updates. Content remains mounted.

Use a PanelCard for the surrounding chassis. Content is the primary visual;
do not add a second bordered panel, a control toolbar, numbered keys, or a
display counter. Indicators are 3px straight marks in zinc, with a wider active
mark, inside 24px button targets. Show at most five nearby indicators to keep
large collections usable on narrow cards. Arrows and playback use borderless
icon targets and appear on hover or keyboard focus; a deliberately paused
playback control stays visible. Touch users can swipe or tap indicators, and
have a visible small playback control. Focus rings retain the orange token.
These contextual carousel controls are not toolbar hardware keys.
Visual references: [Ant Design carousel tokens](https://ant.design/components/carousel/)
and [Element Plus contextual arrows](https://element-plus.org/en-US/component/carousel.html).
Slides share a grid cell to preserve the tallest item's height; their
opacity transition is 180ms ease-out.
The live `BCarouselExample` demonstrates automatic and non-looping manual use.

**BCarouselList contract:** the industrial barrel also exports a measured list
wrapper that reuses `BCarousel`. Pass `items`, a stable unique `itemKey(item)`,
`children(item, measuring)`, and `ariaLabel`; `labels` customizes accessible
page copy. The parent must allocate a fixed height. `gap` defaults to 12px;
`separated` adds a divider and matching padding between rows. The inert,
aria-hidden measurement layer shares the visible width and row snippet, so
children must be presentational; omit test IDs or other unique IDs when
`measuring` is true. ResizeObserver recalculates complete pages when card size,
text wrapping or row heights change. The active page retains its first row's
stable key on regrouping or reorder, and clamps when that row is removed.

All-fit and single-row lists hide navigation; multiple pages inherit the
5000ms default interval. An oversized individual row keeps native vertical
scrolling. Apply `pan-y pinch-zoom` to both viewport and scrollable slides:
browser gesture arbitration stops at the nearest scroll container, so setting
it only on an outer viewport can cancel a horizontal touch gesture. Vertical
scrolling, pinch zoom and nested input/link activation remain native.
Keep native vertical scroll chaining: wheel/touch scrolling over a slide with
no overflow, or past an overflowing slide's top/bottom, must reach the outer
page. Do not apply `overscroll-contain` to carousel slides; it traps wheel
scrolling even when all content fits. Touch swipe arbitration belongs to
`touch-action`, not scroll-chain isolation.

ChatGPT quota, service overview, route overview, upstream request distribution
and upstream HTTP status distribution use this shared list wrapper. Summary
counts remain outside the rotating rows; rotation itself does not fetch data.


`effect="slide"` opts into horizontal translation (180ms ease-out); the default
remains `"fade"`. `compact` fills a height-constrained parent, inherits its
surface without an inset border or padding, and scrolls long slide content
inside the viewport. Its transparent 24px indicator row keeps contextual
controls clear of account information. The ChatGPT quota widget uses `compact`
and `effect="slide"`, inheriting the default 5000ms interval to rotate pages of
accounts. Accounts are stacked vertically;
the widget measures their natural heights at the current width and packs each
page into the available card body, allowing for dividers and the indicator row.
If all accounts fit, there is one page and no carousel controls. Resizing,
font/language changes and usage updates recalculate the grouping while keeping
the first visible account on screen where possible. A single oversized account
remains scrollable; information is never compressed or clipped to fit more rows.
Its existing host header and
60-second quota-data refresh remain unchanged. Reduced motion disables sliding.

**Shell and domain support components:**

| Component             | Location                              | Purpose                                                       |
|-----------------------|---------------------------------------|---------------------------------------------------------------|
| `FeatureBadge`        | `src/components/domain/route/FeatureBadge.svelte`  | Capability chip for routes (auth/cors/etc.); zinc → orange on hover |
| `HealthSummary`       | `src/components/domain/service/HealthSummary.svelte` | Status dot + uppercase label (HEALTHY/DEGRADED/FAULT/N/A/EMPTY) |
| `RelationshipLink`    | `src/components/domain/service/RelationshipLink.svelte` | Mono link to a related route/service editor; red if broken |
| `ConfirmDialog`       | `src/components/shell/ConfirmDialog.svelte` | Modal for destructive actions; auto-maps `confirmClass` to industrial buttons |
| `Toast`/`ToastContainer` | `src/components/shell/Toast.svelte` etc. | Floating top-right notifications with 4 canonical tones      |
| `EndpointQuickPreview`| `src/components/domain/service/EndpointQuickPreview.svelte` | Compact preview of a service's first N endpoints       |
| `PluginIcon`          | `src/components/shell/PluginIcon.svelte`    | Renders a plugin's `metadata.icon` ligature (transform/shield/wrench/...) as an inline Lucide-style SVG. Falls back to first-letter glyph for unknown ligatures. **No external icon font required.** |

**Utility classes (in `app.css`) backing the above:**

- `.nx-feature-tag` / `.nx-feature-tag-interactive` — the FeatureBadge chip
- `.nx-stripe` / `.nx-stripe-amber|red|emerald|zinc` — panel-head accent bar
- `.nx-corner` + `.nx-corner-tl/tr/bl/br` — corner brackets
- `.nx-bracketed` — opt-in hover/focus contract for bracketed panels
- `.nx-pager-btn` — segmented pagination buttons (see §4.4)

### 3.2 The `nx-bracketed` contract

`PanelCard` and `KpiCard` carry `.nx-bracketed` by default. This class
binds the parent's hover/focus state to its 4 corner brackets so they
brighten + grow, and the panel border shifts to orange. **Don't
re-implement this in ad-hoc panels**; reach for `PanelCard` instead.

Visual contract (set in `app.css`):

| State           | Bracket size | Bracket opacity | Panel border           |
|-----------------|--------------|-----------------|------------------------|
| Default         | 10×10 px     | 0.6             | `carbon-600` (grey)    |
| Hover / focus   | 14×14 px     | 1.0             | `nexus-500` @ 55%      |

Transition: `180ms ease-out`.

#### 3.2.1 When to use corner brackets — Tiered application ⚠️

Corner brackets are a **focus / authority** signal, not decoration.
Apply them only on panels that carry **navigational weight** on the
page. If every panel has brackets, no panel has brackets.

**Decision matrix:**

| Page region                                       | `corners` | Why |
|---------------------------------------------------|-----------|-----|
| KPI strip / top-of-page headline metrics          | `true` (default) | These are the page's primary read; brackets say "look here first" |
| Section-level panels (charts, monitors, single-purpose forms) | `true` (default) | Each owns its viewport region |
| Side-bar / builder navigation                     | `true`     | Anchors the workspace |
| Modal dialogs / drawers                           | `true`     | Modal-level emphasis |
| **Repeating list / grid items** (plugin cards, route rows, log rows, service tiles) | **`false`** | These are *peers*. Bracketing all of them produces a wall of equal-emphasis noise and the page loses hierarchy. |
| Help text / hint panels nested inside another panel | `false`   | Visually subordinate |

**Rule of thumb:** if there are ≥ 4 visually identical panels next to
each other, set `corners={false}` on them. The container or section
header carries the bracketed emphasis instead.

Passing `corners={false}` to `<PanelCard>` removes both the four
`nx-corner` SVG elements *and* the `.nx-bracketed` class (so the
border-orange-on-hover effect goes away too). The orange stripe in the
header **stays** — that's structural identification, not focus.

### 3.3 The orange stripe header pattern

`IndustrialDialog` reuses shadcn Dialog Root/Content/Title/Description for
portal, focus and dismissal. Its chassis follows the shell ConfirmDialog and
log ChainDetailModal: raised carbon panel, four brackets, stripe header,
hard-edged close key and carbon footer. `open` is bindable; `title`,
`description`, `busy`, `closeLabel`, `onOpenChange`, `width` (CSS length),
`body`/`footer` snippets and `scrollBody` are its complete API. Default width
is 36rem, capped to viewport minus 2rem. Busy blocks user dismissal, not
programmatic completion. Only the header closes the view; footer actions
perform work (cancelling a remote operation is distinct from closing a view).

The chassis never clips. `scrollBody` defaults to false: inline Select content
must have overflow-visible ancestors. Long text/forms opt into body scrolling;
header/footer remain outside that scroll region. Bits UI **0.22.0**, currently
installed, has neither Select.Portal nor automatic Select.Content portal
(`bits-ui/dist/bits/select/index.js`, `components/select-content.svelte`).
Do not put inline Select inside a scrolling body. Select's own list is height
bounded and scrollable, with viewport collision avoidance; z-index is not a
clipping fix. The live IndustrialDialog example demonstrates long-body scrolling.

Every panel header carries the **signature orange short stripe** on the
left of the title. `PanelCard` emits it automatically. For ad-hoc panel
heads use the `.nx-panel-head` + `.nx-stripe` combo:

```html
<header class="nx-panel-head">
  <div class="nx-panel-head-title">
    <span class="nx-stripe"></span>
    <span>CHANNEL HEALTH</span>
  </div>
  <span class="nx-panel-head-tag">CH-01</span>
</header>
```

Stripe variants: `nx-stripe`, `nx-stripe-amber`, `nx-stripe-red`,
`nx-stripe-emerald`, `nx-stripe-zinc`. Use status colours only when the
panel itself represents that status state.

### 3.4 Component Hierarchy & Architecture

Bungee UI uses a strict multi-layer architecture for component organization. This structure ensures clean boundaries, type safety, and visual consistency.

#### 3.4.1 The Multi-Layer Architecture

1. **Primitive Layer (`components/ui/`)**: This is the industrial-styled shadcn-svelte5 primitive library. It uses the Bits UI version pinned by this package and Tailwind CSS. These components are domain-neutral. They must not contain Bungee domain terms like Route, Service, Upstream, Plugin, or ModelMapping. Every component here is customized immediately to match the carbon and nexus industrial style.
2. **Semantic & Wrapper Layer (`components/industrial/`)**: This layer contains shared semantic components such as `PanelCard`, `KpiCard` and `MetricBar`. Business data and API logic belong to domain components. All new wrapped components here use the `B*` prefix.
3. **Business Layer (`components/domain/`)**: This layer contains business-specific components organized by domain: `codex-router`, `config`, `credentials`, `log`, `menu`, `model-mapping`, `plugin`, `route`, `service`, and `system`.
4. **Shell Layer (`components/shell/`)**: This layer contains layout and shell components like the top bar, navigation, and HUD.
5. **Charts Layer (`components/charts/`)**: This layer contains `BarChart`, `LineChart`, `PieChart`, and `ChartTooltip`.
6. **Native Widgets Layer (`components/native-widgets/`)**: This layer contains plugin-contributed widgets that are auto-imported.

#### 3.4.2 Forbidden and Deprecated Layers

* **Legacy form and control wrapper layers are removed and forbidden**: The legacy controls and form wrappers are completely deleted. No new code should reference or create these directories.
* **`Nx*` and removed input compatibility wrappers are completely forbidden**: Historical compatibility is not supported. Old components must be migrated or deleted. They must not be re-exported. Developers must not use them as a migration target or an available path.

#### 3.4.3 Svelte 5 Runes & Snippets

All new and touched components must use Svelte 5 runes. Use `$props()`, `$derived`, `$effect`, and event properties like `onclick` instead of legacy Svelte 4 syntax. Snippets replace legacy slots for passing content.

#### 3.4.4 i18n Guard Rules

Locales load asynchronously. Calling `$_()` inside reactive computations before loading completes will crash the SPA. Always guard reactive blocks:

```ts
let items = $derived($isLoading ? [] : [{ label: $_('nav.dashboard') }]);
```

#### 3.4.5 No DaisyUI

DaisyUI is completely removed from the project. Do not use DaisyUI classes, configurations, or dependencies. All styling must use plain Tailwind CSS and the industrial tokens.

#### 3.4.6 Showcase Page Taxonomy (/#/design)

The design system showcase page at `/#/design` serves as the live catalog and testing ground for all UI elements. It is structured in a progressive hierarchy to guide developers from low-level tokens to high-level domain patterns:

1. **Foundation/Tokens**: Color system, typography, spacing, and geometry.
2. **Basic Components**: Canonical, domain-neutral primitives from `components/ui/` (such as buttons, inputs, and select triggers).
3. **Industrial Components**: Semantic, product-specific `B*` components from `components/industrial/` (such as PanelCard, KpiCard, and StatusBadge).
4. **Domain Patterns**: Complex, composite layouts and domain-specific widgets.

**Showcase Rules:**
* **No Legacy or Compatibility Wrappers**: The `Nx*` and removed input compatibility wrappers are completely forbidden. They must never appear in the main `/design` showcase.
* **No DaisyUI**: DaisyUI is completely forbidden. Don't suggest or use DaisyUI for any new components or showcase examples.

#### 3.4.7 Mandatory component ownership and style isolation

These rules apply to the management UI and **every plugin's UI**:

- Repeated DOM structure and behavior **must be extracted into a shared
  component**. Pages supply data, labels, callbacks and snippets. Do not copy
  markup across pages and couple those copies through shared CSS class names.
- Each component owns its styles in a normal, Svelte-scoped `<style>` block,
  or uses existing Tailwind utilities on its own elements. Its appearance must
  work on a fresh direct visit, without first loading another page.
- **Global styles are forbidden by default.** Do not introduce `:global(...)`,
  `:global { ... }`, global style attributes, standalone stylesheets, component
  CSS `@import`, runtime stylesheet injection, or global CSS imports to style
  page/component DOM. Do not move component styles into `app.css` as a shortcut.
- Style child components through their documented props, variants or snippets.
  Do not use global selectors to reach into a child's internal DOM. If the API
  is insufficient, extend the owning component's API or extract the shared
  structure before adding styles.
- A genuine exception is limited to application theme/reset rules or integration
  with third-party DOM that cannot be styled through an available API. Document
  the exact owner, reason scoped CSS is insufficient, selectors/imports and
  lifecycle in this specification **before implementation**. For third-party
  DOM, anchor selectors to the owning component's scoped root whenever possible;
  never use an unqualified element/class selector that can affect another page.
  The exception requires explicit code review and browser evidence for direct
  entry, page switching, unmounting, and an unrelated page's unchanged styling.
Global style ownership and exceptions are checked in code review and browser inspection.
Automated business tests do not freeze stylesheet contents or visual presentation.

The route and service editor rails use
`components/shell/EditorNavigation.svelte`. This component owns the navigation
rows, active marker, badges, shortcut DOM and scoped styles. Pages retain their
section definitions and keyboard/save logic; the route template action is a
`betweenPanels` snippet. The shortcut range follows the supplied item count.

Plugin settings that select a route or service use
`components/domain/plugin/PluginScopeWorkspace.svelte`. It owns the desktop
rail, grouping, adaptive search and status filters, the narrow-screen searchable
selector, and their scoped styles. Callers supply eligible items with stable
keys (use `scopeItemKey` to distinguish route and service IDs), own the selection
and draft state, and handle loading, confirmation, and persistence. The selector
reflects only the selection accepted by the caller.

---

## 4. CSS utility classes

Defined in `packages/ui/src/app.css` under `@layer components` /
`@layer utilities`. They survive Tailwind purge because the file lists
them explicitly. These are existing foundation/legacy utilities, not permission
to add component-specific global classes. Prefer owning components; apply the
mandatory isolation rules in §3.4.7 to every new or changed UI implementation.

### 4.1 Surfaces & panels

| Class              | Effect                                                    |
|--------------------|-----------------------------------------------------------|
| `nx-panel`         | `border + carbon-800 bg + carbon-600 edge`                |
| `nx-panel-raised`  | `nx-panel` + `shadow-industrial`                          |
| `nx-panel-sunken`  | Slightly darker background, for "inset" sub-panels        |
| `nx-bracketed`     | Marks parent as a "device chassis" responsive to hover    |
| `nx-panel-head`    | Standard panel header bar (border-b + flex)               |
| `nx-panel-head-title` | Title element with mono + tracking + uppercase         |
| `nx-panel-head-tag`| Small right-aligned tag (mono, zinc-500)                  |
| `nx-panel-body`    | Standard body padding                                     |
| `nx-corner`, `nx-corner-tl/tr/bl/br` | 4 L-shaped corner indicators            |

### 4.2 Typography helpers

| Class           | Effect                                                       |
|-----------------|--------------------------------------------------------------|
| `nx-field-label` | Field title · DM Mono · text-sm (12.25px) · semibold · uppercase · tracking-command · zinc-400 |
| `nx-label`      | Metadata only · DM Mono · `text-2xs` · uppercase · `tracking-chiseled` · zinc-500  |
| `nx-label-sm`   | Same, `text-2xs` and a tighter scale                            |
| `nx-display`    | Orbitron · bold · `letter-spacing: -0.01em` · `line-height: 1` |
| `nx-metric`     | `nx-display` · `text-3xl` · `text-zinc-50`                   |
| `nx-metric-lg`  | `nx-display` · `text-4xl` · `text-zinc-50`                   |
| `nx-mono`       | DM Mono · tabular-nums                                       |
| `nx-caps`       | uppercase · `tracking-command`                               |

### 4.3 Status

| Class              | Effect                                                    |
|--------------------|-----------------------------------------------------------|
| `nx-dot-ok/warn/danger/idle/accent` | 2×2 dot with optional glow            |
| `nx-badge-active/standby/online/fault/muted/info` | Outlined pill           |
| `nx-pill-active/standby/accent` | Solid pill (top bar / nav)                   |

Prefer the **`<StatusDot>`** / **`<StatusBadge>`** components over
hand-crafted classes when you're using these in Svelte — they keep
ARIA & default props consistent.

### 4.4 Buttons

Buttons are the `ui/button` component; there are no `nx-btn*` utility
classes. `<Button variant size>` owns the border, type and height:

| `variant`      | Effect                                                      |
|----------------|-------------------------------------------------------------|
| `default`      | Orange solid, hardware-key                                  |
| `warn`         | Amber-edged                                                 |
| `destructive`  | Red-edged with tinted fill                                  |
| `outline`      | Zinc-100 outline (used for the "VIEW SCHEDULE" pattern)     |
| `secondary`    | Carbon raised                                               |
| `ghost`        | Carbon-edged, becomes orange on hover                       |
| `link`         | Underlined text link                                        |

| `size`         | Height                                                      |
|----------------|-------------------------------------------------------------|
| `sm`           | `control-sm` (26px), `text-2xs`                             |
| `default`      | `control-md` (31.5px), `text-label`                         |
| `lg`           | `control-lg` (40px), `text-sm`                              |
| `icon`         | `control-md` square                                         |
| `icon-sm`      | `control-sm` square                                         |

Pass `href` for navigation. Buttons with `form="…"` or inside a `<form>`
need `type="submit"` explicitly; everything else defaults to `button`.
Primitives that render their own trigger (`Dialog.Close`, `Sheet.Close`,
`Sheet.Trigger`, `DropdownMenu.Trigger`) take `buttonVariants({ variant, size })`
so they share the same shell. Never override a control height with `h-[Npx]`,
`h-7`…`h-10`, or responsive viewport-based height overrides; keep Button height
consistent across viewport widths via the `size` prop.

Set `pending` on an action button while its own operation is in progress.
Put the normal icon in the `icon` snippet and the normal label in the default
content. The button replaces the icon with decorative three-dot motion, sets
`aria-busy` and disables activation. `pendingLabel` replaces the default label
when provided; supply translated text without trailing ellipses. The indicator
uses dark contrast on `default` and light contrast on other variants. Keep
`disabled` for unavailable actions; it does not show motion. Links (`href`)
do not enter the pending state.

### 4.5 Decorative

| Class                                 | Effect                                       |
|---------------------------------------|----------------------------------------------|
| `nx-stripes-orange/amber/red`         | Hazard-stripe background pattern             |
| `nx-grid-bg`, `nx-grid-bg-dense`      | Subtle grid backgrounds (20px / 12px)        |
| `nx-caret-left`                       | Small orange triangle (active-tab indicator) |
| `nx-row`, `nx-row-active`             | Row item with hover + active variant         |

Form inputs are components, not utility classes: `<Input size="sm|default|lg">`,
`<NumberInput size>` (bounded numbers, see §11), `<Textarea>` and
`<BSelect size="small|middle|large">` for selects. All of them map to the
`control-*` ladder, so a `size="sm"` input lines up with a `size="sm"` button.

### 4.6 Toggle switch

Use **`<IndustrialToggle>`** for a hard-edged switch with explicit `OFF` /
`ON` labels inside the track. Its API is `checked` (bindable),
`onchange(checked)`, `disabled`, `id`, and a required accessible `label`.
The track sits inside a 44px touch target (40px on desktop); its
`role="switch"` button supports Space and Enter.

### 4.7 Plugin icons (special case)

Plugin manifests declare icons by Material-Icons ligature name
(`transform`, `shield`, `swap_horiz`, …). The project ships **no**
external icon font; render them through **`<PluginIcon>`** which maps
the canonical ligature set to Lucide-style stroke SVGs that match the
industrial palette. Unknown ligatures degrade to a first-letter glyph,
so the slot never goes empty.

```svelte
<PluginIcon icon={plugin.metadata?.icon} fallback={plugin.name} sizeClass="h-5 w-5" />
```

**Don't** load `material-icons` CSS from Google fonts — it conflicts
with the design system's single-orange-accent rule and silently breaks
when offline. Add new icon mappings inside `PluginIcon.svelte`'s
`PLUGIN_ICON_PATHS` table instead.

### 4.8 Page width

Page width uses a single semantic standard. The root font size is `14px` (`1rem = 14px`).
Tailwind `max-w-screen-xl` is a fixed `1280px`.

| Utility | Contract | Use |
|---------|----------|-----|
| `.nx-page` | Standard `1280px` centered container, full width below the cap, with `px-4 sm:px-6` | Standard pages (see §5.1) |

The utility keeps the title, KPI strip, controls, and body on one shared
content axis. Do not introduce other page-width tiers.

The 1280px cap does not define a layout mode. Desktop toolbars wrap according to
their available space, and card grids use minimum readable card widths rather
than `xl` viewport switches. Keep the existing mobile layouts below 768px;
response-rule lists and editors wrap when their own content area cannot fit both.

---

## 5. Page composition recipes

### 5.1 Page width

Use `.nx-page` for `Dashboard`, `ServicesIndex`, `ServiceEditor`,
`RoutesIndex`, `RouteEditor`, `Configuration`, `Plugins`, `PluginDetailLayout`,
`DesignSystem`, `Menus`, and the extension `PluginHost`.

`Login`, `Setup`, and `NotFound` use purpose-built narrow layouts rather than
`.nx-page`.

The page title, KPI strip, controls, and body must share one content axis.

### 5.2 Standard page header

```html
<div class="nx-page py-5 space-y-5">
  <div class="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
    <div class="flex items-center gap-3">
      <span class="nx-stripe" aria-hidden="true"></span>
      <div class="flex flex-col leading-tight">
        <span class="nx-label">// {$_('foo.section')}</span>
        <h1 class="nx-display text-xl text-zinc-50 tracking-[0.02em]">
          {$_('foo.title')}
        </h1>
      </div>
    </div>
    <!-- Right-side controls (SegmentedControl / buttons / search) -->
  </div>
```

### 5.3 KPI strip (5 cards, equal width)

```html
<section class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
  <KpiCard label="..." value="..." unit="..." trend={1.2} />
  <!-- ... -->
</section>
```

### 5.4 Section group (chart / list / form panels)

```html
<div class="grid grid-cols-1 lg:grid-cols-2 gap-3">
  <PanelCard title="REQUESTS TREND" tag="CH-01">
    <div class="h-52"><LineChart .../></div>
  </PanelCard>
  <PanelCard title="ERRORS" tag="CH-04" stripe="red">
    <div class="h-52"><LineChart .../></div>
  </PanelCard>
</div>
```

### 5.5 Logical separator between sections

```html
<SectionDivider label="EXTENSIONS" />
```

### 5.6 Footer attention strip

```html
<SystemAlertBar
  tone="info"
  title="..."
  subtitle="..."
>
  <Button slot="action" variant="outline" href="...">DETAILS</Button>
</SystemAlertBar>
```

### 5.7 List-row inside a panel

```html
<PanelCard title="ACTIVE ROUTES" tag="QUEUE" flush>
  <div>
    <div class="nx-row nx-row-active">
      <div class="flex items-center gap-3">
        <StatusDot status="accent" />
        <span class="font-mono text-label uppercase tracking-command text-nexus-300">/api/chat</span>
      </div>
      <StatusBadge variant="online">ROUTING</StatusBadge>
    </div>
    <div class="nx-row">…</div>
  </div>
</PanelCard>
```

### 5.8 Unified shell navigation

Built-in, plugin and administration pages share one instance-wide menu catalog
and layout. Top-level pages and one-level groups can be reordered, hidden and
assigned icons in Menu Management. The preset orders Dashboard, Gateway
(Routes, Services), Usage & Budget (Token Statistics, Token Budget, ChatGPT Accounts), Access
(Key Access, Users), the Request Logs plugin page, and System (Global Settings,
Plugins, Menu Management, Profile). Include only available pages and omit empty groups;
append other contributions after System. Default groups use translated titles
and semantic icons until overridden. Apply the preset only without a saved
layout or when resetting a draft; retain saved arrangements. All groups are editable.
Language, sign-out and the HUD clock remain separate shell utilities.

At widths of 768px and above, navigation fits whole top-level entries into the
available space in configured order. Remaining entries appear in a More dropdown;
groups retain their headings and indented pages. Recalculate on resize, font or
menu changes. Do not widen the page, wrap the header or require horizontal scrolling.
Highlight the active page, its group, or More when the current page is collected
there. Keep language and sign-out visible independently of menu size. Preserve the
48px Header height. Show the HUD clock throughout desktop navigation at 768px
and above; reserve its width before fitting navigation entries into More.

The brand uses a compact two-row nameplate lockup so navigation retains maximum
horizontal room: on `sm` and wider viewports, the build's package version sits
directly beneath BUNGEE in subdued monospace text aligned with the wordmark,
eliminating a separate third column in the header. On narrow screens below `sm`,
the compact brand hides the wordmark and retains the version beside its icon.
When a newer release is available or an update needs attention, the version
element itself becomes the single compact interactive status badge trigger
rather than pairing a separate version badge with an extra icon button (keeping
a 44px touch target on compact screens). Hide the interactive trigger when the
installed version is current and no operation or error needs attention, leaving
only subdued monospace version text. Keep it available for pending, failed or
unknown results. Mark an available release with the orange accent.
Its IndustrialDialog presents a compact version summary (current vs. latest
version, status badge, release/check timestamps, and release notes link),
paired with concise status feedback, countdown feedback when restarting, and
clear primary/secondary footer actions without verbose implementation prose.
Background status polling does not replace the dialog content with a loading indicator.
Opening or checking never downloads. Download requires confirmation; after verification,
installation and restart require a second confirmation warning about brief downtime and
loss of unsaved drafts on reload. Cancelling leaves the current service running. The
confirming page starts a fixed 10-second countdown and reloads once it expires, independently
of service readiness or operation status. Other pages retain their drafts and refresh manually.
Pending or unknown results disable another submission; refresh and reauthentication only
query status. Keep this flow in the system domain component, using existing tokens.

Desktop navigation preserves compact 11px menu labels and 16px icons. The current
entry uses orange text and icons with a short orange underline, including groups
and More when they contain the current page. Hover and open states use a neutral
background; keyboard focus keeps a visible outline. Avoid per-entry boxes;
fine rules separate the brand and utility areas. More uses a raised carbon surface
and a grid icon. Navigation dropdowns fit their content between 160px and 320px,
capped by the viewport; longer labels wrap. Separate dropdown options with a
small gap and give them a 40px minimum height. The current page has accent text
and a subtle accent background; a highlighted option uses a neutral raised
background so hover and keyboard focus remain distinct. Enabled dropdown
options use a pointer cursor. Use the shared dropdown's `p-1` content padding and
`px-2` item padding without extra panel gutters. The HUD clock retains its native
`text-xl` display size. Groups use a muted heading, a fine separator and
indented child links instead of empty panel space.

Below 768px, a left Sheet preserves the configured top-level order and groups.
Standalone pages remain direct links; only configured groups become collapsible
sections with their names and icons. Reopening expands the current page's section. Section
headings use a fine divider; child links are indented and the active page has an
orange left edge. The body scrolls on short screens. Menu Management is an ordinary
entry in the default System group; its direct route is `/#/menus`.

Use native links and the shared unsaved-changes guard; preserve keyboard
dismissal and focus restoration for group dropdowns. Navigation controls have
at least a 44px hit target, except desktop dropdown options, which use 40px.

Menu icons use 16px fixed slots and follow text colour. Preserve original stroke,
fill and proportions; icons supplement visible labels. Menu Management previews
drafts without changing the live Header until save. Support pointer reordering
and equivalent move/up/down controls. Hidden groups retain individual child
preferences; empty or unavailable groups do not render in the shell.

Menu icons are resolved by the management server from offline Iconify data.
The collection registry is extensible; the initial full sets are Lucide, Tabler
and Carbon. Users can override page and group icons or follow their defaults.
The chooser searches and pages server-side and fetches previews in batches.
Do not load the complete icon library in the browser or contact public icon APIs.
Fixed shell controls keep their owned icons. Verify representative icons and
existing default menu mappings; do not exhaustively render entire collections.

### 5.9 Menu Management editor

Use a full-width menu tree with compact rows, targeting 48–56px for ordinary
desktop entries. Long names and validation messages may increase row height.
Keep the drag handle, clickable current icon, name, visibility switch and action
menu on the same row. Show the drag handle focus outline for keyboard Tab
navigation; pointer presses, dragging and pointer focus restoration have no
outline. Preserve focus itself when moving or cancelling a row.
Touch targets remain at least 44px; desktop icon controls
may use 40px targets. Show plugin provenance quietly and reserve status text for
unavailable entries; do not repeat normal availability and visibility labels.

Dragging previews insertion immediately by reordering the existing rows, without
adding spacers or expanding gaps. Keep a floating row preview and a dimmed source.
Row edges select before/after positions; the middle of a group accepts pages.
Support moving pages between groups and the root, and reject nested groups.
Commit the preview to the draft on release inside the list. Escape, pointer
cancellation, window blur or release outside the list restores the original
arrangement. Dragging never writes to the server or enables concurrent saving.
The icon collection field uses the shared BSelect component, including its
keyboard navigation, dismissal and project styling.

Only currently available pages appear in the editor and page catalog. Disabled
plugin pages are excluded from defaults. Retain their existing saved preferences
without rendering inactive rows, so enabling the plugin restores its arrangement.

Groups collapse through their name/disclosure control and show their child
count. Rename groups inline only while editing, with Enter/blur to finish,
Escape to cancel and validation next to the name. The row action menu owns
move/up/down, icon reset, rename and dissolve actions. Reparenting and
removal restore focus to an attached control. Dissolving preserves children.

Keep Save primary, expose Discard only for a changed draft, and place Reload
and Reset in page actions. Preview and the page catalog open read-only dialogs;
do not repeat the full tree and top-level order in permanent side panels.
These controls preserve draft-only editing, conflict handling and the shared
unsaved-changes guard. Keep all styles component-owned or existing utilities.

### 5.10 Route and service plugin bindings

Use the shared plugin panel for routes and services. Keep the binding count and
Add Plugin action together in the header. The add dialog is a searchable card
picker with multiple selection, two columns when space allows, and one column
on narrow screens. Offer only enabled plugins that support the current binding
scope and are not already bound. Do not configure a plugin or navigate out of
this dialog.

Edit inline options in a separate dialog from the binding row. For plugins
with dedicated binding settings, show Open settings only for the declared
entry. While the resource has no persisted ID, contains unsaved changes, or
has a blocked or ongoing write, disable the action and explain why. After a
successful save, enable the action without navigating automatically. Keep a
pending dedicated binding inactive until valid settings are saved.

Every direct route or service binding can be removed in the resource panel;
apply that removal only when the resource draft is saved. Dedicated binding
settings also offer confirmed removal of the same binding and a return link to
the resource's plugin section. Neither action uninstalls the plugin.

---

## 6. Hard rules — do this, not that

### 6.1 ✅ DO

- **Use `<PanelCard>` / `<KpiCard>` for every panel.** They give you the
  orange stripe header, corner brackets, hover state, and consistent
  spacing in one go.
- **Use the tokens (`nexus-500`, `carbon-900`, …) not hex literals.**
- **Numerics are Orbitron + zinc-50.** Use `nx-metric` or `nx-display`.
- **Field labels use `ui/label` or `nx-field-label`.** Reserve `nx-label`
  and `nx-label-sm` for metadata, not form titles. See the form text roles in §2.3.
- **Match status colour to canonical meaning:** orange = primary /
  focus, emerald = ok, amber = caution, red = fault, sky = info.
- **Deliver action feedback via the triggering control or top-right toast.**
  Use dynamic control feedback (e.g. button icon or pending state) or
  `toast.show(...)` (`$stores/toast` / `ToastContainer`) for save, delete,
  copy, and toggle outcomes.
- **Review affected pages in a real browser.**
  See §8.
- **Guard every `$_()` call with `$isLoading`.** See §7.
- **For new pages: open `/#/design` first** to see what's available.

### 6.2 ❌ DON'T

- **Don't render in-page feedback elements for action outcomes unless
  explicitly authorized.** Never insert page-level banners, status strips,
  or placeholder blocks into the layout to announce action results.
- **Don't reintroduce cyan / blue / purple as a "second brand colour".**
  The single accent is orange.
- **Don't use rounded corners.** Default radius is 2px and stays 2px.
  No `rounded-lg`, no `rounded-xl`, no pill cards (`rounded-full` is
  reserved for `StatusDot`).
- **Don't use soft / floating shadows or glassmorphism.** Industrial
  panels are bolted down; the only shadow is `shadow-industrial`
  (tight, low, dark).
- **Don't use status colours for decoration.** Red is "this is broken",
  not "I want a red border because it looks nice".
- **Don't re-implement panel headers inline.** Use `<PanelCard>` or, if
  you absolutely must, `.nx-panel-head + .nx-stripe`.
- **Don't use unconstrained top-level full-width wrappers.** Use `.nx-page`,
  not raw `max-w-*` classes.
- **Don't paint over the dark base with a light card.** No
  `bg-white` or light-mode panel fills. The theme is dark-only.
- **Don't add bouncy / spring animations.** `120–200ms ease-out` only.
- **Don't set `font-size` on `html` outside `app.css`, write `text-[Npx]`,
  or override a control's height with `h-[Npx]` / `h-7…h-10`.** Use the font
  scale (`text-2xs`, `text-label`, `text-xs` …), the `control-*` tokens and
  the component `size` prop. `bun run check:architecture` rejects all three.
- **Don't change `index.html`'s `data-theme="industrial"`.** There is
  no light theme.
- **Don't hand-edit `packages/core/src/ui/assets.ts`** — it's
  regenerated by `bun run bundle:ui`.
- **Don't use the legacy round switch or recreate the ON/OFF switch with
  utility classes.** Use `<IndustrialToggle>` when the track needs explicit
  OFF/ON text.
- **Don't load the `material-icons` font** (or any external icon font)
  to render plugin icons. Use `<PluginIcon>` with the built-in ligature
  → SVG mapping. External fonts conflict with the orange-only palette
  and break offline.
- **Don't apply corner brackets to every card in a list / grid.** Pass
  `corners={false}` to `<PanelCard>` for repeating peer items (plugin
  cards, log rows, service tiles, etc.). Brackets are a focus signal;
  if everything is bracketed the page loses hierarchy. See §3.2.1.

### 6.3 ⚠️ Plugin native widgets

Plugins contributing dashboard widgets via `nativeWidgets` **must
follow this system**. The widget renders inside a `<PanelCard flush>`
the host provides, so:

- Don't render your own card chrome.
- Don't import a third-party UI kit that conflicts visually.
- Use the `industrial/*` barrel for any sub-components you need.

Use `BKpiMetric` for a plugin KPI's number, unit and optional `icon` snippet.
It owns the same Orbitron sizing, baseline alignment and narrow-card wrapping
as `KpiCard`; do not override its number size. Its live reference is the KPI
strip in `/#/design`. Keep ranking rows compact and preserve native scroll
chaining at both ends of their scrollable region and when all rows fit.

---

## 7. i18n safety (mandatory)

`svelte-i18n` loads locale resources **asynchronously**. Calling
`$_('foo')` before `$isLoading === false` throws
`Cannot format a message without first setting the initial locale`,
which kills the entire SPA (blank body).

### 7.1 In templates

The root `App.svelte` waits for `$isLoading` to be false before rendering the
routed area, login, or setup templates.

### 7.2 In `<script>` reactive computations

A `$derived` computation can run before translations are ready. Check
`$isLoading` before calling `$_()`:

```ts
const navItems = $derived($isLoading ? [] : [{ label: $_('nav.dashboard') }]);
```

### 7.3 In `onMount` and event handlers

Generally safe — by the time the user clicks something or `onMount`
fires, i18n has resolved. But if you do something synchronous in
`onMount` that races, gate on `isLoading` explicitly.

---

## 8. Manual UI review

1. Build with `bun run build:ui` from the repository root and resolve build warnings.
2. Open the affected pages with an isolated local service and exercise the changed workflows.
3. Check the browser console and network panel for errors. Confirm rendered content, layout and interaction states.
4. Capture screenshots of the affected views and relevant hover or focus states. Store evidence outside the repository.
5. For theme changes, review the design system at `/#/design`.

### 8.1 Automated regression scope

CI builds the UI and runs unit and integration tests for business rules, service contracts and process behavior. Use the manual checklist for rendered pages and component interactions. See the [development testing guide](../../../docs/guides/development.md#测试策略).

---

## 9. File map

| File                                              | Purpose                                |
|---------------------------------------------------|----------------------------------------|
| `packages/ui/tailwind.theme.js`                   | Colour / font / control size / radius / shadow tokens |
| `packages/ui/tailwind.config.js`                  | Tailwind content scan and token wiring |
| `packages/ui/src/app.css`                         | `nx-*` utility classes                 |
| `packages/ui/index.html`                          | Theme attribute + font preload         |
| `packages/ui/src/components/industrial/`      | Reusable components + barrel `index.ts`|
| `packages/ui/src/routes/DesignSystem.svelte`      | Live design-system showcase (`/#/design`) |
| `packages/ui/docs/INDUSTRIAL_DESIGN_SYSTEM.md`    | **You are here.**                      |

---

## 10. When you change this system

1. Update `INDUSTRIAL_DESIGN_SYSTEM.md` **first** with the rationale and
   the new contract.
2. Update `tailwind.theme.js` / `app.css` / `industrial/*.svelte` to
   match.
3. Update `DesignSystem.svelte` to visualise the change.
4. Run the §8 testing checklist on at least three pages: `/#/`,
   `/#/design`, and one editor page (e.g. `/#/services`).
5. If you added/removed a component, update `industrial/index.ts` and
   the §3.1 reference table here.
6. If you renamed a token or class, search the whole `packages/` for
   stragglers (`rg -n 'old-name'`).

---

## 11. Reference and numeric inputs

The maintained visual reference is `/#/design`, implemented by `src/routes/DesignSystem.svelte`. Repository screenshots illustrate the product; personal inspiration files and session memory are not project dependencies.

Use `ui/number-input` for bounded numeric fields, including every numeric field in Global Settings. Its default mode accepts ASCII digits only; `step="any"` also accepts a decimal point. Both modes reject invalid paste as a whole and publish undefined when cleared. Required validation prevents empty submission. Editing may temporarily exceed min/max; blur or Enter clamps and removes leading zeros. Buttons and arrow keys step by one current unit, respect bounds/disabled/readonly, and never submit a form. Preserve text selection, external-value synchronization and spinbutton accessibility.

Pass domain or server errors through `invalid`; they combine with the component's own validation. Unit conversion remains the caller's responsibility: MiB/KiB fields may accept decimals but must resolve to whole bytes. Merely focusing or leaving a field must not write its displayed default into configuration. Inputs whose values include unit text, such as `50mb`, remain text inputs. The server still validates numeric types and ranges.

Domain ranges belong to the [models-dev contract](../../../plugins/models-dev/README.md); automated tests verify domain validation and conversion.
