# Standard Reader — App Vision

> A warm, editorial reader for **standard site publications** on the AT Protocol.
> Resembles a classic RSS reader (Goon / Reeder family) but built around _discovery_ —
> helping people find the publications they aren't following yet.

---

## 1. Concept

Standard Reader reads **standard site publications** distributed over the **AT Protocol** (the
network behind Bluesky). Instead of polling RSS/Atom feeds, a "publication" is a set of
signed records in an author-controlled repository, described by a shared lexicon. Any
reader that understands the schema can render any publication — so a **directory of all
known publications is just a query, not a walled garden.**

That property is the whole product thesis:

- **Ownership and reach stop being a tradeoff.** Authors own their repo; readers index it.
- **Discovery is a public good.** Because every publication speaks the same protocol, the
  app can show _every_ publication the network knows about and help you find new ones.

We make the "directory is just a query" idea literal: a **Jetstream v2 subscription backfills all
`standard.site` data off the network into a Neon Postgres read-model**, so the app can browse,
rank, and recommend across the _entire_ known network instantly — while the canonical records
still live in each author's (and each reader's) repo.

### Core differentiator

A first-class **Discovery** experience: a browsable directory of every known publication
with recommendations, social proof, trending, and topic browsing — not just a list of
things you already subscribe to.

---

## 2. Audience & platform

- **Audience:** readers who want a calm, text-first home for long-form writing, plus a
  way to keep discovering new voices.
- **Platform:** responsive web — desktop (persistent left sidebar) and mobile (top bar +
  bottom tab nav). The mobile top bar scrolls away with the page and slides back in on any
  scroll up, so reading gets the full screen without losing the way out. Every feed and
  directory pulls to refresh from the top of the page — the gesture readers already expect
  from a phone, refetching in place rather than reloading the document. Same codebase,
  same components. **Browser extension** (WXT, MV3) as a capture + bridge client for
  save/follow while browsing.

---

## 3. Information architecture

```
Sidebar / bottom-nav
├── Home        — your day: featured lead + latest unread from follows + rails
├── Latest      — chronological list (Unread / Subscriptions / All-network tabs)
├── Saved       — save queue (signed-in only; count badge when non-empty)
├── Discover    — the directory (THE differentiator)
├── Search      — publications, handles, topics, headlines
└── + Add publication  (modal)

Following list (sidebar) — quick links to followed publications
    └── "Subscriptions" heading links to /subscriptions (the manage view)

Detail screens
├── Article (reading view)
├── Publication profile
├── Author profile (`/u/$did` — all publications from one DID)
├── Tag directory (`/tag/$tag` — articles and publications for that tag)
├── Subscriptions (`/subscriptions` — manage everything you follow)
└── Reader profile (saved / liked articles)
```

---

## 4. Screens & behaviors

### Home (default landing)

- Masthead with date + unread count.
- **Featured lead** article (full-width), then **Latest unread** rows.
- Right rail: **Trending articles** (ranked compact list) + **You might follow** (recommended pubs).
- "View all latest" → Latest view.

### Latest

- Chronological list, newest first.
- Posts with a `publishedAt` still in the future are hidden from chronological
  feeds (Home latest rows, Latest, publication recents, trending) until that
  time passes; direct article URLs still work.
- Segmented filter with counts: **Unread** (unread docs from subscriptions),
  **Subscriptions** (all docs from subscriptions, the default), and **All**
  (the whole network — discover-eligible publications).
- Signed-out readers see the network-wide **All** list (no tabs) with a
  log-in CTA.

### Discover (the directory)

Sections, top to bottom:

1. **Trending publications** — most active this week (ranked rows).
2. **Topics** — a rail of topic areas the network clusters into, with a **See all**
   link to the full index. See [Topics](#topics) below.
3. **Recommended for you** — tuned to your follows (horizontal scroll of pub cards).
4. **Followed by people you follow** — social proof.
5. **All publications** — full directory with:
   - tag chips (All + 8 tags),
   - sort (Readers / Active / A–Z),
   - grid ⇄ list toggle.

### Topics

A **topic** is a cluster of related tags presented as one browsable area — the answer
to a granularity problem. The directory's tag chips rank a 450k-tag vocabulary by raw
frequency,
which puts the network's atproto-native topics (`atproto`, `bluesky`, `atmosphere`) on top
of a page meant to represent the whole network. Clustering rebalances it: atproto becomes
_one_ topic among ~120, next to Film and TV, Books and Reading, Mental Health and
Wellbeing, Recipes and Cooking, and Spanish Politics.

Topics are **derived, never curated** — see
[Topic derivation](#topic-derivation) for how.

- `/topics` — every published topic, with search over names, descriptions, and
  member tags (the whole set ships in one response, so filtering is instant).
- `/topics/$slug` — one topic:
  - **Masthead** with its model-written name and description, publication and writer counts.
  - **Sub-areas** — its member tags, each linking to the existing `/tag/$tag` page, so a
    topic is a way _down_ into a narrower view rather than a replacement for one.
  - **Articles** tab — everything the topic's member publications published under
    _any_ of its tags (Newest / Trending / Most liked). Every tag in the cluster
    counts, not just the central ones: capping the match at the ten highest-weight
    tags left 8 of 148 topics with an empty Articles tab and hid a TV blog from the TV
    topic because `tv` ranked 11th in a 14-tag cluster. Scoping to member publications
    is what keeps the tab honest; tag rank was never doing that job.
  - **Publications** tab — its publications (Best fit / Readers / Active / A–Z), where
    _best fit_ ranks by how much of the topic's tag vocabulary a publication covers.
- Slugs are permanent. A topic that drifts, gets renamed, or drops below the quality
  bar keeps its URL.
- **No dead links.** A topic can stop existing honestly — its tags drift apart, or its
  cluster merges into a neighbour — and its tags and memberships go with it. Rather
  than 404, the sweep records the closest surviving topic by tag overlap in
  `superseded_by` and `/topics/$slug` redirects there (301), following the pointer
  transitively since merges chain. A duplicate redirects to the topic that absorbed it;
  failing a tag match, a topic redirects to the published topic holding most of its feed.
  A pointer is never dropped just because a later sweep has no opinion on a topic it no
  longer measures, and every chain is resolved at write time to the published topic it
  reaches — so redirects are one hop, and pointer cycles (prod had 118) are broken
  rather than preserved.
  Nothing close enough redirects to the index. Only a
  slug the table has never held is a genuine 404, so a typo still errors.
- **Publication is sticky.** The quality bar is an _entry_ test; re-applying it
  unchanged every run would make a topic sitting near a threshold flap in and out,
  and a public URL that 404s on alternate days is worse than a topic that is a
  little thin. Once published, a topic stays published while it still clears 70% of
  each count threshold (and 0.6 top-author share), so only one that has genuinely
  fallen apart is unlisted.
- **Reach can stand in for vocabulary.** The quality bar's tag floor measures how
  _broad_ a cluster's vocabulary is and treats that as a proxy for substance. The proxy
  breaks for subjects the network writes about with one dominant tag: `photography` is
  used by 186 publishers, but its strongest co-occurrence partner appears alongside it on
  13 of them, so the cluster comes out at 12 tags and missed a floor of 14 — while
  carrying 65 publications and 64 authors, more reach than 116 of the 148 topics that
  _were_ published. So a short cluster still qualifies when enough separate writers stand
  behind it (currently 30, just above the median live topic), down to a hard floor of 8
  tags — below that a topic page has no sub-areas to browse however many people are in it.
  Concentration still applies, which is what stops "lots of authors" becoming a loophole
  for a publication fleet.
- **Losing your cluster is not dying.** Clustering is not stable between sweeps —
  label propagation reshuffles as the corpus moves — so a published topic can fail to
  re-derive while every tag in it is still live. That used to unlist it: a 24-tag TV
  topic with 84 publications and 81 authors went off the site because a 14-tag
  Daredevil cluster formed in its place. Now a published topic no cluster claimed is
  re-measured on **its own stored tags** (minus any that left the vocabulary) and kept
  if it still clears the retention bar. Only a topic that fails on its own terms is
  unlisted — that is what "truly dead" means. The one exception is absorption: if a
  cluster that published this sweep already contains three quarters of the topic, the
  cluster _is_ the topic re-derived, and carrying the old row forward would put two
  versions of one area on the site. A narrower cluster carved out of a broad topic is
  not absorption on _that_ test — but see the next point.
- **One area, one page.** Carry-forward has a cost: the reshuffled cluster that failed to
  match a topic publishes beside it under a new slug, and nothing reconciled the two. The
  published set ratcheted from 254 topics in August 2026 to **830** by November — 523 of
  them carried forward, 68 names used more than once (_Video Games_ twenty times), and 61
  topics about AI. So every sweep now collapses duplicates across everything that would
  publish, fresh and carried alike: a topic whose **feed** is ≥60% inside a stronger
  topic's feed, or whose tags are ≥50% inside its tags (both measured against the
  smaller topic), is unpublished and redirects to the topic that absorbed it. Feed
  overlap is the test because it is what a reader sees — two pages listing the same
  articles are one page — and it is measured off the membership scan the sweep already
  runs, so it costs no extra query. Topics already published get a 1.5× reach advantage
  when choosing the survivor, so two near-equal duplicates do not trade places (and
  URLs) whenever their author counts wobble; a clearly bigger newcomer still takes
  over. Topics that end up with the same name are merged the same way, because a reader
  cannot tell two _Video Games_ apart however different their tags are. Duplicates are
  resolved before naming, so the model is never asked to name a topic about to be merged
  away. See `src/server/ingest/topic-dedupe.ts`.
- **Membership takes a body of work.** A publication used to join a topic with a single
  document carrying a single topic tag, and the Articles tab serves members' documents —
  so one stray tag let a publication's unrelated posts in (a Docker-on-WSL post reached
  _Brazilian Sports_ through `wsl`, the World Surf League; Vim tips reached _AI
  Governance_), and one generalist blog sat in 761 topics. Half of all memberships rested
  on one document. A publication now needs at least two matching posts, and those must
  be ≥10% of what it writes with tags — or, for prolific generalists whose share of
  anything is small, at least 50 posts on the subject. On the November data that kept a
  quarter of the memberships but 78% of the feed documents: it cuts the one-off matches,
  not the substance.

### Search

- Big editorial search field; live results split into **Publications**, **People**, and
  **Articles**.
- Result cards show **query-aware excerpts** (`ts_headline` snippets with highlighted
  matches in titles and descriptions/bodies). When the query is a phrase the source
  actually contains, the excerpt highlights the whole phrase rather than scattered words.
- **Articles are ranked by relevance, not recency.** An ordered tier ladder puts the
  query-as-a-whole ahead of its parts, and titles ahead of body text: an exact title,
  then a verbatim substring of the title, then the unstemmed phrase (so "Making" beats
  "makes"), then the stemmed phrase, then all terms anywhere in title/description/tags,
  then the author arm, and finally body-only matches — which keep the old
  newest-first order among themselves.
- Ranking runs over a **title/description/tags vector**, not `search_vector`: the latter
  folds in body text, so it is TOASTed and ranking it costs a de-TOAST per row. Backed by
  the `documents_meta_search_idx` expression index.
- The candidate pool is **bounded per arm** (title / body / author). A common word matches
  ~100k documents, and ordering that whole match set took 16s; selective queries never
  reach a cap and are ranked in full. Broad queries trade completeness for latency.
- **People** results surface writers directly, instead of the old behavior where a
  name-shaped query silently folded that author's documents into the article results.

### Tag directory

- Route `/tag/$tag`; linked from tag chips on article cards, publication cards, and
  article kickers.
- **Articles** tab: indexed, published articles carrying the tag (case-insensitive) on
  discover-eligible publications, with a **Recent / Trending / Most popular** sort select
  sitting in the tab row. Trending ranks by the precomputed `documents.trending_score`;
  Most popular ranks by all-time likes then Bluesky backlinks. Both rank rather than
  filter — score ties fall back to newest-first, so the list stays paginable on a
  low-traffic tag.
- **Publications** tab: discover-eligible publications with at least one such document,
  with per-publication **tagged-post counts**, Most posts / Readers / Active / A–Z sort,
  and grid ⇄ list toggle.

### Article (reading view)

- Centered measure (~680px), drop-cap, pull quotes, hero image (if featured).
- **Content formats:** first-class renderers for `pub.leaflet.content`, `blog.pckt.content`,
  `app.offprint.content`, and `site.standard.content.markdown`, plus third-party unions
  (HTML-in-record, block-based editors, markdown-in-record). **`at.markpub.markdown`**
  ([Markpub.at](https://markpub.at/)) is fully supported: GFM vs CommonMark flavor,
  declared extensions (LaTeX via KaTeX, YAML front matter), ingest-time `text.textBlob`
  resolution, and facet/lens preprocessing (`baseFormatting` headers/strong/idify,
  `baseBlocks` front matter and horizontal rules). **`site.mochott.article`**
  ([mochott](https://mochott.site)) is fully supported: mochott's `site.standard.document` carries no
  body at all — it lives in a `site.mochott.article` at the same rkey — so that collection is
  delivered by the ingester and indexed onto the document row as its content (sidecar-style, like
  `app.standard-reader.collection`, with a repo fetch as the catch-up path), then rendered from its
  TipTap tree by `renderer-core`.
  Leaflet's `pub.leaflet.blocks.html` — the author's own HTML — renders in a
  sandboxed `srcdoc` iframe at the height the block asks for, matching what the lexicon
  specifies. The sandbox grants scripts only: `allow-same-origin` on a `srcdoc` frame would
  run the author's markup in the reader's own origin.
  Leaflet **canvas** posts (free-form pages where blocks sit at x/y positions) render as their
  author laid them out: every block at its position, width and rotation, stacked in Leaflet's
  paint order over the canvas's grid/dot pattern and tiled background, with the whole canvas
  scaled to fit (never past 1:1) and a root canvas getting a column as wide as Leaflet's 1272px
  page. Text inside sizes to Leaflet's canvas px (16px base, its heading/quote/paragraph metrics)
  so it wraps as authored instead of running into the block below. The scale is pure CSS (a
  typed `calc()` division, with a script fallback where that's unsupported), so server-rendered
  HTML is already at size. Below 48rem a full-width canvas would shrink text under ~60%, so it
  reflows into one column in reading order — images and drawings capped at their canvas width —
  with a "Show the original layout" toggle that frames Leaflet's 520px mobile-view area at
  readable size and scrolls sideways. A fixed-size canvas (an `embeddedCanvas` drawing) always
  keeps its layout. Blocks stay one flat list in reading order with their placement attached, so
  search text, narration, footnotes and quote highlights read a canvas exactly as before.
  Drawings render as inline SVG, with Leaflet's theme ink (`primary` / `accent` / `tertiary`) mapped to the reader's own
  tokens so they follow light/dark. A `membersOnlyDelimiter` — the gated part never reaches the
  public record — ends the article with a notice and a link to the original. Blocks Leaflet
  resolves at render time from data outside the record (`postHeader`, `postsList`,
  `recommendedPubs`, `questions`, `reply`) render nothing: the reader draws its own header, and
  the rest is Leaflet-hosted interaction.
  Leaflet image galleries use CSS
  `grid-lanes` where supported with plain CSS Grid fallback elsewhere. Every rendered image in
  a document body — Leaflet galleries and single-image blocks, PCKT image and gallery blocks,
  structured image grids/carousels, and markdown images — opens the shared reader lightbox, with
  image alt text surfaced inside the lightbox and prev/next navigation across a gallery's images.
  Magazine editions are the one exception: they bind their own lightbox to the rendered `<img>`
  elements.
- **Table of contents:** an article with three or more headings gets a **Contents** button in the
  sticky top bar (at every width — it is not folded into the mobile overflow menu). It opens a
  popover listing every h1–h6, nested by level, with the section currently being read marked.
  It lives in the chrome rather than in the article: it's reachable from anywhere in a long
  piece, and the outline stays hidden until asked for, since heading text can spoil a story. The
  outline is derived per format from the same parse each renderer walks (`articleHeadingOutline`
  in `src/lib/document/heading-outline.ts`: Leaflet, pckt, Offprint, the structured formats,
  `renderer-core` markdown/Markpub/mochott, and sanitized HTML-in-record). Headings get
  GitHub-style slug ids (`-2`, `-3` for repeats) in the server-rendered HTML, matched back by text
  through a `HeadingAnchorProvider`, so a TOC link and its target can't disagree and
  `/a/…#section` links work on a hard load. Canvas headings and headings inside collapsed page
  embeds stay out of the outline. Picking a section closes the popover, scrolls the reader's own
  scroller (`scroll-margin-top` clears the sticky chrome), moves focus to the heading and
  _replaces_ the hash in place — no history entry, no router navigation.
- **Bluesky web-client links resolve to their records.** `bsky.app` and the clients forked from
  its `social-app` codebase — Witchsky, Mu, deer.social, Blacksky — share one URL grammar and
  address the same AT Protocol records, so a link to any of them is a link to the _record_, not
  to a third-party page. **Embeds are branded with the client the link came from** — its name beside
  the record kind, and its own `theme-color` run through the same Radix scale generator the
  magazine palette uses, so the border tint and brand text stay contrast-safe in light and dark
  (never the raw hex). A client with no published brand color is branded by name only. The
  client table lives in
  [`lib/atproto/bsky-clients.ts`](src/lib/atproto/bsky-clients.ts) and is shared with the
  extension's manifest generation; adding a fork there lights it up everywhere at once. Inline
  profile links become mention chips routed to `/u/$did`; a link-card block (Leaflet
  `website`, PCKT `website`, ProseMirror `embed`) whose target is a post becomes a native post
  embed, and a profile / feed / list / starter-pack link becomes an entity card hydrated from
  the public AppView. When a record can't be resolved — deleted, blocked, AppView down — the
  ordinary link card stands in, so a dead reference never leaves a hole in the article.
- Sticky top bar: back, byline, follow, like, share; reading-progress bar. On mobile it
  pins below the shell's top bar whenever that one is revealed, so the two stack instead
  of overlapping.
- **Listen (page reader):** a top-bar "Listen" button reads the article aloud
  using on-device TTS (`kokoro-js`, lazy-loaded on first use). It narrates the
  title, description, byline, then body — including embedded Bluesky posts
  (author + content, fetched from the public AppView and inlined at their
  position) and image alt text when the content format provides it. By default
  (**Auto**), voice is inferred from the author's
  name/handle via a tiny on-device zero-shot classifier
  (`@huggingface/transformers`, lazy-loaded); signed-in users can pick a fixed
  Kokoro American English voice from the account menu (with overall quality
  grades from [hexgrad/Kokoro-82M VOICES.md](https://huggingface.co/hexgrad/Kokoro-82M/blob/main/VOICES.md)).
  A passage can also be played from the selection toolbar
  ("Read from here"). The player lives in the app shell (not the article), so
  playback **persists across navigation**: a single floating action bar —
  modelled on the prototype's `AudioBar` — docks just above the bottom navigation
  on every route, in the same position on desktop and mobile. It shows status +
  elapsed/total time, the article title (linking back to the document), a
  back-15s button, an accent play/pause, a playback-speed menu, a close button,
  and a thin draggable seek track (forward-seek rebases synthesis). The
  article's own sticky chrome keeps its scroll-progress bar. While playing, the
  current word is highlighted in place (CSS Custom Highlight API) and kept in
  view by default — manual scrolling unlocks follow mode until the user taps
  "Follow along" on the player bar. The engine's narration sentences are aligned word-by-word to the
  rendered DOM, then the active word is derived from each sentence's audio
  position by distributing the sentence's duration across its characters (Kokoro
  exposes no per-word timestamps in JS, so this is the standard chunk-duration
  approximation). Speed is applied at synthesis time via Kokoro's `speed` option so it
  stays pitch-preserving (changing speed re-synthesizes from the current
  sentence).
- Footer: publication card + follow; "More from {publication}"; **Related reading** (cross-publication
  articles by shared tags and co-read, plus Margin graph connections — one "Across the network" rail via `getArticleExtras`).
- **Discussion:** Bluesky posts linking the article (external URL, embed media links, and app quote shares), plus direct replies to the author's linked announcement post (`bskyPostRef`), read-only — reply counts link out to bsky threads. The announcement post itself is not listed as a comment. **margin.at** notes (`at.margin.note` / `at.margin.annotation` / `at.margin.highlight`) on the article's canonical URL are merged into the same feed via Constellation backlink discovery; passage-anchored notes render like Bluesky quote posts (blockquote + commentary) and link out to margin.at. **`network.cosmik.card` NOTE cards** (Semble) are merged the same way but link out to the Semble activity page for the bookmarked URL (`semble.so/url?id=…`); cosmik URL bookmarks are excluded from counts. **pckt notes** (`blog.pckt.mini.post`) that reply to or quote the article are discovered the same way and link out to pckt; their reply counts come from other notes whose own `.reply.parent.uri` points back at them (Constellation on `blog.pckt.mini.post:.reply.parent.uri`), not from the document backlink itself. Below Discussion, **Cited in** lists other indexed articles whose body links to this URL (`site.standard.document` / `pub.leaflet.document` facet paths via Constellation). **Across the network → Related reading** merges co-read/tag-related articles with bidirectional `network.cosmik.connection` graph edges (`.target` and `.source` via Constellation; Semble-linked peers appear first with a connection label). Article-card `commentCount` badges are **`items.length` of that same merged Discussion list** — one cached build per document feeds both the badge and the rendered section, so a badge is always reconcilable against the items below it. The Discussion section itself **rebuilds on every request** so an open thread never lags behind new replies, and that build refreshes the badge; badges alone are **stale-while-revalidate** — they return the cached count (0 before the first build) immediately and rebuild in the background only once the 5-minute entry expires, so a number stays put while a reader scrolls instead of shifting under them. Counting per-source Constellation totals separately (the pre-2026-08 approach) drifted from the list in both directions — it summed every link path and every link target without deduping, counted the author's own announcement post and records that failed hydration, and counted records the list filters out. `pnpm scan:discussion-sources` probes Constellation `/links/all` across indexed URLs to surface unhandled `collection:path` pairs.
- **Add a comment:** the Discussion section head (and its empty state) carries an **Add comment**
  button opening a dialog of places to write one — Standard Reader still stores no comments of its
  own, so every row is a link out to a surface whose records the Discussion list already reads back.
  When the document carries a `bskyPostRef`, that post _is_ the thread and every Bluesky client
  links straight to it, ready to reply; the list of clients comes from the
  [`@aturi.to/waypoints`](https://www.npmjs.com/package/@aturi.to/waypoints) catalog (`blueskyClients`
  - `blueskyForks` categories) so a newly catalogued client appears without a code change, with
    `#/lib/bsky-clients` adding the app icons, hostname labels, and clients the catalog hasn't picked
    up yet (mu.social). Without a post ref there is nothing to reply to, so the destination is a fresh
    post pre-filled with `@author` and the article's Standard Reader URL — one of the exact link
    targets Discussion resolves backlinks against, so the post returns to this page once Constellation
    indexes it; only clients that implement `/intent/compose` (the official app and forks of it) can
    take a pre-filled draft, so that list is narrower than the one that can open a post. Leaflet and
    pckt get a second row straight to the article on their own site (Leaflet with
    `?interactionDrawer=comments`); Offprint has no comment surface and is absent.
- Opening an article marks it read.
- **Open on original site (preference):** a user-menu toggle (cookie for
  everyone; `user.open_links_externally` when signed in). When on, document
  links across the app open the article's canonical URL on its publication
  site in a new tab (marking it read) instead of the in-app reader, and
  `/a/$did/$rkey` itself redirects to the publication site. Articles without
  a canonical URL fall back to the in-app reader.
- **Image server (preference):** Settings → Behavior → "Image server" picks which
  Bluesky-CDN-compatible host the browser loads blob images from — covers, icons,
  avatars, article images — for a less centralized network: `cdn.bsky.app`
  (default) or a vetted community mirror (`porxie-bsky.dollware.net`,
  `luna.danielmorrisey.com`, `cdn.blueat.network`). Only that list is offered,
  never a free-form host. The server keeps building every URL on `cdn.bsky.app`,
  so server caches, query caches and HTTP responses stay shared across readers;
  the swap happens at render time — the design system's `ImageSrcProvider`
  (installed in `__root.tsx`, fed from the shell bootstrap so SSR and hydration
  agree) rewrites the `cdn.bsky.app/img/` prefix for every DS image component,
  and app `<img>`s / CSS backgrounds go through `useResolveImageSrc`. OG cards,
  EPUB/OPDS output and feeds stay on Bluesky — they are fetched by servers and
  devices, not the reader's browser. Cookie `standard-reader-image-cdn` for
  everyone; `user.image_cdn` when signed in (`#/lib/image-cdn`). The luna and
  blueat mirrors serve the original upload regardless of preset/format (no
  resizing), which Settings says when one is chosen. The published
  `@standard-reader/renderer-core` takes the host as `imageCdn` (or
  `createImageUrlResolver({ cdn })`).
- **Reading typography (preference):** settings page + user-menu control for body
  text size, column measure, and body font (serif, sans, or a custom Google Font
  from a searchable catalog). Applied on the article wrapper; cookie for
  everyone; `user.reading_typography` when signed in (`fontSize:measure:bodyFont`
  encoding, with optional `:customFont` when body font is custom).

- **Appearance (preference):** the theme control is light / dark / system /
  **custom**. `custom` opens a palette picker: eight curated pairs — a Radix
  accent with the gray Radix pairs it with (Almanac, Meadow, Press, Ink in light;
  Almanac Night, Archive, Tide, Ember in dark) — plus the reader's own accent +
  paper. A palette states its own scheme rather than following the OS: the paper
  color decides light vs dark, and the shell pins `color-scheme` to it (which is
  also what resolves `light-dark()` inside the Radix scales). Curated palettes are
  static `createTheme`s over the vendored scales; the reader's own two colors go
  through the same generator that paints publication themes, under an `--sr-*`
  prefix, so ink, borders and every step in between are derived rather than asked
  for. One deliberate difference from the publication path: a reader's stated
  accent is **never substituted**. A publication whose accent can't clear 3:1
  against its page gets that accent replaced by the page's ink, so a stranger's
  site can't grey out our chrome; a reader theming their own app keeps exactly
  the color they picked (choosing a primary color and being handed grey is a
  worse answer), and the panel scores the generated ramp and warns instead.

  Signed-in readers who use **Witchsky** also get a "From Witchsky" row: their own
  `app.witchsky.theme.colors` records and the themes they saved
  (`app.witchsky.theme.saved`, read from its `snapshot`), one tile per base and
  variant. A Witchsky theme states thirteen semantic colors; we take `canvas` as
  paper and `accent` as accent, so picking one just fills the custom pair (and
  tweaking either color hands selection back to Custom). Read in the browser
  straight from the reader's PDS (Slingshot resolves the DID) — a third-party
  collection only the settings page reads, so no DB mirror. Material You themes
  are hidden: their stored colors are an example of a generator, not a palette.

  Alongside the palette, four dials that apply in **every** theme mode because
  none of them is color: interface font (editorial / sans / any Google family),
  text size (XS–XL, 13→22px of interface text, in even ~10–20% steps so no one
  step reads as a jump), roundness (sharp / soft /
  default), and density (compact / default / relaxed). Text size scales the **root
  font size**, so every rem in the app follows it — type, spacing, radii, control
  boxes, the sidebar and the content shells — rather than only the tokens we
  remembered to route through a multiplier; breakpoints are unaffected, since
  media queries resolve against the initial font size. Roundness and density are
  multipliers on the radius and spacing token scales, applied on the **root
  element** — the semantic scales are declared as `--gap-md: var(--spacing-2)` at
  `:root`, and a custom property resolves on the element that declares it, so an
  override further down the tree moves padding that reads a spacing token
  directly while every gap keeps the value it already computed. Density
  deliberately stops
  at the spacing _between_ things and leaves control geometry alone, because a
  scale that stretched a switch's track but not its height distorts it. So a
  single setting moves the chrome _and_ the article body — the Reading controls
  above then override the article on top of that baseline. Cookie for everyone;
  `user.appearance` when signed in (`null` = all defaults), seeded through
  `getShellBootstrap` so the first paint is already themed.

- **Use publication themes (preference):** settings-page toggle (Appearance) that
  repaints `/p/$did/$rkey` and `/a/$did/$rkey` in the publication's own
  `site.standard.theme.basic` colors. The four flat colors are expanded into full
  light + dark UI/accent scales (`publicationThemeScaleVars`) that the
  `publicationUi` / `publicationPrimary` StyleX themes read to override the
  design-system `uiColor` / `primaryColor` tokens — the same machinery the themed
  subscribe login already used. A route opts in by returning `publicationTheme`
  from its loader; the app shell reads it off the deepest match and wraps the
  content column **and the site footer**, so the publication's colors run to the
  bottom of the page. The sidebar and mobile bar stay Standard Reader chrome.
  Signed-in only (`user.use_publication_theme`, `null` = off); publications with
  no colors of their own always keep the editorial theme.

- **Feed presentation (preferences):** two settings-page dials under **Feed**,
  both signed-in only and both seeded through `getShellBootstrap` so the first
  paint is already correct. **Hide recommend and comment counts**
  (`user.hide_feed_metrics`, `null` = shown) suppresses the engagement tallies
  wherever they read as a metric — article cards, result rows, the article
  byline, mention hover cards, and the count on the end-of-article Recommend
  button. The Recommend action itself is never hidden; the number is. The gate
  lives in `LikeCount` / `CommentCount` / `ArticleEngagement`
  (`#/components/reader/primitives`), and every call site that draws a separator
  dot around them reads the same `useFeedMetricsVisible()` so the dot leaves with
  the counts. **Loading more** (`user.feed_pagination`, `null` = `infinite`)
  chooses between infinite scroll and an explicit **Load more** button. Every
  paginated list in the app renders one shared `FeedLoadMore`
  (`#/components/reader/feed-load-more`) in place of a bare sentinel `div`: in
  `infinite` mode it is the IntersectionObserver probe, in `button` mode it is
  the button and nothing is observed. Call sites keep their own loading and
  end-of-list markup.
- **Publisher-native themes.** `site.standard.theme.basic` is the interop
  baseline (four opaque colors, light only), but records also carry the
  publishing platform's own theme under `theme`, discriminated by `$type`.
  Ingest keeps it in `publications.theme_json` as `nativeTheme`, and
  `resolvePublicationTheme` (`#/lib/publication-theme-source`) narrows it:
  **Leaflet** (`pub.leaflet.publication#theme`) paints a page over a canvas, so
  `pageBackground` composited over `backgroundColor` — not `basicTheme.background`,
  which mirrors the canvas — is the surface the reader actually sees;
  **PCKT** (`blog.pckt.theme`) and **Offprint** (`app.offprint.theme`, a
  DaisyUI-shaped `base100`/`baseContent`/`primary` palette whose `colorScheme`
  says which mode it is) can supply a real **dark** palette, which we use verbatim
  instead of deriving one by darkening their light colors. Unknown `$type`s fall
  back to `basicTheme`, so a new platform degrades rather than losing its colors.
  Publishers who state **neutral scale steps** (Offprint `base200`/`base300`,
  PCKT `surfaceHover`) get them pinned onto the matching token — `component1`,
  `component2`, `border1` — with the steps between anchors interpolated, instead
  of the whole ramp being derived by darkening the background. A theme states one
  background, so it is **routed to the mode its own luminance matches** — a dark
  publication supplies the dark page, and the mode they didn't author is
  **synthesized by mirroring their colour through OKLCH** (`invertLightness`):
  hue preserved, lightness moved to the other end (0.975 / 0.17, matching the
  app's own editorial backgrounds), chroma damped because the same chroma reads
  far more saturated at high lightness. A warm near-black page becomes warm cream
  rather than generic near-white, and the ink is mirrored from their text colour
  instead of dropping to flat black. Without this routing, a dark background
  painted a dark page for a reader in light mode _and_ produced a ramp derived by
  darkening near-black, collapsing every step into the same colour. **Fonts** are read
  the same way (`#/lib/publication-fonts`): each platform's key format is resolved
  against the Google Fonts catalog by normalized key, loaded via a scoped
  stylesheet link, and layered over the editorial stack so anything that doesn't
  resolve leaves the reader's own typography in place. Overlays (hover cards,
  menus, dialogs) are re-pointed into the themed container with react-aria's
  `UNSAFE_PortalProvider` so they inherit the palette instead of portalling to
  `document.body` and reverting to app tokens.

### Serial publications (books & comics)

A publisher who sets `preferences.prevNextDirection = "ltr"` on their
`site.standard.publication` is saying the publication **reads forwards from its first post**
rather than newest-first — a serial. That one flag is the whole signal; the lexicon has no
field for what _kind_ of serial it is, so the kind is app-derived (`recomputeSerialKinds`, in
the hourly sweep): a publication whose recent posts are mostly **pages of art** is a **comic**,
anything else a **book**. Both are mirrored on the read-model row
(`publications.prev_next_direction`, `publications.serial_kind`) and travel to the UI as
`PublicationCard.serial` (see `#/lib/publication/serial`).

A post reads as a page of art (`readsAsComicPage`, `#/server/reader/series`) when its body
renders an image, the prose beside it is a note rather than a chapter, **and the art is most of
what the body renders** — at least `COMIC_PAGE_MIN_ART_SHARE` of its blocks. That last test is
what separates a comic from an illustrated newsletter, and it is not optional: "has an image and
isn't very long" describes a conference announcement carrying a sponsor logo exactly as well as
it describes a comic page, and atmosphereconf.org classified as a comic on that basis — opening
on a shelf of logos, with each post's actual writing demoted to a note over the art. Counting
blocks tells them apart with room to spare: a comic page is the art plus maybe a note (a share
of 0.5–1.0), while an announcement buries one picture among twenty blocks of headings, links and
paragraphs (0.05–0.17). The block count rides along with the image list in one walk of the body
(`documentBody`, `#/lib/document/images`), so it costs nothing extra to ask.

Both are filled **on demand** as well as by the sweep. The ingester only writes
`prev_next_direction` when a publication record is created or updated, so a publication indexed
before the column existed would stay dark until its author happened to edit it. A NULL there
therefore means "never mirrored", not "ordinary blog" — `upsertPublication` stores the lexicon
default `"rtl"` for a record that states nothing, which is what keeps the two apart — and
`ensurePublicationSerial` (`#/server/reader/series`) reads the record from the PDS once, writes
what it says, and derives the kind on the spot if it turns out to be a serial. Standard
`backfillXFromRepo` behaviour: one PDS read per publication, ever, then the DB serves it.

**Both columns count as unresolved, not just the direction** (`needsSerialResolution`,
`#/lib/publication/serial`). A row reading `"ltr"` with no `serial_kind` is a serial the sweep
hasn't judged yet, and `resolveSerialPublication` renders it as a **book** — the right thing to
draw, and the wrong thing to stop asking about, because everything a comic gets hangs off
`serial.kind`: the shelf of covers, the redirect into the page-flip reader. The two read paths
that surface those (`selectPublicationHeader` and `getArticle`) resolve on demand whenever either
column is missing, so a comic can't sit reading as a book until the next hourly sweep. An ordinary
blog (`"rtl"`) is resolved whatever its kind says, which keeps this off the common path.
`pnpm backfill:serial` warms them all up front so no reader pays that first read. It scopes itself
to the publications that could answer — `prevNextDirection` is Leaflet's field, so only Leaflet
publications still holding a NULL are visited — reads their records from Slingshot rather than
resolving and paging each publisher's PDS, and writes back one bulk `UPDATE` per direction instead
of re-upserting whole rows to set one column.

What changes for a serial:

- **The archive still leads with the latest post.** A serial reads forwards, but its archive is
  read far more often to see what is new than to find where the work begins, so every
  publication — serial or not — lists newest-first (`defaultArchiveOrder`,
  `#/lib/publication/archive-order`). A reader who does want to start at the beginning flips it
  from the publication menu; the override is a per-publication cookie, resolved server-side
  inside `getPublicationDocuments`, so the client never has to know the order to ask for the
  right page and the SSR'd HTML is already in it.
- **A comic's archive is a shelf of covers, not a list of titles.** A comic posts one page per
  document, so its archive is dozens of near-identical rows — `FITV #1 Cover`, `FITV #1, Pg. 1`.
  What a reader browses there is art, so `selectComicShelf` (`#/server/reader/comic`) always shows
  it. How much art fits on one cover is `ComicShelf.mode`, decided by `planComicShelf`. Titles
  usually carry series, issue and page, so when at least 70% of them parse
  (`#/lib/comic/issue-title`) consecutive pages collapse back into the issues they came from and
  each issue is fronted by its cover — the reader browses `#1`, `#2` instead of scrolling their
  pages. When they don't parse — a webcomic naming its posts `Pg01`, `Pg02` — there are no issues
  to collapse and every post keeps its own cover, a grid of page thumbnails. Grouping is the guess;
  showing the art is not, and the fallback for a failed guess is a plainer shelf rather than a list
  of titles that shows nothing. The read/unread filters do keep the list — those are per-page
  views, and a shelf shows whole issues.
- **An issue is unread while any of its pages is**, and its cover opens on the first page the
  reader hasn't seen. Read state is per document, and a comic's documents are its pages, so the
  shelf asks for the reader's unread URIs across the whole publication (`selectUnreadDocumentUris`
  — the same query the archive's unread filter and "mark all as read" run) and hands each issue
  the pages it still owes them. The cover wears the ordinary unread dot and links to
  `?page=<first unread>`, so picking a comic back up is one click from the shelf rather than a
  hunt through the page counter. `read` records reach the read model through the firehose, so a
  reader who has just walked those pages is ahead of the server: the shelf's answer is corrected
  in the client from the same read caches every other unread dot uses
  (`#/lib/comic/shelf-progress`).
- **Comics open in the comic reader** (`/comic/$did/$rkey`) — a fixed dark theater that flips
  through the issue's pages one at a time. The pages _are_ the images the body renders, in
  reading order (`#/lib/document/images`), so nothing is authored specially for it. Arrow keys /
  space / Page keys, `Home` / `End`, tap-zones and swipe all page; the current page lives in the
  URL (page turns replace the history entry, so Back leaves the reader). Past the last page is
  an end card with the next issue. The floating chrome **stays until the reader turns their first
  page** — on arrival the bars are the introduction, and a countdown running under it takes that
  away from anyone reading at their own pace — and only then starts stepping aside on an idle beat. The article route redirects a comic issue here unless
  `?view=reader` — which is also the "Read the notes" escape, because a comic's prose commentary
  belongs to the reading view, not the theater.
  The top bar carries a **full-screen toggle** (`f`, or the button at its end) that puts the
  theater itself full screen, so the browser's own furniture leaves the art alone
  (`#/components/comic/use-fullscreen`). The button appears only where the browser says it will
  actually do it (`fullscreenEnabled`, either spelling), which on **iPhone is never**: iOS reserves
  full screen for `<video>`, WebKit's bug for element full screen (206854) has been open since
  2020, the prefixed request was closed `WONTFIX` in favour of it, and the Safari 27 beta still
  doesn't have it. An inert button there reads as a broken reader rather than as a platform limit,
  so it is dropped — the iPhone answer to full screen is the home-screen install the app already
  supports (`display: standalone`, `apple-mobile-web-app-capable`, `viewport-fit=cover`, which is
  why the theater's bars pad with `env(safe-area-inset-*)`). None of this is iPhone-specific in the
  code: the flag also covers an iframe without `allowfullscreen`, and when Safari ships the API the
  control appears with no release from us. The WebKit-prefixed spelling is tried when the standard
  one is absent (iPadOS below 16.4), and the icon's state follows `fullscreenchange`, since Escape,
  F11 and the OS all exit without asking the app.
- **A page's note reads over the page.** Comic posts often publish a line or two beside the art —
  a caption, a process note, a word about next week — and in the theater that writing had nowhere
  to go but the reading view, a navigation away from the page it was written about. The top bar's
  note button lays it over the art instead (`#/components/comic/comic-page-note`): a translucent
  dark scrim, the prose in the theater's own type, and a "Read the full post" escape to the
  reading view. The note travels on the page (`ComicPage.note`), extracted in the chunk query that
  already opens the body, and is the body's plaintext **minus the pages' own alt text** — the
  extractors narrate image blocks by their alt, which describes the page the reader is already
  looking at (`#/lib/comic/page-note`). Most pages carry none, so the control is disabled rather
  than absent: a bar that reshuffled on every page turn is worse than a quiet button. The overlay
  is a React Aria modal portalled **into the theater**, not `document.body`, so it survives full
  screen.
- **Books get "Up next"** under the article: the following chapter, or a note that the reader has
  caught up. Position ("3 of 12") and neighbours come from `getSeriesContext`
  (`#/server/reader/series`), loaded client-side after the article paints like the other
  below-the-fold rails. "Next" here means the chronologically _later_ post — the opposite of an
  ordinary blog's prev/next, which walks backwards into the archive.

Misclassification is never a trap: the comic reader always links to the reading view, and a
comic issue with no pages falls back to it outright.

### Publication profile

- Banner + **inline header** (avatar, topic, name, description, stats, Share, Follow).
- **Share** menu: copy `/p/$did/$rkey` link + compose-to-Bluesky (OG card on `/p/`) +
  **Embed subscribe** (iframe snippet for the publication site — themed button opens
  `/subscribe/$did/$rkey`, OAuth with subscription-only scope, auto-follow, themed success).
  The author profile offers the same thing for an account: **Embed follow** (see
  "Author profile" below). Both cards are the same component
  (`components/reader/embed-card.tsx`) over different subjects, and both speak the
  same iframe resize protocol (`lib/embed-snippet.ts`). Documented together in the
  reader guide at `/guide/embeds` — its own page, since pasting a button needs none
  of the record wiring `/guide/publishing` covers.
  Unsigned-out readers hit `/login/subscribe/$did/$rkey` — a publication-themed
  login page (no Standard Reader chrome, no saved handles) that drives the
  subscription-only OAuth scope and returns to the auto-follow success screen.
- Recent writing (featured lead + rows).
- Right rail: About + DID + "Readers also follow".
- Social proof line ("Followed by …") when applicable — Bluesky accounts you
  follow who also subscribe to or like the publication.
- Owner `@handle` links to the **author profile** (`/u/$did`). **Resume** chip
  (links to sifa.id, loaded after paint) when the owner has a Sifa profile.

### Author profile

- Route `/u/$did` — all `site.standard.publication` records owned by one DID.
- Identity from the read-model `profiles` row (handle, display name, avatar, bio),
  with Bluesky public API + DID-doc fallbacks when fields are missing.
- Header: avatar, display name, `@handle`, linkified bio (URLs + `@handles`,
  preserved newlines), aggregate stats (publications, posts, readers, following,
  likes), a **Resume** chip (links to sifa.id, loaded after paint) when the author
  has an `id.sifa.profile.self` record on their PDS, Share, and "View on Bluesky"
  when a handle is known.
- **All publications** directory (sorted by recent activity); infinite scroll.
- **Subscriptions** — publications they follow (`site.standard.graph.subscription`).
- **Liked articles** — their network likes (`site.standard.graph.recommend`).
- Linked from publication profiles, list pages, and article bylines.
- The hero's ⌄ menu carries the same share items as a publication's, plus
  **Embed follow** — the author counterpart to Embed subscribe. An `/embed/follow/$did`
  iframe card (landscape / portrait / plain link) that an author pastes on their own
  site; its button opens `/follow/$did`, which OAuths with the follow-only scope,
  writes `app.standard-reader.graph.follow`, and lands on a themed success screen.
  Signed-out visitors hit `/follow-login/$did` first — an author-branded login card
  (avatar + "Follow NAME", no Standard Reader chrome, no saved handles). An account
  has no theme record, so the card paints in the default editorial palette.

### Subscriptions (manage view)

- Route `/subscriptions`, reached from the sidebar's "Subscriptions" heading. Requires auth
  (redirects to login).
- One **sortable, multi-selectable table** of everything the reader follows — publications
  (`site.standard.graph.subscription`) _and_ people (`app.standard-reader.graph.follow`) in a
  single list, matching how the sidebar groups them. A sortable `Type` column is how you group
  the table by kind.
- Columns: Name (avatar + handle), Type, Unread, Last post, Articles, Followers, Topic, and the
  reader's own Lists the subject belongs to. Every column sorts; rows missing a value for the
  sorted column always sink to the bottom rather than reading as "smallest". Client-side filter
  by name / handle / topic.
- **Bulk actions on a selection**: add to one of the reader's lists, or unsubscribe/unfollow
  (confirmation names both counts, since unfollowing a person also tears down the subscriptions
  that follow created). The selection controls take the result count's place in the filter row
  rather than adding a bar, so selecting never shifts the table under the cursor. Deliberately
  **no bulk mark-as-read** — one selection could mean thousands of `read` records written to the
  reader's repo; `/latest` owns marking things read.
- **Data**: rows come free from the shell's `["feed", "sidebar"]` cache plus `["reader",
"lists"]`. The page's only added query is per-person publishing stats
  (`subscriptions.getPeopleStats` — grouped aggregates over `documents` and `user_follows`),
  kept out of `loadSidebarData` so the cost lands on the page that needs it.
- **Virtualized** (react-aria `Virtualizer` + `TableLayout`) against the _page_ scroll, not an
  inner scrollport — the reader keeps one scrollbar, and a 200-subscription library renders ~25
  rows. Row heights are **fixed**, not measured: rows are uniform (both text lines are
  single-line-with-ellipsis, so height comes from tokened line-heights), and skipping
  react-aria's per-row `ResizeObserver` roughly halves the main-thread cost of a fast scroll.
- **Responsive**: four column tiers sized to what the content column actually gets (the desktop
  sidebar takes 264px of it). The narrowest tier keeps one column: name and handle lead, the
  last-post date and unread count move to the row's trailing edge, and the columns it drops
  stay sortable through a sort control in the toolbar.

### Reader profile (reading history)

- Signed-in reader's **reading history** (`app.standard-reader.read`), newest first — every
  article opened while signed in.
- Opens with a **Continue reading** shelf: up to six articles the reader is partway through,
  most recently touched first. Short on purpose — it is a prompt to pick something back up,
  not another backlog. It is an extra on this page, never fatal: offline (or on any error) it
  simply doesn't render and the cached history still does.
- Each shelf row carries a **Mark as finished** control, in the same slot the history rows use
  for their unread toggle (the two never appear together). It forgets the saved position —
  which is the whole of what puts an article on the shelf — and re-stamps the read record, so
  the article leaves the shelf and arrives at the _top_ of the list below rather than back at
  the date it was first opened. Re-stamping is not a special case: `markRead` re-stamps on
  every open, so history is already ordered by when a reader last read something, and finishing
  is reading. No confirmation and no undo — the row leaving is the feedback, and what's lost is
  a scroll position on an article the reader just declared themselves done with.
- **No article appears twice on the page.** An in-progress article is claimed by the shelf and
  filtered out of the list beneath, which is why that list is titled "Everything else" rather
  than "Everything you've read". (Only the ones the shelf actually renders are claimed — an
  item whose document has dropped out of the read-model isn't shown up there, so it stays in
  the list.) The masthead's `Read` count is unaffected: it counts read records for all time,
  and an article you're partway through is still one you opened.
- The shelf's rows are the **same rows as the list below it**; what separates the two sections
  is the heading plus the one fact these rows carry and those don't. That fact — how far in the
  reader got — leads each row's existing meta line, as a 56px camel meter and a percentage, so
  the number sits beside the title it describes. It is deliberately not a full-width bar under
  the row: at page width it outweighed the headline it annotated, and below the row's closing
  rule it read as a divider belonging to the next section. Camel because the accent is this
  app's state-indicator colour and progress is a state; near-ink made it the heaviest element
  on the page, which inverts "the reading leads; the UI recedes".
- Route `/history`; linked from the user menu. Requires auth (redirects to login).

### Reader profile (saved for later)

- Signed-in reader's **save queue** (`app.standard-reader.bookmark`), newest-saved first by default.
- Sortable via `?sort=` — date saved (default), published date, publication (alphabetical), or
  title (alphabetical).
- Reversible via `?dir=`. Each field runs its natural way until flipped (dates newest-first, names
  A–Z), and the direction is named for what it ranks: "Newest first" / "Oldest first" for dates,
  "A–Z" / "Z–A" for names.
- Both live in **one icon menu** at every viewport — two sections ("Sort by" / "Order") in a single
  sheet that stays open between the two picks. With the order behind a menu, the trigger's tooltip
  and accessible name state the current order ("Sort — Date saved, Newest first") rather than only
  naming the action.
- **Search and filter**, in a toolbar above the list (search field · filter · sort). Both are
  server-side and live in the URL, so paging, the result count, and a reloaded or bookmarked link
  all agree:
  - `?q=` matches title, description, publication name, and the author's handle / display name.
    Deliberately not the article body — `/saved` omits `text_content` from its projection, and a
    hit the row can't visibly explain reads as a bug.
  - `?pubs=` / `?authors=` / `?tags=` are multi-select facets. Values within a facet are OR-ed,
    facets are AND-ed. Tags match through `immutable_normalized_tags`, so case and whitespace
    variants are one tag.
  - The options come from `reader.getSavedFacets` — every publication, author, and tag present in
    that reader's own queue, with counts, in one `UNION ALL` round trip. Fetched on idle or on the
    popover's first open, never on the critical path. A real queue runs to ~90 publications and
    ~185 tags, so the popover is type-ahead filtered across all three facets at once rather than a
    plain menu.
  - Applied filters show as removable chips under the toolbar; the masthead count stays the whole
    queue and a "Showing N of M saved" line carries what matched.
- Route `/saved`; linked from the sidebar (with saved count badge). Requires auth (redirects to login).

### Reader profile (liked articles)

- Signed-in reader's **liked articles** (`site.standard.graph.recommend`), newest first.
- Route `/likes`; linked from the user menu. Requires auth (redirects to login).

### Add / Follow (modal)

Single search field with two modes (detected from input):

- **Browse** — trending publications when the field is empty.
- **Search** — full-text directory search by name or topic.
- **Paste a handle** — when input looks like an AT Proto handle, domain, or DID
  (e.g. `@stdout.dev`, `stdout.dev`), resolve via `resolvePublicationByHandle` →
  preview card(s) → follow (including publications not yet in the index, fetched
  live from the author's PDS).

### ATStore review prompt

- **One-time returning-reader toast** — signed-in readers with an older account see
  a small CTA toast asking whether they like Standard Reader and want to leave an
  ATStore review. Clicking **Review** or dismissing the toast records that the
  prompt was seen so it never shows again for that reader.
- **Review modal** — captures a 1–5 star rating plus optional review text.
- **Progressive auth on create** — the ATStore reviewer scope is **not** part of
  the default Standard Reader login. It is requested only if the reader clicks
  **Create** without already having the ATStore review permission.
- **Separate review OAuth client** — the ATStore review upgrade uses its own
  OAuth client metadata + callback path so the app's default login client
  metadata remains unchanged while the one-off review flow can still request the
  extra ATStore scope.
- **Post-auth completion** — after OAuth returns, the app publishes the ATStore
  review and redirects to a standalone thank-you page with a button back to the
  page where the review flow started.

### Feedback (userinput.app)

- **Feedback board** — bug reports, feature requests, and questions for Standard
  Reader are hosted on [userinput.app](https://userinput.app) as
  `app.userinput.discussion` records in each reader's own AT Protocol repo,
  pinned to a dedicated Standard Reader feedback space. The `/feedback` route
  lists all discussions grouped by tag (Bugs / Feature requests / Questions).
  The read path is two-step: (1) query the constellation AppView
  (`constellation.microcosm.blue`) via `blue.microcosm.links.getBacklinks` for
  backlink _references_ to our space record (source =
  `app.userinput.discussion:space.uri`), then (2) fetch each discussion record
  via `fetchRepoRecordWithFallback` (Slingshot cache → author PDS). Author
  profiles are batch-hydrated via `app.bsky.actor.getProfiles` on the public
  Bluesky API — no local DB mirror (third-party collection, per the read-model
  rules in `AGENTS.md` §3(c)).
- **Submit Feedback button** — a header/sidebar button opens a dialog where the
  reader picks a category (bug / feature / question) and writes a title +
  optional details. On **Create**, the record is written to the reader's repo.
- **Progressive granular scope** — `app.userinput.discussion` and
  `app.userinput.upvote` are **not** part of the default login's permission-set
  tiers (they're third-party lexicons with no permission-sets of their own).
  Instead the default OAuth client metadata advertises granular
  `repo?collection=app.userinput.discussion` and
  `repo?collection=app.userinput.upvote` scopes, and the first **Create** (or
  **Upvote**) triggers a progressive upgrade (`upgradeToUserinputFeedback`)
  that sets `user.userinputFeedbackEnabled = true`, revokes the current
  session, and re-authorizes on the **default** client with **both** userinput
  scopes added to the reader's existing base scopes. A server-stashed
  `feedback_draft` row (or `upvote_draft` row for upvotes) carries the pending
  intent through the OAuth round-trip; the `/feedback/return` landing page
  consumes the draft once and auto-creates the record, then shows a
  thank-you / upvoted / expired / error state.
- **In-app upvoting** — each discussion card's upvote pill is a real button.
  Clicking it writes an `app.userinput.upvote` record to the voter's repo at
  the **same rkey as the subject discussion** (the lexicon uses `key: "any"` so
  each reader holds at most one upvote per discussion — re-upvoting is an
  idempotent replace). The subject strongRef's cid is re-resolved server-side
  at upvote time via Slingshot/PDS so it's fresh. If the reader lacks the
  upvote scope, the upvote intent is stashed as an `upvote_draft` row and the
  same `upgradeToUserinputFeedback` flow runs; `/feedback/return?upvote=<id>`
  consumes it and creates the record. The card optimistically marks the
  discussion as upvoted (and bumps the count by one) immediately, then
  reconciles with the network count on settle.
- **Grant persistence** — mirroring the `collectionsAuthoringEnabled` pattern,
  the `userinputFeedbackEnabled` flag persists the opt-in so subsequent logins
  silently request both userinput scopes again (the `authorize` server fn reads
  both the flag and `hasUserinputFeedbackScope(account.scope)`). Readers only
  grant once.

### Reader guide (`/guide`)

The **non-technical** documentation, deliberately separate from the developer docs at
`/docs/*`. Task-shaped pages under `/guide` — Welcome, Getting started, Reading an article,
Finding things to read, Keeping track, Lists and your sidebar, Collections, Making it yours,
The browser extension, Reading on an e-reader, Publishing your site, Publishing a comic,
Your account and data —
written for someone who only wants to read, with no AT Protocol vocabulary and every feature
named the way the UI names it. The last three are the exception the guide earns rather than
assumes: they are for someone on the other side of the page, and they name record fields where
naming them is the only honest answer (`/guide/comics` documents the comic view from the
cartoonist's side — the one publisher setting, the classifier's two thresholds, and the title
convention `#/lib/comic/issue-title` parses, since none of that has a lexicon field to point
at).

- **Own route tree.** `src/routes/_guide-layout.tsx` + `_guide-layout.guide.*.tsx`, with its
  own topbar (`GuideTopbar`) tagged "Reader guide". It reuses the docs shell's layout and
  prose styles (`docsStyles`) and scroll-spy so both doc sets share one rhythm, but it never
  renders `DOCS_AREAS` — the developer docs are a sibling, reachable from a cross-link in
  each topbar, not a section of the guide.
- **One source of truth for structure.** `src/lib/guide/navigation.ts` declares the pages
  (`GUIDE_AREAS`) and every heading on them (`GUIDE_SECTIONS`). The sidebar, the "On this
  page" rail, the mobile jump select, the scroll-spy, and the prev/next footer all read it,
  so a page cannot drift from its own table of contents.
- **Screenshots are generated, not pasted.** `src/lib/guide/screenshots.ts` declares every
  picture (route, auth mode, viewport, light/dark, optional pre-capture interactions);
  `pnpm guide:shots` (`screenshots.config.ts` + `screenshots/capture.spec.ts`) drives a real
  browser through the list and writes `public/guide/*.png`. Captures wait on the same
  `aria-busy` ready signal the perf suite measures against, and signed-in shots reuse the perf
  suite's session bootstrap. `<GuideFigure>` reads the same manifest for the image's intrinsic
  size, requires alt text, and degrades to its caption when a shot has not been captured yet.
- **Discoverable.** Linked from the site footer, the signed-in account menu, the About page,
  and the developer docs topbar. Every guide page ends with a link to `/feedback`.

---

## 5. State model & data ownership

The user's personal state is **owned by the user, cached by us.** Records in repos are the
source of truth; Neon holds a derived view for speed and cross-network querying.

- **Auth:** sign in with **AT Proto / Bluesky OAuth**. Personal state is keyed to the user's
  **DID** and syncs across devices.
- **Subscriptions (follows):** reuse `standard.site`'s `site.standard.graph.subscription` record.
  Toggling follow is global and reflects everywhere (sidebar, cards, feed, profile) instantly; the
  write goes to the user's repo, the cache updates optimistically.
- **Likes:** reuse `standard.site`'s `site.standard.graph.recommend` record per liked article
  (heart toggle in reader).
- **Save for later:** an `app.standard-reader.bookmark` record per saved article; a queue at
  `/saved`, distinct from likes.
- **Read / unread:** an `app.standard-reader.read` record per article; opening an article
  marks it read. **Reading history** at `/history` lists these newest-first.
- **Reading position (deliberately not a record):** reopening an article puts the reader back
  where they stopped, and `/history` opens with a **Continue reading** shelf of the articles they
  are partway through. This is the one piece of personal state that is **not** written to the
  repo. Reads and bookmarks being public is a fair trade — they say what you read. A position
  says how far you got and where you gave up, which is a running commentary on attention that
  nobody opts into by opening an article. So it lives in a private, app-local Neon table
  (`reading_progress`, keyed by `(owner_did, document_uri)`) that the tap never writes, mirrored
  into `localStorage` per device. The local copy is what restores the scroll — it is readable
  before first paint, where a Neon round trip is an order of magnitude too slow — and it is what
  keeps position working offline in the installed PWA; the server copy is what carries the
  position from phone to laptop, and only wins when it is newer and the reader has not already
  started scrolling. Rows exist only between 2% and 95%, so the table _is_ the shelf and never
  needs sweeping, and clearing reading history clears positions with it. Gated on the same
  "Track reading history" setting: position is reading history at a finer grain.
- **The write path mirrors personal state into Neon itself**
  (`src/server/reader/personal-state-mirror.ts`) — reads, bookmarks, and likes — rather than
  waiting for the ingester to replay them. These are the toggles a reader watches change in the moment
  (unread dots, feed counts, the history list, the saved queue, the heart and its count), and
  routing them through a shared, back-pressured ingest queue meant that during an ingest backlog an
  article stayed unread for hours after it was read. Every write path (server fns, XRPC — and so
  MCP + the extension) upserts the same row ingest would, keyed by the same record AT-URI,
  immediately after the PDS commits. The ingester's later replay overwrites it with identical values, so
  the mirror converges on the repo rather than competing with it, and a mirror failure just degrades
  to waiting for the ingester. Two details carry the correctness: removals delete **by record AT-URI**,
  not by `(owner, document)`, because the write path only deletes the record at its own
  deterministic rkey — another client's record for the same document has to keep its row; and reads
  mirror **per committed `applyWrites` batch**, so a "mark all read" that fails partway reflects
  exactly what is durable. Follows and subscriptions already did this by calling ingest's `upsertX`
  helpers from the write handler; these three get their own module because reads are written in bulk
  and because a request should use the pooled `context.db`, not ingest's singleton.
- **Public by default:** reads, bookmarks, likes, follows, and lists are all public AT Proto
  records in the user's repo (like Bluesky likes or follows). `/history` and `/saved` are
  signed-in convenience views — not privacy boundaries.
- **Track reading history (setting):** on by default; when off, the app does not write
  `app.standard-reader.read` records, hides unread dots/counts/filters, and omits the
  Reading history menu link. Persisted in a cookie (all readers) and on `user.track_reading_history`
  when signed in.
- **Publication lists (sidebar folders):** `app.standard-reader.list` records — a named, ordered,
  shareable list of publications (one level deep; a publication may live in several lists).
  Managed from the sidebar (new-list button in the Subscriptions header; per-list edit modal with
  reorder / remove / add). Every list is also a public page at `/l/$did/$rkey` — like a Bluesky
  user list, but for publications — with a **Share** menu (copy link + compose-to-Bluesky; OG card
  on `/l/`). The page has two tabs: **Articles** (newest-first feed across all member publications,
  paginated) and **Publications** (the ranked member directory). Other readers can **add it to their
  app** via an
  `app.standard-reader.listSave` record (saved lists render as extra sidebar groups). **Saving a
  list acts like following its publications**: feeds, the sidebar, and unread counts operate on
  the reader's _effective_ follow set (subscriptions ∪ saved-list publications, computed in
  `src/server/reader/saved-lists.ts` with a short-TTL per-reader cache) — no individual
  `site.standard.graph.subscription` records are written. Both `list` and `listSave` records are
  **mirrored into Neon** (`lists` + `list_saves` tables) by the ingester so the shell snapshot
  never blocks on PDS I/O. A repo we have never reconciled is hydrated from the archive on first
  access (`hydrateRepoForRead`); once it carries a `tracked_repos.last_seen_seq` the read-model is
  authoritative and an empty read means "no lists", not "not hydrated yet".
- **Sidebar personalization:** `app.standard-reader.sidebarPref` — a per-reader singleton (rkey
  `self`, mirrored into `sidebar_prefs`) holding collapsed groups (`collapsed`), the sort mode
  (`subscriptionSort`), the reader's manual top-level tree arrangement (`treeOrder` — list-group
  at-uris interleaved with ungrouped publication at-uris / person DIDs; supersedes the legacy
  `listOrder`-only field, kept as a fallback for readers who haven't touched the tree yet), and —
  via the **Customize sidebar** toggle in Settings — which primary nav items are hidden
  (`customizeNav` gates the `hiddenNav` id set). The customizable items are the top nav links only
  (Home, Latest, Saved for later, Collections, Discover, Search); Subscriptions and its list groups
  are never hideable. When the toggle is off, every nav item shows regardless of `hiddenNav`.
  Hidden items drop from both the desktop sidebar and the mobile bottom-nav.
- **Subscriptions tree (desktop sidebar + mobile sheet):** the sidebar's Subscriptions section is one
  drag-and-drop tree, one level deep, built directly on react-aria-components' headless
  `Tree`/`TreeItem`/`TreeItemContent` + `useDragAndDrop` — not the `design-system/tree` wrapper,
  since its level-based indent/chevron-spacer styling would change the sidebar's existing flush
  row look — rather than a separate flat list plus list-group sections. List groups and ungrouped
  publications/people are siblings at the top level; each list's own members are its children,
  rendered with the same row style regardless of nesting depth (no indent — both the group header
  row and a member row use the identical `columnGap` after the drag handle, so a nested member's
  avatar and its group's name start at the same x-position). The header's overflow menu (`⋮`)
  holds a **Sort** submenu (**Default** — the reader's manual `treeOrder` arrangement, or
  natural/stored order, untouched, and the actual default value; **Recent activity** —
  publications (`lastDocumentAt`) and people (`followedAt`) genuinely interleaved into one
  combined most-recent-first ranking; **A–Z**; **Most unread** — same interleaving, ranked by name
  / unread count, applied to both a list group's own members and the groups themselves), plus a
  **Reorder subscriptions…** toggle, **New list**, and **Collapse/Expand all**. Dragging is never
  implicitly on: **Reorder subscriptions…** is a local (unpersisted) toggle the reader must
  explicitly turn on — it relabels to **Done reordering** while active, and the overflow trigger
  itself swaps from the settings gear to a checkmark (pressing it directly exits reorder mode) —
  and it's disabled (and auto-reset off) whenever sort isn't **Default**, since an automatic sort
  computes its own arrangement and a drag wouldn't stick. Drag handles only render while reordering
  is genuinely on: react-aria-components' own per-item `allowsDragging` render prop reflects only
  whether drag hooks exist at all, not `useDragAndDrop`'s `isDisabled`, so the tree computes its
  own `dragEnabled` flag instead of trusting that prop. While reordering is on, dragging in the
  tree supports every rearrangement: reorder lists, reorder members within a list, move a member
  between two lists, move a member into or out of a list, and reorder members relative to lists at
  the top level — persisted via `treeOrder` (for top-level position) and a `setListMembers`
  mutation (full publications/users array replace, for a list's own membership/order), with a
  custom drag preview pill, a drop-target line indicator between rows, and a highlighted list row
  while it's a valid "drop into" target (`useDragAndDrop`'s `renderDragPreview` /
  `renderDropIndicator` / the `data-drop-target` attribute react-aria-components sets on the
  target `TreeItem`). Cross-kind (publication vs. person) order **within** one list isn't
  separately persisted — each kind keeps its own relative order, the same limitation
  `ListEditModal`'s member editor already has. Saved lists (owned by another reader) are read-only
  containers in the tree — only their own top-level position is draggable, not their membership.
  Mobile's `SubscriptionsSheet` drawer has the same tree, sort, and reorder capability as the
  desktop sidebar — the tree's data-building (`useSubscriptionsTree`) and rendering
  (`SubscriptionsTree`) are shared code, not a reimplementation: the desktop sidebar computes the
  tree once and passes the same `topNodes`/`groupNodes`/`dragAndDropHooks` down to the sheet, which
  mounts its own `<Tree>` from that identical data/config (react-aria's `dragAndDropHooks` is a
  stateless hook-factory bag, so it's safe for two separate `<Tree>` instances to share one), and
  `reorderMode` itself is one shared, unpersisted toggle in `AppShell` rather than a per-surface
  copy — only one of the two `<Tree>` mounts is ever visible/interactive at a given viewport width.
  The old accordion-style `Disclosure` list groups and flat publication/person rows the sheet used
  before are gone. The fully-sortable `/subscriptions` directory table is unaffected.
- **Routing:** URL-backed routes (TanStack Router) for every view — home / latest / discover /
  search / article / publication — with real back/forward navigation and shareable links.
  _(The original prototype used an in-memory view stack; the port moves to real URLs.)_
- **ATStore review prompt state:** the one-time toast dismissal lives on
  `user.atstore_review_prompt_dismissed`, so once a reader dismisses the prompt
  (or clicks Review) it stays suppressed across devices and sessions.

### OAuth scopes

Sign-in requests granular AT Proto OAuth permission scopes as `include:` references to
**permission-set lexicons** (per [atproto.com/guides/permission-sets](https://atproto.com/guides/permission-sets)).
A permission set can only reference resources under its own NSID namespace, so the design
splits each capability tier across a set we publish (`app.standard-reader.auth*`) and the
upstream `site.standard.auth*` sets (published by standard.site — see
[standard.site/docs/permissions](https://standard.site/docs/permissions/)):

| Tier                                | App-owned set (we publish)                      | site.standard set (we reference)                                 | Covers                                                                               |
| ----------------------------------- | ----------------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| **Basic** (default sign-in)         | `include:app.standard-reader.authBasicFeatures` | `include:site.standard.authSocial`                               | bookmark, read, list, listSave, labelerSubscription, graph.mute + follows + likes    |
| **Collections authoring** (upgrade) | `+ include:app.standard-reader.authCollections` | `+ include:site.standard.authFull` (kept alongside `authSocial`) | collection, collectionsPublication, publicationTheme + publication + document writes |
| **Subscribe embed**                 | —                                               | `include:site.standard.authSocial`                               | subscription write (also covers recommend)                                           |

`blob:*/*` (image upload) is requested as a granular scope alongside the basic tier — it
cannot live inside a permission set. The OAuth client metadata `scope` field declares the
union of all three tiers so any may be requested at authorize time.

**The collections tier adds `authFull`, it does not swap `authSocial` out.** `authFull` lists
all four `site.standard.*` collections and so looks like a strict superset, but a permission set
is expanded by the reader's PDS _at grant time_ and the grant keeps whatever the upstream set
said then. A collections author whose token was issued before `graph.recommend` joined
`authFull` could still write publications, documents and subscriptions while every like came
back `ScopeMissingError` — likes quietly stopped working for authors while every basic-tier
reader kept liking fine. We don't own the upstream set, so follows and likes never rest on a
single one: both tokens are requested, and both are already declared in client metadata, so
this costs no extra consent surface. A reader holding an older grant is recovered by the
existing reconnect prompt (`showReauthToast`, wired to the PDS scope rejection through the
mutation cache) — re-authorizing now asks for `authSocial` too.

**ATStore reviews** use a separate, progressive ATStore reviewer authorization flow.
That external scope is requested only from the review modal's **Create** action and is
never part of the app's default login UX. The upgrade runs through a dedicated
review-only OAuth client metadata/callback path rather than widening the default
client metadata scope. Granted scopes may come back either as `include:` sets or
expanded `repo:` tokens, so permission checks must accept both formats.

**Blocks** are granular too, and one-sided in an unusual way: _reading_ someone's blocks needs
no scope at all (`com.atproto.repo.listRecords` is public), so a reader's existing blocks are
enforced from their first page load whatever they granted. Only _writing_ one needs consent — a
granular `repo?collection=app.bsky.graph.block&collection=app.bsky.graph.listblock` scope,
requested by `upgradeToBlocking` the first time they press Block and persisted via
`user.blockingEnabled` so later logins re-request it silently. It targets Bluesky's lexicon
deliberately: a block is a portable record, and one that only worked in this app would not be a
block. See "Blocks & block lists" below.

**userinput.app feedback** takes a different approach: `app.userinput.discussion`
and `app.userinput.upvote` have no permission-set lexicons, so the default OAuth
client advertises granular `repo?collection=app.userinput.discussion` and
`repo?collection=app.userinput.upvote` scopes alongside the permission-set
tiers. The first **Create** in the feedback dialog (or **Upvote** on a card)
triggers `upgradeToUserinputFeedback`, which re-authorizes on the default
client (not a separate flavor) with both granular scopes appended to the
reader's existing base scopes. The opt-in persists on
`user.userinputFeedbackEnabled` so future logins silently re-request both —
readers only grant once.

**Progressive scope upgrade:** the collections tier is opt-in. When a reader opens
`/collections/new` or `/collections/edit/$rkey` without the collections scope, a shared
`CollectionsUpgradeGate` (`AlertDialog`) prompts them to upgrade. `auth.upgradeToCollections`
sets `user.collectionsAuthoringEnabled = true`, revokes the current OAuth session, and
re-authorizes fresh with the collections tier; the callback returns to the collections editor.

Two signals track the upgrade, with distinct roles:

- **`user.collectionsAuthoringEnabled`** (opt-in flag) — set optimistically in
  `upgradeToCollections` _before_ the re-auth completes. Persists the upgrade so subsequent
  logins silently request the collections tier automatically.
- **`account.scope`** (granted scope, snapshotted on every callback from
  `oauthSession.getTokenInfo().scope`) — the source of truth for "the reader has actually
  accepted the collections tier." `hasCollectionsScope()` in
  `src/integrations/auth/scope.ts` detects the collections tier in either the `include:` set
  form (`include:app.standard-reader.authCollections` + `include:site.standard.authFull`) or
  the PDS-expanded granular `repo?collection=...` form.

Both signals drive the **authorize flow**: on re-login the authorize handler resolves the reader's
DID (from the `did` parameter when threaded from the handle autocomplete, otherwise from the
indexed `profiles.handle` column — covers the saved-handles flow on `/login`, which only stores
`handle`) and reads both the flag and `hasCollectionsScope()` on the existing `account.scope`. If
either is true, the collections tier is requested again so the grant is preserved rather than
silently downgraded to basic. (Without the granted-scope check, a reader who previously granted
the collections tier but whose flag was never set — e.g. they granted via an earlier scope set —
would be downgraded on every re-login.)

The **UI gates** on `account.scope` only (via `hasCollectionsScope()`), not the flag:
`CollectionsUpgradeGate` blocks `/collections/new` and `/collections/edit/$rkey`, and a
`CollectionsUpgradeOverlay` on `/collections` auto-opens for readers with existing collections
but a missing/stale grant (consent revoked on the PDS, flag set but re-auth never completed).
Readers with no collections see the empty state and only hit the dialog when they click
"New series" (intent to author).

Per [OAuth Patterns](https://atproto.com/guides/oauth-patterns): BFF scope upgrades revoke +
re-auth because `prompt: consent` re-consent isn't reliable across PDS providers. See
`src/integrations/auth/scope.ts` and `src/integrations/tanstack-query/api-auth.functions.ts`.

### Data shapes (source of truth)

- **From `standard.site` lexicons** (reuse everything we can):
  - `site.standard.publication` — a publication (`url`, `name`, `description`, `icon` blob,
    `basicTheme`, `preferences.showInDiscover`, `preferences.prevNextDirection`). _In the UI we
    call these "publications"._ `prevNextDirection` is the publisher's prev/next reading
    direction: the lexicon default `"rtl"` is an ordinary reverse-chronological blog, while
    `"ltr"` declares that the publication **reads forwards from its first post** — a serial.
    See "Serial publications (books & comics)" below.
  - `site.standard.document` — an **article** (`site` → publication at-uri **or** an `https://`
    URL for a "loose document" with no publication record, `title`, `path`, `content`/`textContent`,
    `coverImage` blob = hero, `tags`, `contributors`, `publishedAt`). When `site` is an `https://`
    URL the document is "loose" — `publication_uri` is null and the author is the repo DID (e.g.
    Leaflet-hosted posts). Loose documents surface everywhere publication-bound documents do
    (feeds, Trending, tags, search, author profiles) and byline the author via `/u/$did`.
    _"Article" is the product/UI term; the record is a "document"._
  - `site.standard.graph.subscription` — a **subscription** (`publication` at-uri). These are
    standard.site subscriptions, **not** Bluesky follows. _UI term: "follow"._
  - `site.standard.graph.recommend` — a per-document endorsement (`document` at-uri); a signal
    for trending/recommendations.
  - **Author profiles are _not_ a standard.site lexicon** — a publication's author is just its
    repo DID. We backfill identity/profile data (handle, display name, avatar, banner, bio) from
    the AT Proto identity layer + Bluesky `app.bsky.actor.profile`.
  - Note: there's **no** "featured" flag or "topic" in the lexicons — both are app-derived
    (`topic` = a publication's most frequent document tag; Discover chips = top-N topics). A
    serial's **kind** (comic vs book) is app-derived the same way — the lexicon says a
    publication reads forwards, not what it is.
- **App-owned lexicons** under the `app.standard-reader` namespace (JSON in `lexicons/`):
  - `app.standard-reader.read` — an article marked read (`subject` = document at-uri).
  - `app.standard-reader.bookmark` — an article saved for later (`subject` = document at-uri +
    `createdAt`; deterministic rkey via `subjectRkey`).
  - `app.standard-reader.list` — a publication list (`name` + optional `description` + ordered
    `publications` at-uris of `site.standard.publication` records + `createdAt`; tid rkey).
  - `app.standard-reader.listSave` — another reader's list saved into this app (`list` at-uri +
    `createdAt`; deterministic rkey so save/unsave/status address one record).
  - `app.standard-reader.graph.mute` — a muted subject: a user DID **or** a
    `site.standard.publication` at-uri in one format-less `subject` string (the lexicon has no
    did-or-at-uri format; app code classifies). Presence means muted; deterministic rkey via
    `subjectRkey`. One direction, feeds + discovery only — see "Muting" below.
  - `app.standard-reader.collection` — curated magazine manifest for a
    `site.standard.document` (same rkey sidecar: editorial, colophon, ordered items).
    Editorial body, colophon, and per-item notes are stored as `at.markpub.markdown`.
    The document's `links` array includes an inverse
    `app.standard-reader.collection#documentLink` entry; both records are written
    atomically via `com.atproto.repo.applyWrites` so the URIs are known before publish.
  - `app.standard-reader.collectionsPublication` — marks a
    `site.standard.publication` as a collections series (same rkey sidecar).
    Mirrored into the read-model as `publications.collections_publication`
    (bool) so the `/collections` read path stays DB-only (the ingester
    upserts/clears it; write fns eagerly set it for read-after-write
    consistency, with a PDS backfill on cold start).
  - `app.standard-reader.publicationTheme` — Google Font names for a collections
    publication (same rkey sidecar; colors stay on `basicTheme`).

### AppView XRPC (public API)

Third-party AT clients can query the indexed read-model without running an ingester of their own. Standard Reader
serves **`app.standard-reader.*` query and procedure lexicons** at `/xrpc/...` on
`standard-reader.app`:

- **Public queries (Tier 1–2):** directory, search, feeds, URL resolution — no auth.
- **Personalized reads (Tier 3):** home feed, recommendations, reader-state queues — standard
  AT Proto auth (DPoP + `getSession`, or PDS proxy JWT); Tier 3b accepts optional `did` for
  public reader-state lookups.
- **Write procedures (Tier 4):** follow, like, read, bookmark, list CRUD — auth required; writes
  go to the user's PDS via `com.atproto.repo.*` (same path as the web app).
- **Repo records** (`read`, `bookmark`, `list`, `listSave`) remain in each reader's PDS; the
  AppView indexes them for fast queries but does not own personal state.
- **Service discovery:** `did:web:standard-reader.app` with `#standard_reader_appview` → `/xrpc`;
  `/.well-known/oauth-protected-resource` for OAuth clients.
- **Developer docs:** live API examples at [`/docs/api`](/docs/api); published lexicon schemas at [`/docs/lexicons`](/docs/lexicons).

Implementation: shared handler layer in `src/server/xrpc/handlers/`; TanStack server functions
and extension HTTP routes call the same underlying logic. `/xrpc` uses AT Proto auth only — no
HttpOnly session cookies.

**Credential shapes the AppView accepts.** `Authorization` is validated one of two ways
(`src/server/xrpc/auth.ts`); the in-app MCP server is a third, in-process path (`via: "internal"`)
that presents no credential to itself at all:

- **PDS service proxy** (`atproto-proxy: did:web:standard-reader.app#standard_reader_appview`) —
  the PDS mints a service JWT signed by the reader's repo key. Best for reads. It cannot serve
  writes: a service JWT gives the AppView the reader's identity but no credential to write to
  their repo with, so Tier 4 procedures reject it.
- **Direct token** (`Authorization: Bearer|DPoP <token>`) — the AppView forwards the token to
  `com.atproto.server.getSession` on the issuer PDS. Because it cannot forge a DPoP proof, this
  only authenticates **bearer** tokens, i.e. app-password sessions. `getSession` omits `scopes`
  for those (the token grants unrestricted repo access), which the scope check treats as
  "nothing to enforce" rather than "no scopes granted".

So a third-party CLI or agent that needs writes authenticates with an app password; a browser
app that holds its own DPoP key uses OAuth and talks to the PDS directly.

### OPDS catalog, downloads & KOReader sync

Standard Reader is also a **library** an e-reading app can browse. Three pieces, all read-only
against the same read-model the web app uses:

- **OPDS catalog (`/opds`)** — served in both dialects from one model
  (`src/lib/opds/`): OPDS 1.2 Atom by default (KOReader, Foliate, Marvin, Panels) and OPDS 2.0
  JSON on `?format=json` or an `application/opds+json` `Accept` header. The format is sticky:
  a client that entered in JSON gets JSON hrefs all the way down. Public sections are Latest,
  Trending, Publications, Topics, Collections and OpenSearch. A reader's own shelves hang off
  **`/opds/u/:did`** — Unread, Saved, Subscriptions, their publications and each of their lists —
  keyed by DID with no token, exactly like the personalised RSS feeds (`/feed/latest/:did`), and
  carrying the same block filtering.
- **Books (`/book/...`)** — EPUB 3.2 (with EPUB 2 NCX and cover fallbacks) generated on demand
  for one article, a publication, a collection, a list, a tag, or a reader's saved/unread shelf;
  CBZ with a `ComicInfo.xml` sidecar for comic issues. Bodies render through
  `@standard-reader/renderer-react` server-side, so **every** block vocabulary the app can display
  a book can carry — not just the formats with a markdown/HTML path. Images are fetched and
  embedded under per-image, per-book and concurrency caps; an image that fails keeps its remote
  URL rather than failing the book. Generation is deterministic (`src/server/books/zip.ts`), which
  is what makes `ETag`s stable and kosync hashes precomputable.
- **KOReader progress sync (`/kosync`)** — the kosync protocol (`/users/auth`,
  `/syncs/progress`), authenticated with a **derived** key: `HMAC(KOSYNC_SECRET, did)`, shown in
  Settings → E-readers. No credential table, and the key grants nothing but position sync.
  Because KOReader identifies a book by a hash of the _file_, every single-article download
  records the digests that file will have (`kosync_documents`), which is how a position reported
  by a device resolves back to an AT-URI.

**Two deliberate limits.** Only documents with a renderable body appear in the catalog
(`hasRenderableBody`): a catalog client renders a download button for every entry it sees, and a
bridged link post has nothing to put behind one. And position sync is **one-way into the app** —
`reading_progress` is updated from a device's percentage, but the app never sends a position
_out_, because KOReader's `progress` is an xpointer into that device's own rendering and there is
no honest way to synthesise one from a fraction.

Reader-facing docs live at [`/guide/e-readers`](/guide/e-readers).

### Remote MCP server (`/mcp`)

`standard-reader.app/mcp` is a [Model Context Protocol](https://modelcontextprotocol.io) server,
so any MCP client (Claude, Cursor, …) can search and read the network and act on a reader's
behalf — bookmark, like, follow, mark read, curate lists. It is a route on the web service, not a
package a user installs: they paste the URL into their client and authorize it.

- **In-process, not over HTTP to ourselves.** Tools resolve the method in the same
  `XRPC_REGISTRY` that `/xrpc` dispatches through and call its handler directly
  (`src/server/mcp/xrpc.ts`). Same handlers, same read-model context, same auth rules — one less
  network hop, and no token to mint for ourselves.
- **~50 methods → 15 tools.** Grouped by intent, not endpoint (`search`, `resolve`,
  `get_article`, `get_publication`, `get_author`, `get_feed`, `get_lists`, `get_library`,
  `get_status`, `bookmark`, `like`, `mark_read`, `follow`, `manage_list`, `whoami`). A model picks
  better from a short list of intents than a long list of endpoints. Labeler endpoints are
  deliberately excluded — moderation config belongs in settings, not a tool list.
- **Stateless transport.** `WebStandardStreamableHTTPServerTransport` with no session id and
  buffered JSON replies, built per request. Identity lives in the presented token, so any instance
  behind the load balancer can serve any request.
- **Responses are trimmed** (renderable body, search markup) unless explicitly requested, and
  AT-URI / DID arguments are validated before they reach a handler.

#### MCP OAuth (`src/server/mcp/oauth/`)

Standard Reader is its own OAuth 2.1 **authorization server for MCP clients**. It is not an AT
Protocol authorization server — the reader's PDS stays that. What it issues are tokens that let a
client act _through_ Standard Reader as a reader who already signed in here.

- **Discovery.** An unauthenticated `POST /mcp` answers `401` with
  `WWW-Authenticate: … resource_metadata="…/.well-known/oauth-protected-resource/mcp"`. That
  document (RFC 9728) points at the authorization server, whose metadata (RFC 8414) lives at
  `/.well-known/oauth-authorization-server`.
- **Registration is open** (RFC 7591, `POST /api/mcp/register`) — that is what makes "paste the
  URL into your client" work. It grants nothing on its own: every token still needs a reader to
  sign in and approve that specific client at `/mcp/authorize`.
- **PKCE `S256` is mandatory**, public and confidential clients alike; there is no implicit flow.
  Redirect URIs are exact-matched against what the client registered, and `resource` (RFC 8707)
  must name this MCP server, so a token minted for someone else's server can't be replayed here.
- **Two scopes**, shown in plain language on the consent screen: `mcp:read` (the reader's library
  and anything public) and `mcp:write` (bookmark, like, follow, read state, lists).
- **Secrets are only ever stored hashed** — client secrets, authorization codes, access and
  refresh tokens are all SHA-256 and looked up by hash. Codes are deleted as they are read and
  refresh tokens rotate, so a replay finds nothing.
- **Acting for the reader.** A validated token resolves to a `user` row; the tools then restore
  that reader's own AT Proto OAuth session (`restoreAuthenticatedClient`) and pass it to the XRPC
  handlers as `via: "internal"`. Writes go to the reader's own repo with their own grant, so the
  PDS remains the authority on what they actually permitted. If their session has lapsed, tools
  say so and point them at signing in again rather than failing opaquely.
- **Readers stay in control.** Settings → Connected apps lists every live grant — which client,
  whether it can write, when it was last used — with a Disconnect button that revokes the grant
  and every token descended from it.

### Rate limiting

Both public HTTP surfaces are throttled from one policy module
(`src/server/rate-limit-policy.ts`), so the budgets live in one place and read as a set:

- **`/xrpc`** — a coarse per-IP guard runs _before_ any work, because authenticating a request
  costs a `getSession` round trip to the issuer PDS; then a per-caller budget keyed on the
  authenticated DID (falling back to IP), with procedures an order of magnitude tighter than
  queries because each one fans out to the caller's PDS.
- **`/mcp`** — per-IP before the token lookup, then per-grant, so one connector can't spend
  another reader's budget by sharing an egress address.
- **OAuth endpoints** — token and revocation per IP; dynamic registration tightest of all, being
  unauthenticated by design and a row write per call.

Every response carries `RateLimit-*`; 429s add `Retry-After`, and both are CORS-exposed so browser
clients can pace themselves rather than discovering the ceiling by hitting it. The limiter is
in-memory per replica (`src/server/rate-limit.ts`) — with N replicas the effective ceiling is N×,
which is fine for abuse control and avoids putting a shared counter on every request.

### Labels & moderation (labelers)

Standard Reader speaks the standard AT Proto label protocol, so readers can subscribe to
**labelers** (moderation services) exactly as they would in Bluesky:

- **A labeler is just a DID, and there is one way in.** A labeler advertises
  `#atproto_labeler` in its DID document and publishes an `app.bsky.labeler.service`
  record describing its label values. That is the standard AT Protocol declaration; we resolve it on
  first sight and backfill it, after which reads are pure DB.
- **We don't run labelers.** We used to ship two (`claudeslop`, scoring AI-ish prose, and a bot
  labeler), plus an `app.standard-reader.labeler.service` descriptor record that existed only because
  a `did:web` has no repo and so cannot publish the standard declaration. All of it is gone. A
  labeler can already label any content on the network, so running our own bought nothing the
  network doesn't provide, and the custom descriptor was a deviation other clients would have had to
  learn. The one signal we actually used — an account declaring itself a bot — was already in the
  profile record we index (`labels`, a `com.atproto.label.defs#selfLabels` entry), so we read it
  there and show a small bot mark on the profile and on that account's feed rows. A labeler that
  re-published the account's own statement as a signed label was a network round trip to learn
  something we had in hand.
- **Every labeler on the network, not just ours.** The directory lists the whole network with no
  relevance filter — readers bring their moderation setup with them, so a labeler that has never
  touched a standard.site document is still theirs to see and manage. A labeler declares itself by
  publishing one `app.bsky.labeler.service` record, so the complete set is "every repo holding a
  record in that collection", which relays answer via `com.atproto.sync.listReposByCollection`
  (~537 repos, ~460 of which still resolve to a live service). A timer in the ingest worker scans
  for those, resolves the ones we don't hold, and upserts them, so the directory read stays a plain
  DB query. That index is **not** authoritative — it only covers repos its relay carries, and real
  labelers are missing from it — so discovery is additive: it seeds the directory in bulk while
  subscribing or looking a labeler up still backfills on demand. Subscribe and unsubscribe live on
  the directory cards, and a reader's own labelers sort to the top.
- **Listing the network is not polling the network.** Being in the directory does not mean we ask a
  labeler for labels; that is driven by subscriptions. The label sync runs every two minutes, so
  scoping it to the whole table would mean hundreds of requests per minute to other operators'
  label servers for labels nobody here asked to see. It covers labelers with at least one live
  subscription, plus our own.
- **Hundreds of rows means server-side search.** Those labelers declare ~15k label values between
  them — over 3 MB of definition JSON — so the directory pages in SQL and a card is sent only the
  couple of label names it renders plus a total. Search (name, handle, description, DID, and
  declared label identifiers) runs in Postgres, debounced from the client; one page is ~13 kB.
- **Handles, not DIDs.** A card shows `@handle`, resolved from the DID document's `alsoKnownAs` and
  stored alongside the row. did:web labelers — ours — declare no `alsoKnownAs`, but for them the
  DID _is_ the host, so it's derived at render. The DID remains the fallback so the identifier is
  never lost.
- **Your Bluesky moderation comes with you.** Bluesky keeps subscribed labelers in account
  preferences rather than repo records, so we read `app.bsky.actor.getPreferences` and recreate
  their setup here — labelers plus each label's visibility. They do nothing; they log in and it's
  already there. The read is **one-way**: we never call `putPreferences`, because it replaces the
  whole preferences blob and a partial-scope read-modify-write would silently drop settings we
  couldn't see. So unsubscribing in Standard Reader is local and never edits anyone's Bluesky
  moderation, and the port runs exactly once so those local choices are never overwritten.
- **Porting never blocks a login.** Each ported labeler costs a DID-document fetch, two repo reads
  and a PDS write, which put tens of seconds on the sign-in path when it ran inline in the OAuth
  callback. The import is scheduled fire-and-forget instead — kicked off by the callback and
  re-triggered by the signed-in shell read, so a reader whose import hasn't finished (or whose
  session predates the preferences scope) still gets it without another login. Nothing a reader
  waits on ever awaits a labeler backfill.
- **Muting is per-app.** Porting someone's Bluesky setup wholesale means importing labelers they
  may want _there_ but not _here_ — a vanity or novelty labeler is fun on a feed and noise in a
  reader. So a subscription can be muted (`enabled: false`) rather than dropped: the subscription
  and its per-label preferences stay exactly as they are, and only label resolution skips it, so
  unmuting restores what they had instead of starting from defaults. Absent means enabled, so no
  existing subscription is affected. It reads as a **switch** labelled "Muted" — a switch names the
  state it shows, where a button would name an action.
- **Subscribing writes real preferences.** A new subscription stores an explicit visibility for every
  label the labeler declares, defaulting to `warn`. Storing nothing and falling back at render time
  meant the UI showed preferences that existed nowhere in the reader's repo, and let a labeler
  change how an existing subscription behaved just by editing its own `defaultSetting`. `warn` is
  the reversible middle: `hide` would make documents vanish with no explanation, and `ignore` would
  make a fresh subscription look broken. The Bluesky import obeys the same rule, so a ported labeler
  and a hand-subscribed one differ only where Bluesky actually recorded a choice.
- **Preference changes are optimistic.** Each one is a PDS write, so the control moves immediately
  and the write's response is the authoritative state — nothing is refetched. Only document label
  treatment is invalidated, because a visibility preference changes neither the labeler nor its place
  in the directory. Waiting on the round trip and refetching around it made the page feel frozen for
  about a second per click.
- **Labels apply to documents _or_ to accounts.** Ours score prose, so they label documents;
  labelers on the wider network label accounts (pub-search's `bulk-generated` marks a publisher
  whose documents are generated from a data source, not composed by an author). Both subject kinds
  are stored in `document_labels` and resolved together: a card is matched against its own URI
  _and_ its author's DID, so an account label badges every one of that account's rows, shows on the
  author and publication headers, and honors a reader's `hide` pref across the feeds.
- **Subscriptions are repo records** (`app.standard-reader.labeler.subscription`, V2; legacy
  `app.standard-reader.labelerSubscription` — nested under the `labeler` NSID group so a single
  `_lexicon.labeler.standard-reader.app` DNS record covers `labeler.defs`, `labeler.service`, and
  `labeler.subscription`). Deterministic rkey per labeler; lives in the reader's own PDS — owned by
  them, mirrored into the read-model. New writes target V2; reads accept both until per-reader
  migration completes (the lazy migration on the labeler write path rewrites old records). Each
  record also carries per-label visibility prefs (`ignore` / `warn`=blur / `hide`).
- **Reading labels** uses `com.atproto.label.queryLabels` against each subscribed labeler; the
  reader sees a badge + content warning on labeled documents per their prefs. Settings →
  Labelers manages subscriptions and per-label toggles, and lists a labeler's labeled documents.
- **Labels are verified on receipt**, per the [label spec](https://atproto.com/specs/label). The
  periodic sync checks each label's `sig` against the signing key the labeler publishes as
  `#atproto_label` in its DID document, and only verified labels reach the read-model — so every
  request path serves labels we have already authenticated. A mismatch triggers one DID
  re-resolution (the key-rotation case) before the label is dropped.
- **claudeslop** is our example labeler: a standalone service (`services/claudeslop/`) that
  consumes Jetstream, scores documents for AI-written prose, signs labels, and serves
  `queryLabels` + `subscribeLabels` — a minimal reference implementation of the labeler API.
- **Web push notifications** are the one piece of personal state that is **app-owned, not
  repo-owned** — a deliberate exception to the rule at the top of this section. A reader turns on
  a bell from a publication or author page and gets a notification when that source publishes.
  Three tables carry it (`src/db/schema/push.ts`), none of them mirroring a record:
  `push_devices` holds a browser's push endpoint and encryption keys, which are per-browser
  secrets — anyone holding them can push to that browser — and so must never land in a public
  repo. `push_topics` (the per-source opt-in) _could_ have been a record like `sidebarPref`, but a
  new record collection means an expanded OAuth write scope, which would put every existing
  session through the "reconnect your account" flow before the bell worked at all; if the opt-in
  ever needs to be portable, a record + mirror can be layered on the same table.
  `document_push_queue` is the send outbox. **Notifications are independent of subscribing** —
  the bell doesn't change your feed and doesn't require a subscription.

### Blocks & block lists

A reader's blocks follow them here, in both directions, with no setup and no import step.

- **A block is a record, not a setting.** `app.bsky.graph.block` already lives in the blocker's
  repo and every AT Protocol app that honours a block reads that same record. So there is no
  `app.standard-reader.block` and there never should be: we mirror Bluesky's lexicon, and blocking
  from here writes the record the rest of the network already reads. Block someone in Standard
  Reader and they are blocked on Bluesky too, and wherever the reader goes next. This is the
  opposite call from labeler subscriptions, and for a concrete reason — Bluesky keeps _those_ in a
  preferences blob with no per-key write, which is why they had to be ported into records of our
  own.
- **Honouring a block costs no OAuth scope.** `com.atproto.repo.listRecords` is public, so the
  reader's existing blocks are read straight from their PDS and enforced from their first page
  load. Only _writing_ a block needs consent (`BSKY_BLOCK_WRITE_SCOPE`, persisted via
  `user.blockingEnabled`), and it is requested the first time they press Block rather than on
  sign-in — a reader who never blocks from here never sees the prompt, and one who signed in before
  the feature existed still has every block they made elsewhere enforced.
- **Four ways to be blocked, all equal in effect.** The reader blocks someone; someone blocks the
  reader; the account is on a moderation list the reader blocks (`app.bsky.graph.listblock` +
  `listitem`); or the account blocks a list the reader is _on_ (Bluesky's `blockedByList`). All
  four hide content, which is what makes a block feel like a block rather than a mute.
- **Blocks can't ride the stream.** We index by collection, and the block collections are not ours to subscribe to; a block against
  one of our readers can be written by any repo on the network. So blocks are pulled **per reader,
  on a cadence** (`server/blocks/sync.server.ts`): their own records from their PDS, incoming
  blocks from Constellation's backlink index, and list membership from the public AppView. The
  sweep is scheduled from the OAuth callback and the signed-in shell read, TTL-guarded so a page
  load between sweeps costs nothing, and forced inline right after a block/unblock write so the
  change takes effect on the very next page.
- **Outgoing replaces; incoming replaces only when the sweep was complete.** The reader's own
  records are authoritative, so a sweep soft-deletes the ones that are gone. Blocks _against_ them
  come from a best-effort index, so the delete is gated on the sweep having read every page: a
  truncated or failed sweep adds but never removes, because it must not read as "nobody blocks you
  any more". It does have to remove eventually, though — the blocker is usually not a reader here,
  so nothing else would ever retire the row, and an unblock they made on Bluesky would otherwise
  hide that account from the reader permanently.
- **Enforced in SQL where a page paginates, in JS where it doesn't.** Feeds, search, directories and
  archives filter with a `NOT EXISTS` predicate (`notBlockedByViewer`) so a block never shortens a
  page or strands results behind an offset; rails, profile tabs and third-party discussion
  (Bluesky, Margin, Semble, pckt, Leaflet) post-filter, where a shorter list is fine. Both check the
  **author and the publication owner** — a guest post in a blocked owner's publication carries that
  owner in its byline. Every helper is bounded by the DIDs a page is about to render, never by the
  reader's block set — a reader on a 40k-member blocklist has to stay an index probe.
- **The SQL predicate is opt-in per reader, not per request.** `notBlockedByViewer` is three
  correlated `NOT EXISTS` per candidate row, and on the follow feed it lands inside the per-source
  laterals whose whole job is an indexed top-k scan — the exact shape that caused the 1651ms
  corpus-walk regression documented in `reader/queries.ts`. So the only supported way to reach it is
  `blockFilterDid`, which answers "does this reader block anybody" from an in-process cache and
  returns `undefined` for the overwhelming majority who don't, keeping the predicate out of the
  query entirely. `queries.explain.test.ts` (`pnpm perf:explain`) asserts the filtered plan still
  rides the per-source composite indexes.
- **A sweep never happens on a request anyone waits for.** A full sweep is dozens to hundreds of
  round trips against Constellation and the AppView. Blocking a list awaits only the two bounded
  reads the reader is actually waiting on (their own `listblock` records, and that list's
  membership) and schedules the rest; Settings → Refresh starts a sweep and says so rather than
  holding the request open. Sweeps are deduped per reader process-wide, so a doubled press joins the
  run already in flight.
- **Blocked pages explain themselves, without a frame of the blocked page first.** A blocked
  profile, publication or article renders the block rather than an empty page or a bare "not found":
  which direction it runs, and an Unblock control only when the block is the reader's own to undo.
  The block state rides on the same query as the content it withholds (`getPublicationHeader`,
  `getAuthorProfile`, `getAuthorSummary`) — resolving it in a second client query would paint the
  blocked account's name and avatar and then take them away. Mention hovercards read the same
  queries, so an inline chip can't summarise someone the profile page withholds. The article body is
  withheld outright: the reason is a separate, opt-in read that only the not-found state asks for,
  so nothing about a blocked document (not even its title) crosses the wire, and a signed-out
  reader — most of that page's traffic — pays nothing for it.
- **A block outranks an opt-in the reader made earlier.** The weekly digest and push notifications
  are filtered too. Both arrive uninvited: an emailed article stays in the inbox and a notification
  lands on a lock screen, so "I asked for this source" made before the block does not survive it.
  Per-reader RSS (`/feed/latest/$did`, `/feed/l/$did/$rkey`) is filtered for the same reason — a
  reader who subscribed in an RSS client can't just not look.
- **Big blocklists are mirrored partially, and say so.** The largest public lists run to six
  figures; past the mirror cap a list is stored truncated and flagged, because silently
  under-enforcing a blocklist is worse than admitting the limit.
- **Enforcement is the reader's to turn off.** Settings → Moderation → "Hide blocked accounts"
  (`user.respect_blocks`, `null` = on) stops blocks hiding anything here, in all four directions —
  a signed-out visitor already sees every one of those accounts, so the switch only brings a
  signed-in reader level with that. It changes nothing on the network: the records stay in their
  repo, still apply on Bluesky, and still list and unblock in Settings → Blocked accounts, which
  says up top that they aren't being enforced. It lands in one place — `readerHasBlocks`, the
  cached guard every other block helper and the feed predicate already sit behind, answers "no"
  for an opted-out reader in the same round trip — so no surface has to know the setting exists.
  Push fan-out is the one path that probes the block tables directly and checks the column itself.
- **Per-account exemptions: the allowlist.** A reader can keep someone blocked on Bluesky and still
  read their writing here. "Show here anyway" on any blocked page, or Settings → Blocked accounts →
  "Shown despite blocks" (by handle or DID), adds the account to `block_allowlist` (migration
  `0051`). An allowlisted account is exempt in **all four directions** for that reader — their own
  block, a list's, or one made against them — the same reach as the global switch above, one
  account at a time. It lands in the two SQL shapes every surface already goes through:
  `blockEdgeSql` drops allowlisted accounts from the edge set (so every post-filter, notice and the
  digest see no block), and `notBlockedByViewer` gains an `or exists(allowlist)` tail that is only
  probed for a row that is actually blocked. Author and publication owner are exempted separately,
  so allowlisting a guest author does not unhide a blocked owner's publication. Push fan-out works
  in (recipient, subject) pairs and subtracts exempt pairs itself. A profile shown despite a block
  offers "Hide again" in place of Block, which would only write a duplicate record.
  - **App-local, deliberately not a record.** Mutes are a public repo record and that's a fair
    trade for them; an exemption isn't. "I blocked this person but I still read them" is a
    statement about attention nobody opts into broadcasting (the `reading_progress` reasoning), and
    aimed at someone who blocked _you_ it would publish "I'm reading you anyway" to the very person
    who asked not to be. It is also meaningless to any other app — it only overrides how Standard
    Reader enforces blocks, like its sibling `user.respect_blocks`. So: no lexicon, no ingest
    handler, no OAuth scope, no backfill, and the list is visible only to its owner. The trade is
    portability: the allowlist doesn't follow the reader to another client, which is correct for a
    per-app viewing preference.
- **Settings → Blocked accounts** pages through the reader's own blocks and lists their subscribed
  block lists, saying in words when a list is larger than we mirror. It only offers Unblock for
  blocks they made: someone else's decision is not theirs to undo, and a button that pretended
  otherwise would be a lie.
- **Blocking is confirmed; failing to block is said out loud.** The overflow-menu item opens a
  confirmation first — it writes a public record to the reader's repo that the whole network
  honours, and the menu offers no way back because the profile it sits on becomes a notice. Every
  block mutation reports failure with a toast; silently doing nothing is indistinguishable from
  having worked.
- **A hidden reply is explained, not just missing.** The Discussion badge is the cached, unfiltered
  count (a per-reader count would need a per-reader cache), so the section reports how many replies
  the reader's blocks removed instead of showing "No discussion yet" under a badge reading 6.

### Muting

The lighter-weight "stop showing me this": a reader mutes a **publication** or a **user**, and the
muted subject disappears from their feeds and discovery — quietly, one-directionally, and
reversibly.

- **Muting vs blocking.** A block is a portable Bluesky record, bidirectional, and absolute — it
  hides pages, discussion, everything, in both directions. A mute is an **app-local visibility
  record** (`app.standard-reader.graph.mute` in the muter's repo), one direction only, and scoped:
  muted content vanishes from home, latest, discover, trending, tag, search and the recommendation
  rails, but **direct navigation still works and subscriptions stay intact**. Nobody is notified,
  nothing is hidden from the muted side. (Note the record itself is public in the reader's repo,
  unlike Bluesky's server-side private mutes — the _effect_ is private, the record is not.)
- **One record, two subject kinds.** `subject` is a format-less string holding either a user DID or
  a publication at-uri (the lexicon has no did-or-at-uri format; ingest classifies into
  discriminated `subject_did` / `subject_uri` columns). Muting a **user** hides everything they
  touch: documents they authored, documents from publications they own, and their recommends
  (removed by dropping the muted DID from the follow-feed's source sets, which also keeps badge
  counts honest). Muting a **publication** hides its documents and the publication card itself from
  discovery.
- **Rides the firehose, unlike blocks.** The record lives in the reader's own repo — a repo we
  already track — so the tap/Jetstream stream mirrors it into the `mutes` table (migration `0039`)
  with no per-reader sweep. Writes eagerly mirror the row (`subjectRkey` addressing) so the mute
  takes effect on the next page; repo-sync repairs cover the cold-start/backfill path.
- **Enforced like blocks, gated like blocks.** SQL `NOT (EXISTS …)` (`notMutedByViewer` in
  `server/mutes/mutes.ts`) on paginated feeds — author DID, publication-owner DID, and a
  publication-URI branch blocks don't have — and JS post-filters (`filterMutedCards`) on rails.
  Reached only through `muteFilterDid`, the same has-any gate + in-process cache pattern as
  `blockFilterDid`, so readers who mute nothing pay nothing. `queries.explain.test.ts` asserts the
  filtered plan keeps its index scans.
- **Scope rides the basic tier.** The collection is in the republished `authBasicFeatures`
  permission set, so fresh logins can write mutes with no upgrade. Sessions from before the
  republish may hold a frozen expansion; the write path maps a PDS scope rejection to a
  `needs-mute-scope` re-auth (`upgradeToMuting` — plain basic scope, no flag, no new consent tier).
- **UI**: Mute/Unmute in the author and publication overflow menus (next to Block; mute confirms,
  unmute is immediate), and **Settings → Muted** lists both kinds with unmute — every row still
  links to the page it hides, because muting never takes those pages away.
- **A muted page says so.** Because muting leaves the profile readable, a muted author or
  publication page would otherwise look identical to an unmuted one. A "Muted" pill renders on the
  header in the same visual register as a labeler label (`MutedPill`, next to `AccountLabels`) —
  it's the reader's own statement about the account — with a hover card explaining the scope and
  carrying the Unmute action and a link to Settings → Muted.

#### Muted words

A reader can also mute **words and phrases** (Settings → Muted → Muted words). A muted word hides
an article whose **title or description** contains it and a publication whose **name or
description** does — never matched against the article body, so a passing mention doesn't hide a
piece that isn't _about_ the word.

- **Matching** (`lib/muted-words.ts`): case-insensitive, NFKC-normalized, **whole-word** —
  `president` hides "Ranking every president" but not "presidential". A phrase (`white house`)
  matches across any whitespace; a trailing `*` (`elect*`) makes a prefix match, the one-entry
  answer to plurals. Scripts written without spaces (CJK, Thai, …) fall back to substring matching
  at those edges, since a word boundary would never fire there.
- **Private, unlike graph.mute.** Words live in an app-private `muted_words` table (migration
  `0052`), keyed by DID — never a repo record. A muted account is a statement about someone else; a
  muted-word list is a statement about the reader, and Bluesky keeps its muted words private for
  the same reason. The trade (as with `reading_progress`) is that the list follows the reader
  across devices but not to another client. No PDS write, so no scope upgrade.
- **Same plumbing as subject mutes.** The `muteFilterDid` gate now opens for a reader with muted
  words too (the cached mute state carries the word list in the same single round trip), and
  `notMutedByViewer` gains a word branch over the row's own text columns. Every surface subject
  mutes already reach — home, latest, trending, tag, topics, search, discover rails and directory,
  weekly picks, XRPC feeds — filters words with no per-surface code, and **list feeds** now apply
  both kinds of mute (a list feed is a follow feed over curated sources).
- **Cost model.** The reader's patterns are folded into one alternation by an _uncorrelated_ scalar
  subquery — an InitPlan that runs once per query (verified `loops=1` inside the follow feed's
  per-source laterals) — leaving a plain `~*` filter on columns each row already carries, over
  `concat_ws(U+001F, title, description)` so it is one regex evaluation a row. Postgres evaluates
  it at roughly **0.5µs per row per word**: invisible on the follow and latest feeds (a few
  thousand rows), noticeable on Trending's ~22k-row window with a long list. Hence the **50-word
  cap**. Rails post-filter in JS from the cached list at no extra round trip.

**Semantic filtering — not built yet.** The request behind muted words also asked for a filter
that understands _meaning_ ("president" only when it's about politics). Assessed and deferred: no
document embeddings exist on `main` (the pgvector/EmbeddingGemma search spike never landed, and its
~2.7 docs/s body-embedding backfill doesn't scale to the corpus). The plan, cheapest first:

1. **Topic mutes** — mute one of the auto-derived topics (`topics` / `topic_tags`), hiding
   documents whose normalized tags fall in that cluster via the existing GIN-served
   `immutable_normalized_tags(tags) && <array>` match. Reuses the tag-embedding clusters, so it's
   "semantic" at the tag level with no new model; misses untagged documents.
2. **Title + description embeddings** in a side table (the `document_languages` pattern), computed
   at ingest with the small symmetric model the topic sweep already ships (`all-MiniLM-L6-v2`,
   384-dim) and backfilled only over the feed horizon (~30 days), not the whole corpus. Short
   inputs make this orders of magnitude cheaper than the body embeddings the search spike stalled
   on.
3. **Per-reader muted-topic vectors** — embed each muted phrase once; hide rows whose cosine
   distance clears a calibrated threshold (a per-row `<=>` on the already-fetched candidate, no ANN
   index needed). Because a semantic false positive silently hides something unrelated, this needs
   a "N hidden — show them" affordance before it ships.

---

## 6. Data & backend architecture

```
AT Proto network (standard.site publications, profiles, follows)
        │
        ▼
   Jetstream v2  ──archive replay ▸ live tail──▶ ingest worker ──▶  Neon Postgres (read-model / cache)
                                                      │  Drizzle ORM
                                                      ▼
                              TanStack Start server functions
                                                      │
                                                      ▼
                                   React UI (hip-ui + StyleX)
   user writes (follow / like / readState) ──▶ user's AT Proto repo
                                                      └─▶ cache updated optimistically
```

- **Ingestion:** one **Jetstream v2** subscription (`@bsky/jetstream`; see
  `#/server/ingest/jetstream-channel`) is the single ingestion path for both backfill and live
  sync. It subscribes by **collection across the whole network** —
  `site.standard.*`, `app.standard-reader.*`, `site.mochott.article` — replays Jetstream's sealed
  archive from the cursor in `ingest_state`, then cuts over to the live tail through one iterator.
  The product app server does not process the firehose.
- **A read path never hard-depends on the archive.** When the read-model comes up empty for a
  reader's own records the shell hydrates the repo through `hydrateRepoForRead`
  (`#/server/ingest/archive-replay`), which is deliberately weaker than the raw fold in two ways:
  it skips repos that already carry a `last_seen_seq` watermark, and it resolves rather than
  throws when Jetstream is unreachable. Both come from an outage — most readers own no sidebar
  lists, so awaiting the raw fold re-planned ~97% of readers' repos on every shell load, and one
  503 from the planner rejected `loadShellSnapshot` and every signed-in surface with it. An
  unreachable archive degrades a sidebar; it must never sign a reader out of the product.
- **Silence is a failure mode, and the channel treats it as one.** `@bsky/jetstream` defaults its
  download retry policy to `maxAttempts: Infinity` with no `onRetry` hook, so an archive endpoint
  that keeps failing is retried forever from inside the iterator: no batch, no event, no error —
  just a heartbeat reporting `idleMs=-1`, which is exactly what an idle network looks like.
  Production ingested nothing for 22 hours that way. Both Jetstream clients now pass a bounded
  `retry` with an `onRetry` that logs (`ingest.jetstreamRetry`, `ingest.archiveDownloadRetry`), and
  the channel runs a stall watchdog on the heartbeat: a **cold start** that yields no batch in five
  minutes is unambiguously wedged (we always resume from a cursor behind the sealed tip, so the
  archive phase has a backlog to page), while a **running** channel gets an hour, because on the
  live tail a multi-minute lull is normal for a filter this narrow. Tripping it exits the process —
  `process.exitCode` alone never lands, since the worker's HTTP listener keeps the event loop
  alive — and Railway restarts at the stored cursor.
- **Archive fetch concurrency is a process-wide budget, not a per-fold one.** `blockConcurrency`
  bounds in-flight downloads inside a single snapshot iterator, which is not the number that
  matters when several folds run at once: the reconcile sweep repairs eight repos concurrently, so
  it was 8 × 16 = 128 requests deep against an endpoint that 429s nearly everything past 64.
  Jetstream rate-limited us accordingly — `ingest.repoReconcile` logged
  `Upstream server responded with a 429 error` across thousands of repos, single-repo folds that
  should cost 200ms took two minutes, and two thirds of the tracked fleet ended up parked in
  reconcile backoff. `JETSTREAM_FOLD_CONCURRENCY` (default 2) gates concurrent folds in
  `archive-replay.ts` so `folds × blockConcurrency` lands on the documented 32 shoulder; move the
  two together, never one alone. `ingest.archiveReplay` reports `waitMs` alongside `ms` so a
  saturated sweep is visible as queueing rather than as slowness.
- **There is no repo-tracking boundary any more.** This is the load-bearing difference from the
  `tap` era it replaced. tap only streamed repos we had registered with it, so coverage was
  something we had to _construct_: a signal collection to discover publishers, a second instance
  signalled on `site.standard.document` for "loose documents", a third for bridged repos, and
  `ensureTracked` threaded through two dozen call sites to expand the set along the graph as
  contributors, subscribers and readers were discovered. A collection filter has no such edge — a
  repo's records arrive whether or not we have ever heard of it, including repos the graph would
  never have reached. `tracked_repos` survives as an _inventory_ (whose profile to refresh, whose
  repo to reconcile), not as a gate.
- **What the swap deleted.** The tap admin API and `/repos/add` registration; the per-event ack
  path (and with it the ack deadlock that once froze delivery at 223 events, the ack timeout, and
  `patches/@atproto__tap@0.3.0.patch`); the three lanes and their per-lane in-flight budgets; the
  `TAP_RETRY_TIMEOUT` redelivery storms that made backpressure indistinguishable from failure; and
  the bridge-lane routing. Jetstream's cursor is a plain seq the consumer stores itself, so
  backpressure is just… reading slower.
- **Records without a `$type` are kept.** The SDK's typed decode runs every record through
  `parseRawRecord`, which throws on anything that is not a `$type`'d map, and skips the event.
  About **0.05%** of `standard.site` records on the network are shaped like that, and they are not
  junk — live publications and documents among them. Our handlers dispatch on the commit's
  `collection` and never read `$type`, so the channel consumes `raw: true` and decodes the archived
  DAG-CBOR itself (`#/server/ingest/jetstream-event`). tap lost the same records for the same
  reason, via `lexParse`; this is a repair, not just a port.
- **Profiles and handles are pulled, not streamed.** `app.bsky.actor.profile` network-wide is tens
  of millions of records for the ~15k actors we display, and Jetstream's DID filter caps at 10,000
  — fewer than we track, so we cannot ask for exactly our set. `#/server/ingest/profile-refresh`
  fetches each actor's profile record and re-resolves their handle on a round-robin ordered by
  `profiles.profile_fetched_at`. The trade is freshness for volume: a display-name edit lands on
  the next sweep, while everything that decides _what_ a reader sees still streams live.
  The sweep's window bounds staleness for the whole mirror (6 hours at ~16k profiles, well inside
  its 200-per-minute batch), and `revalidateProfile` buys most of that back where it is noticed:
  rendering a profile refreshes that one row out of band, and signing in forces the reader's own.
  Both are fire-and-forget and deduped per DID — the render still serves the mirrored row, and the
  next one is current. **The signed-in reader's name and avatar come from the same `profiles` row
  as everyone else's**; `user.name` / `user.image` are a sign-in–time fallback, not a second
  source of truth, which is what used to let the sidebar and a reader's own profile page disagree
  about who they were.
- **Bridged repos.** [Bridgy Fed](https://fed.brid.gy) mirrors the wider web into AT Proto:
  `*.web.brid.gy` is a site Bridgy discovered (tens of thousands of them, thousands of posts each,
  no publisher intent), and `*.ap.brid.gy` is an ActivityPub blog whose author chose to bridge.
  The web bridge is the overwhelming majority of what we index — **~93% of document rows** — which
  is why it needed its own tap instance and its own in-flight budget before. Under a collection
  subscription there is no queue to protect and no lane to assign, so that machinery is gone; what
  remains is the display-side exclusion, `WEB_BRIDGE_HANDLE_PATTERN`
  (`#/lib/atproto/bridged-repo`), which keeps the bulk bridge out of every feed, directory and
  topic derivation while still indexing it.
- **The read-model repairs itself against the PDS.** A stream cursor can advance past a commit whose
  record never reaches us — no error, no dead letter, and "no events" is indistinguishable from "no
  changes" from the read-model's side. So the reconcile sweep no longer trusts the stream: for
  every tracked repo it compares `com.atproto.sync.getLatestCommit` against
  `tracked_repos.last_seen_rev` and re-applies anything missing (`repairRepoIfAdvanced` in
  `#/server/ingest/repo-sync`). Two gates keep it affordable — an unchanged head costs one request
  and stops, and only records whose CID differs from the mirrored row are written. Repaired records
  replay through `handleRecord`, the same dispatcher the live stream feeds, so a repaired row and a live one
  are written by identical code. The sweep covers **every** tracked repo, not just publishers:
  restricting it to `publication`/`document` is what once left readers' reads and subscriptions
  with no safety net at all. **Bulk web-bridge mirrors are the exception**, and they get their own
  far slower lap: the sweep's affordability rests on the rev gate ("a quiet repo costs one
  request"), and `*.web.brid.gy` repos are never quiet — Bridgy rewrites them continuously, so the
  gate opens on nearly every visit and each one re-applies a whole repo. At a third of the fleet
  that was ~72k document rows an hour, more than everything else combined, against
  the same Neon pool live edits use. `reconcilePublisherReposBatch` now selects them as a small
  quota beside the batch rather than a share of it (`WEB_BRIDGE_BATCH_SHARE`), and
  `countReconcilableRepos` excludes them so the derived batch sizes the lap for repos someone
  actually asked for. `*.ap.brid.gy` stays in the main lane — those authors chose to bridge.
- **Read-model:** **Neon Postgres** in dev/prod (a local Postgres for testing — the DB client in
  `src/db/index.ts` picks the driver from the connection string), managed with **Drizzle**
  (`src/db/schema/`), powers feeds, the
  directory, search (GIN `tsvector`), recommendations, and trending. Derived aggregates
  (`publication_stats`, `publication_cosubscriptions`, `publications.topic`,
  `publications.serial_kind`, `discover_topic_counts`, `network_stats`) are recomputed on a
  schedule. It is a cache — never the source of truth.
  - **Network-wide aggregates never run on the request path.** A count over the whole corpus is
    an unbounded scan no index can serve, and at ~1.4M documents / 2.2GB it also evicts the
    buffer cache the feed queries depend on. `discover_topic_counts` (Discover tag chips) and
    `network_stats` (the Latest "All" badge) exist so those reads are single-row lookups; the
    sweep already walks these tables, so maintaining them is near-free marginal work. Add a
    scalar here rather than counting live.
- **Writes:** user actions (follow, like, read state) are written as records to the user's repo
  and reflected back into the cache.

### Discovery engine (network-powered)

Recommendations and trending are computed from the indexed social/subscription graph, not
hand-tuned lists:

- **Recommended for you** — collaborative filtering over the follow graph: people who follow the
  pubs _you_ follow also follow these. Subscribing to a publication is a strong taste signal for
  similar publications.
- **Followed by people you follow** — direct social-graph query across your follows' follows.
- **Trending publications / Trending articles** — precomputed on the recompute cron and cached on
  rows (`publication_stats.trending_score`, `documents.trending_score`). Signals: distinct
  in-app recommends (self-recommends excluded), subscriptions, new documents, Constellation Bluesky
  backlink counts + velocity, half-life freshness/decay, and z-score normalization. Articles must be
  published within the last **4 days**, meet a minimum distinct-recommender floor, and pass
  per-publication + per-author diversity caps at read time. Rail reads are cheap indexed queries
  only — no scoring per request. The full Trending page (Latest → Trending, OPDS, `scope=page`) is
  the longer list: two per author and per publication, and a floor of **one** recommender who isn't the author. It
  is never padded with unrecommended posts — a short page is the right answer on a quiet day, and
  padding by recency hands the page to whoever publishes most often, spam included.
- **No adult content on Trending, Latest or signed out** — Trending (articles, publications and the
  weekly thread) and network-wide Latest (the "All" tab, home's "All" scope and their API feeds)
  leave it out for everyone; the signed-out app and the public OPDS catalog leave it out
  everywhere they list things, search and topics included. Topic pages leave it out for everyone
  too, because they are shared. Signed-in search, tags and Discover, a reader's own subscriptions
  and direct links are untouched, and nothing is unpublished. Detection is ours (`src/lib/adult-content.ts`), because the account that
  prompted it carried no Bluesky label at all: `recomputeAdultPublishers` hourly flags accounts
  whose recent posts are largely explicit and publications that call themselves 18+ / NSFW, into
  `adult_publishers`, and explicit titles are filtered at read time to cover the hour before that.
  A `manual` row overrules the sweep either way (`adult = false` to clear a wrong guess).
- **No spam accounts on anything network-wide, signed in or out** — standard.site became a place to
  plant backlinks: in December 2026 about one active native account in six was an advert (exam dumps,
  local-service pages, casino bonuses, followers for sale), and not one of them had ever been
  recommended by somebody else. `recomputePublisherSpam` (`src/server/ingest/recompute-spam.ts`)
  asks a classifier about each account's latest posts, hourly for new ones and fortnightly after
  that, and records the verdict in `publisher_spam`; the question and thresholds are in
  `src/server/spam/judge.ts`. A flagged account is left out of Latest, Trending, Discover, search,
  tags, topics, related articles and the digest. It is **not** unpublished: subscriptions, direct
  links and a lookup by address still work. An account with three subscribers is never flagged, an
  unjudged one is shown, and a `manual` row overrules the classifier either way. This is a filter
  rather than a requirement that publications verify themselves: verification proves someone
  controls a domain, which spammers do too, and most real writers haven't set it up.
- **One account can't fill a signed-out feed** — home and Latest show a signed-out visitor at most
  two of an author's posts per six hours. Someone with no account can't unfollow or mute their way
  out of a flood. Signed-in Latest stays strictly chronological.
- **Cold start (no follows yet)** — fall back to high-readership publications
  _outside_ the current trending set so Recommended stays distinct from Trending.
- **No bulk web-bridge mirrors in Recommended** — Discover's Recommended rail (signed-in _and_
  cold start) excludes `*.web.brid.gy` publications. Those sites were discovered and mirrored by
  Bridgy Fed, not published here on purpose, and they are a quarter of the discover-eligible
  corpus — recommending them reads as noise. A reader who chose "Show all" still doesn't get them
  recommended, but reaches them in the directory, search and trending. Filtered in SQL, so the rail still
  fills to its limit.
- **Mirrored websites are hidden unless a reader asks for them** — an account setting
  (`user.exclude_web_bridge`, default on since December 2026; `src/lib/exclude-web-bridge.ts`) that drops
  `*.web.brid.gy` from _every_ network-wide surface: Latest "All" and its badge counts, the home
  network/trending feeds, Discover's directory and rails, search, tag pages, related articles, and
  the weekly digest's network section. It is deliberately **not** applied to anything the reader
  chose — their subscriptions feed, a publication page they opened, a handle or URL they searched
  for by name — and never to `*.ap.brid.gy`. The mirrors are ~86% of documents and ~35% of
  publications, so the filtered Latest "All" badge gets its own precomputed `network_stats` scalar
  (`network_document_count_no_web_bridge`) rather than a live count, and the tag feed switches to a
  tag-first query shape (`selectTagArticleUris`) that the survival rate can't blow up.
- **Signed out, no bridged accounts at all** — a request with no reader session hides **every**
  `*.brid.gy` repo, the opt-in ActivityPub bridge included, across the same network-wide surfaces.
  Signed out there is nothing of the reader's own on the page — no subscriptions, no preferences,
  no history — so those surfaces are the whole product, and what they should show is writing
  published natively to AT Protocol. Signing in _adds_ the opted-in bridge back, and the account
  setting above adds the mirrors.

  One `BridgeExclusion` (`false` / `"web"` / `"all"`, in `#/lib/atproto/bridged-repo`) carries this
  through the read-model instead of a boolean: the two audiences want different corpora out of the
  same queries, and the only thing that differs is the `ILIKE` suffix
  (`bridgeHandlePattern`), so the query shapes and their measured costs are unchanged.
  `resolveReaderSessionPreferences` is the single place the scope is decided; it also reports
  `hasReaderSession` so the XRPC AppView can tell an anonymous caller (who gets `"all"`) from a
  DID-token caller whose cookie it simply cannot see (who gets the setting saved on their account) —
  `effectiveBridgeExclusion` in `#/server/xrpc/db`. Curated surfaces that already dropped the bulk
  mirrors for everybody keep doing so via `curatedBridgeExclusion`, which raises `false` to `"web"`
  and never narrows `"all"`.

  Two things stay reachable signed out, on purpose and for the same reason they do signed in: a
  bridged publication or article opened **by link**, and a handle or URL **searched for by name**.
  Topic pages are also unaffected — `topic_publications` is a precomputed, reader-independent
  table that already excludes the web bridge for everyone, so `*.ap.brid.gy` members can still
  appear there to a signed-out reader.

- **Signed in, readers pick how much Bridgy to see** — the account setting is a three-way
  "Bridged accounts" choice (Show all / Hide mirrored / Hide all) that maps straight onto
  `BridgeExclusion`. "Hide all" gives a signed-in reader the same natively-AT-Protocol corpus a
  signed-out visitor sees, for readers who asked to drop every `*.brid.gy` post. Stored as two
  nullable booleans on `user` — the original `exclude_web_bridge` plus `exclude_all_bridges`
  (`drizzle/0046_*`), which wins when set — so the older column keeps its meaning and nothing is
  backfilled. The default is "Hide mirrored": the mirrors were
  93% of a week's posts, and of 600 sampled not one site vouched for its mirror at
  `/.well-known/site.standard.publication`. `null` is "never chose"; a stored `false` is a reader who
  picked "Show all", and stands. The same carve-outs apply: subscriptions, pages
  opened by link, and names searched for directly are never hidden.

### Language tagging and the language filter

The network publishes in far more languages than the app's ten UI locales, and nothing in
`site.standard.document` records which one a post is in — the lexicon has no language field. So
the language is **ours to derive**, and it is derived once, on the write path.

- **The tagger** (`src/server/lang/`) reads a document's indexed text, strips the parts that are
  not written in any language (code fences, URLs, markup, handles, digit runs), and refuses to
  answer on too little prose. What survives goes to **GlotLID** (cis-lmu/glotlid v3, Apache-2.0),
  a fastText classifier over ~2,100 language/script labels, mapped onto the **closed vocabulary**
  of ~65 languages (`src/lib/content-language.ts`). It replaced trigram detection (`franc`) after
  a benchmark on 1,049 hand-labelled documents from this network (`scripts/lang-bench/`): franc
  tagged 15.7% of them wrongly, largely because it could only answer from our vocabulary — every
  Tatar post came back Kazakh, every Pashto post Persian. GlotLID knows the languages we don't
  list, so those now come back confidently _untagged_; it made 0.4% bad tags on the same set.
  We ship it quantized (71 MB rather than 1.6 GB, 99.93% agreement with the full model) because
  the full model doesn't fit the WASM fastText heap; `scripts/lang/quantize-glotlid.py` rebuilds
  it, and it lives in Git LFS under `models/`.
- **The Jev tiebreak.** Below 0.5 probability GlotLID doesn't decide on its own: the document is
  stored as `source = 'glotlid-unsure'` (~1–2% of documents) and the hourly sweep asks Jev
  (TypeSafe's typed-decision model, `src/server/lang/jev.ts`) — one `choice` over the vocabulary
  plus an explicit "other". Jev must reach 0.8 to tag. On the documents GlotLID was least sure
  of it placed 31 of 35 to GlotLID's 26, but it is no better elsewhere and costs a network round
  trip, so it is never asked first and never sits on the ingest write path. Without
  `JEV_API_KEY` those documents simply stay untagged.
- **Where it runs** — `upsertDocument` in the ingest worker, alongside `has_renderable_body` and
  `body_image_count` and for the same reason: the text is already in hand. ~0.3 ms a document;
  the worker loads the model (~150 ms, ~400 MB RSS) before it starts the stream. The **web server
  never loads it**: a document it indexes on demand is queued as `source = 'pending'` and
  the worker's hourly sweep (`backfillDocumentLanguages`, then `tiebreakDocumentLanguages`) tags
  it, rather than every web replica carrying the model for a handful of documents. Both sweeps
  are bounded so a cold corpus can't monopolise one; the initial pass over an existing corpus is
  `pnpm backfill:languages`.
- **Stored in `document_languages`, not on `documents`.** One row per document (`lang`,
  `confidence`, `source`, `detected_at`), keyed by its URI. Columns on `documents` were tried
  first and abandoned: they need indexes, changing an indexed column defeats HOT updates, and so
  every tag rewrote the whole row — recomputing its stored `search_vector` — plus seventeen index
  entries. The first prod backfill ran at ~20 documents/s that way (days, and the 14 GB table
  rewritten). A tag is now one narrow insert, and the filter is one primary-key probe per
  candidate row.
- **A closed vocabulary, and NULL is a real answer.** The detector only ever emits a code the
  settings picker lists, so a reader can never be offered a filter for a language nothing is
  tagged with. A row is written whichever way detection goes, which is what separates "declined"
  (a row, NULL `lang`) from "never looked" (no row) and keeps the work queues shrinking; `source`
  records who settled it (`glotlid`, `glotlid-unsure`, `jev`, or `pending` while queued).
- **The filter** (`user.feed_languages`, default empty = every language;
  `src/server/reader/language-filters.ts`) narrows the same network-wide surfaces
  "Hide mirrored websites" does — Latest "All" and its badge counts, home network/trending,
  search, topics, tag pages, trending, related articles, the digest's network section — and is
  applied nowhere else, for the same reason: a preference about discovery must not quietly retract
  a subscription. **Untagged documents always pass.** The filter narrows on positive evidence
  only, so its failure mode is showing a post you did not ask for rather than silently hiding one
  you did.
- **Trending defaults to English.** With no languages picked — every guest, most accounts —
  Trending (the home tab and Latest → Trending) narrows to English plus the reader's interface
  language when that isn't English (`trendingLanguagesFor`, resolved per request into
  `ReaderSessionPreferences.trendingLanguages`). Trending is the one surface that ranks the whole
  network by engagement, so a small community liking each other's posts in another language could
  otherwise fill it; Latest, Discover and search keep showing every language. The weekly Bluesky
  thread asks the ranking for English directly.
- **Publications are not filtered.** A publication has no single language — a group blog can carry
  three — so Discover's rails and the directory ignore the preference. Only documents are tagged
  and only documents are filtered.
- **The badge count** needed the same treatment as the web-bridge one, and then some: a filtered
  live count is the 26.5s query with another clause, and there is one possible answer per subset
  of 66 languages. The sweep's existing single scan now emits a per-language breakdown as well as
  the two totals (one `GROUPING SETS` query), and the read path sums the rows the reader picked
  plus the untagged bucket — one primary-key lookup.

### Web push delivery

Split across two processes, and the split is the whole design:

- **The ingest worker only enqueues.** `handleRecord`'s document branch runs one
  `INSERT … SELECT` into `document_push_queue` (`src/server/push/enqueue.ts`) that inserts
  nothing for anything that doesn't qualify. No timer, no `web-push` import, no outbound HTTP —
  the worker's job is keeping up with the firehose, and it has been knocked over before by a
  slow handler causing a redelivery.
- **A `push-cron` Railway service sends** (`railway.push.json` → `pnpm push:send` →
  `src/server/push/run.ts`), every five minutes, in its own short-lived process — the same shape
  as the weekly digest, for the same reason.

The queue table is also the **exactly-once claim**: its primary key is what makes stream
redelivery, dead-letter replay, and later `update` events for one document all collapse to
`DO NOTHING`. It is deliberately _not_ a column on `documents`, because document deletes are
hard deletes — a delete→recreate at the same rkey is a normal republish, and a claim living on
that row would die with it and re-notify everyone.

Four guards decide whether a document is genuinely new, and each covers a different failure:
`live` (so a PDS reconcile can't replay a repo's whole history), a date on the **record itself**
(`documents.published_at` falls back to `now()` for an undated record, so an archive import
would otherwise pass any freshness window), `indexed_at` (set once on first insert and never
updated — this is what survives a cursor rewind or a fresh instance re-streaming known
repos), and a per-author hourly cap in the sender as the backstop.

### Weekly network thread

A `thread-cron` Railway service (`railway.thread.json` → `pnpm thread:post` →
`src/server/announce/`) posts the week's five hottest network articles as a
reply-chained Bluesky thread from the reader bot, Fridays 16:00 UTC.

The thread **roots on a Standard Reader page and links everything else to its
source**. The root post's card goes to `/weekly/$week` (e.g. `/weekly/2026-W42`):
a ranked editorial page of the week's picks, whose OG image
(`/api/og/weekly/$week`) is also uploaded as the card's thumbnail. Each reply is
one article — `n. Title — @author` — whose card links to the article's
**canonical URL** on the author's own site, falling back to the in-app reader
only when there is none. Writers asked for the source link: it is the one they
want shared, and the one sensemaking tools (Semble et al.) key connections on.
The page renders the picks the job stamped into `weekly_thread_runs.article_uris`
before it posted — never a re-run of the ranking, which is relative to `now()` —
so the page always agrees with the thread. `/weekly` redirects to the newest
week.

It must post **exactly once a week**, and the scheduled tick is not the only
thing that starts it: Railway runs a cron service's start command on every
redeploy and restart, and `pnpm thread:post` is a hand-run away. So the job is
guarded twice, at both layers that can fail:

- **It claims the week before it composes.** `weekly_thread_runs` is keyed by ISO
  week (`2026-W33`); the claim is one atomic `insert … on conflict do update …
where`, so concurrent runs can never both win (the same shape as the push
  queue's claim, and equally transaction-free — the Neon HTTP driver has none).
  A run that loses the claim exits without posting. The row is handed back
  (`skipped` / `failed`) when a run posts nothing, so a genuine retry still
  works, and a claim left stale by a killed process is reaped after 30 minutes.
- **It checks the bot's own repo before it composes.** `findWeekThreadRoot`
  looks for a root already carrying this week's marker, for when the ledger
  cannot be trusted (a wiped row, a different database, a hand-run). Posts are
  `createRecord` at fresh TIDs and never rewritten: an earlier scheme that
  `putRecord`-ed the thread at week-derived rkeys silently mutated posts the
  network had already replied to and liked. A duplicate is prevented before the
  write or not at all.

The ledger is stamped with the root URI the moment the root post lands, before
the replies go out: past that point the thread is public, so a mid-thread crash
must leave a partial thread rather than license a second one.

### Topic derivation

Topics (`topics`, `topic_tags`, `topic_publications`) are rebuilt by
`recomputeTopics()` on its own **daily** cron (`scripts/topics-cron.ts`, the
`topics-cron` Railway service — not the hourly sweep, which only rebuilds the tag
counts it reads), from the tag co-occurrence graph. See
[`DEPLOY_TOPICS.md`](./DEPLOY_TOPICS.md) for the services and environment it needs.

Four decisions carry the quality, each settled by measuring against the live corpus
rather than by taste:

- **Edges are counted per publisher, not per article.** Two tags are related when they
  appear on the same article — but the pair counts once per publisher. Counting articles
  lets one author manufacture relatedness out of a tagging habit: a single
  fediverse-hosted music blog tagging every post `fediverse` + `j-pop` produced 55
  article-level co-occurrences, enough to make `fediverse` the Music cluster's
  14th-strongest member. Per-publisher counting caps that blog at 1, and `fediverse`'s
  neighbours become activitypub, mastodon, peertube, pixelfed, indieweb.
- **Clustering is weighted label propagation** over cosine-weighted edges, sparsified to
  each tag's 12 strongest neighbours (unsparsified, weak hub tags like `news` fuse
  unrelated clusters). Visitation order is sorted and every tie breaks on label, because a
  topic's identity is matched across sweeps by tag overlap — randomized order would
  churn URLs hourly. Any cluster over 150 tags is re-split on a tightened subgraph: label
  propagation has no size control and produced a 429-tag "topic" that had absorbed
  musicians, actors and junk tags, which is not a topic but what is left when weak edges
  chain everything together.
- **Semantic edges fill in what behaviour cannot.** Co-occurrence is blind to a subject
  whose publishers split: `typescript / javascript / npm` and `css / html / tailwind` are
  two halves of web development that essentially never share a publisher, so counting alone
  left one half too small to publish. Each tag is embedded (`tag_embeddings`, MiniLM) and
  near-duplicate pairs become extra edges — additively, never replacing a behavioural edge,
  and rescaled onto the co-occurrence weight range so they cannot dominate the neighbour cut.
  Crucially the tag is embedded **by the titles of articles carrying it**, not by its own
  name: on bare words the model compares spellings, and the ordering inverts exactly wrong
  (`música`/`music` 0.723 against `typescript`/`css` 0.116 — no threshold works). In context,
  `typescript`/`web development` scores 0.517 while `música`/`music` falls to 0.354, so the
  0.45 floor joins the web-dev halves and leaves every language-specific topic intact.
- **The quality bar is author concentration, not counts.** A cluster publishes at ≥14 tags,
  ≥10 publications, ≥5 distinct authors, and **no more than 50% of its publications from a
  single repo**. That last one is the load-bearing test: the network's three
  highest-frequency tags (`chart`, `weekly`, `song` — 700+ publications each) are one bot
  network publishing from one DID, and it clears every count-based threshold, including a
  distinct-author floor (measured: 769 publications across 8 DIDs, one of them 99.5%).
  Real topics measure 1–4% top-author share.
- **Names are model-written, cached by cluster identity.** The deterministic alternative —
  the cluster's most frequent tag — names a cluster of `ev / volkswagen / ford / bmw /
toyota / porsche` **"Opinion"**. So a model reads the top tags and writes an English name
  and one-line description; only new or materially-drifted clusters are sent, so a
  steady-state sweep makes ~no requests. Every failure path (no API key, error, refusal)
  falls back to the deterministic label rather than failing the sweep.

Topic **publications** are precomputed; topic **documents** are resolved live
through the tag GIN index, via a `MATERIALIZED` CTE that forces the tag predicate to be
evaluated before the date sort — without it Postgres walks `documents_published_idx` and
discards tens of thousands of rows per page (1.65s → 18ms).

**Bridgy Fed's passive web bridge shapes the clusters but is never shown.** A
`*.web.brid.gy` repo is a website Bridgy discovered and mirrored — nobody at that site asked
to be here — so no bridged publication or article appears in a topic. But the bridge is
**75% of the tagged corpus** (999k of 1.33M documents), and it is often the only evidence
the network has that two tags belong together.

So the split is: **the graph learns from everything; only opt-in publications and authors are
shown.** Measured — excluding the bridge from the graph too collapses it from 4,498 tags to
502 and leaves **5** publishable topics; keeping it as an unseen clustering signal gives
**44**, with none of it visible. `*.ap.brid.gy` is never excluded: those authors chose to
bridge.

The exclusion is tested on **the document's author**, not its publication. Most bridged
content arrives as _loose_ documents with no publication row at all — 82% of one topic's
matches — so a publication-level test let nearly all of it through while the topic's own
publication list looked clean.

---

## 7. Scope & milestones

### v1 (first milestone)

- AT Proto / Bluesky **OAuth login**.
- Real publications & articles served from the **Neon read-model** (Jetstream backfill).
- **Home, Latest, Discover, Search, Article, Publication** screens ported to TanStack Start + hip-ui.
- **Follows, likes, save-for-later, and read-state** written back as records (and cached).
- **URL-backed routing** for every view.
- Network-powered recommendations & trending (initial heuristics, tunable).
- **Offline reading in the installed app** — the service worker caches read server functions
  (`/_serverFn` GETs), and `src/pwa/offline-sync.ts` pre-downloads every unread body and its
  images so the backlog opens with no connection. The surfaces that must survive a dead
  connection are warmed by name — home, `/latest`, `/saved`, `/subscriptions`, and everything
  behind the avatar menu: `/history` (its list and its **Continue reading** shelf, whose
  part-read bodies no unread walk would reach), `/recommended`, and the reader's own profile.
  Reaching for something never downloaded shows an offline state rather than an error.
- **The installed app wears the reader's theme.** `/manifest.json` is a server route
  (`src/routes/manifest[.]json.tsx`), not a static file, so `theme_color` and
  `background_color` match the theme the reader actually chose. This is not a nicety:
  Firefox on Android paints an installed PWA's status bar and navigation bar from the
  manifest's `theme_color` and never consults the live `<meta name="theme-color">`, so a
  single hardcoded color means every dark-mode reader gets a pale band above and below the
  page. The manifest is fetched out-of-band with no page context, so the colors reach it on
  a cookie the shell writes pre-paint (`PWA_THEME_COOKIE`), alongside the value it hands the
  meta tag — the client is the only side that can resolve `system` mode, since no
  `prefers-color-scheme` client hint is negotiated and Firefox does not send them at all.

### Later

- Recommendation / trending tuning and quality work.
- Search: typo tolerance and non-English stemming (the ranking is English-only), and a
  cheaper bound for broad queries than pool truncation.

### Non-goals (for now)

- A **read-first client**: no in-app posting or authoring publications. Discussion is surfaced read-only from Bluesky (link shares + quote shares) and margin.at (web annotations); threads open on bsky or margin.at. **Add a comment** does not change that — it hands the reader off to a client that does the writing, and the comment comes back through the same read-only backlink discovery as every other item in the list.
  - The `standard-reader` **CLI** (see §8) does write to an author's repo, but it is a separate
    binary an author runs against their own account — not an in-app authoring surface. The reading
    client stays read-first.

---

## 8. Tech notes

Standard Reader is a **port of an earlier no-build prototype** into this TanStack Start codebase.

### Target stack (this repo)

- **Framework:** TanStack Start + TanStack Router (file-based routing), React 19, Vite.
- **Design system:** hip-ui (copy-and-own, react-aria) in `src/design-system/`.
- **Styling:** StyleX (`@stylexjs/stylex`) with design-system tokens; no Tailwind.
- **Data:** Neon Postgres + Drizzle (`src/db/`), fed by the Jetstream ingester; access via server functions
  and the public AppView XRPC surface at `/xrpc/app.standard-reader.*` (see [`/docs/api`](/docs/api) and [`/docs/lexicons`](/docs/lexicons)).
- **Auth:** AT Proto / Bluesky OAuth.
- **Observability:** Server functions emit `observe()` events to Honeycomb; client route transitions
  emit `nav.transition` via `telemetryApi.recordClientEvent`. Shell/sidebar queries use a 5-minute
  stale window and block child navigations only on a cold cache.
- **Browser extension:** pnpm workspace package [`apps/extension/`](../extension/) built with WXT + hip-ui
  (shared `#/*` → `src/design-system/`). Auth via HttpOnly session cookie; background worker calls
  `/api/extension/*` on the web app. Surfaces: popup, page overlay, context menu, Bluesky link
  badges (bsky.app and its `social-app` forks — currently also Witchsky and Mu), options page,
  toolbar badge. The overlay and popup never send a reader to `/a/…` for an article Standard
  Reader can't render (that route bounces to the original site) — they open the publication's
  Standard Reader page instead, and both offer the publication's subscribe toggle. An explicit
  `?view=reader` on an article overrides the reader's "open links on the original site" setting
  (an unrenderable body still bounces); resolve adds it for readers with that setting on, since
  the extension's Open is a deliberate "show me this here" from the original site. See
  [`apps/extension/store/README.md`](../extension/store/README.md) for Chrome Web Store
  publish notes.

### Format conversion (`@standard-reader/converter` + the `standard-reader` CLI)

The reader already normalizes every content format into one render tree so it can _display_ any
document. The same tree run backwards lets a document be **re-emitted into a different format** —
so an author is not locked into whichever tool first wrote their posts.

```
  any source format ──► buildRenderTree() ──► DocumentTree ──┬─► renderers  (react, vue, lit, …)
  (leaflet · pckt · offprint · markpub ·      renderer-core  └─► emitters   (leaflet · offprint ·
   markdown · prosemirror · blocknote · …)                                    pckt · markpub)
```

- **[`packages/converter`](packages/converter)** — `convertDocumentContent()` takes a document's
  `content` union and a target, and returns the new payload _plus a per-block issue list_. Sources
  are anything `renderer-core` parses; targets are the four formats carrying most of the network's
  long-form writing.
- **[`packages/cli`](packages/cli)** — the `standard-reader` binary: `formats` (capability matrix),
  `list` (survey a repo), `convert` (rewrite records via `putRecord`), and `login` / `logout` /
  `whoami`.

Sign-in is **AT Protocol OAuth**, not an app password. `login` opens a browser, the user authorizes
on their own PDS, and the redirect lands on a loopback listener that exists only for the duration of
the flow — no credential passes through the CLI. Because a CLI cannot hold a secret, it registers as
a _loopback public client_: `client_id` is the `http://localhost?…` form the spec reserves for
exactly this case, with `token_endpoint_auth_method: none` and DPoP-bound tokens. The `client_id`
embeds the redirect URI, so the port bound at login is persisted with the session and replayed on
every refresh — a different port is a different client. The granted scope is
`atproto repo?collection=site.standard.document&action=update` and nothing else: the one collection
the tool rewrites, update only. App passwords still work for CI, and win when passed explicitly.

Two design points shape everything else:

- **Loss is reported, never guessed at.** The formats do not describe the same set of things — pckt
  has tables and Leaflet does not; Leaflet has footnotes and nobody else does; Offprint list items
  hold one line, so nesting has nowhere to go. Issues are graded `lossy` (the words survive, the
  presentation changes) vs `unsupported` (the block is not in the output). A
  [capability matrix](packages/converter/src/capabilities.ts) is the single source of truth for
  which is which, and a test asserts the emitters agree with it — a warning can never disagree with
  what actually got written.
- **The author decides per record.** The CLI shows what a conversion costs and asks about each
  record that would lose something, so opting out of one article does not abandon the run. Records
  that would lose content are skipped by default when there is no terminal to ask in; originals are
  backed up before any overwrite; and every write is pinned with `swapRecord` to the CID it was
  converted from.

Images move by **blob reference** — a converted record points at the same blob in the same repo,
with no re-upload. Markpub is the exception (markdown cannot address a repo blob), so blob-backed
images become CDN URLs and the swap is reported.

### One renderer for every format

The reader does not special-case markdown any more. `site.standard.content.markdown`, the
markdown-in-record third-party lexicons, and Markpub all render through
[`@standard-reader/renderer-react`](packages/renderer-react) like Leaflet, pckt and Offprint do —
`renderer-core` parses, the app supplies the components. A markdown heading and a Leaflet heading
are the same component with the same styles, and a fix to either lands in both.

Getting there meant teaching `renderer-core`'s markdown parser everything the app's old
react-markdown stack displayed: nested lists, callouts, GFM footnotes, display math, inline images,
and raw HTML. Raw HTML is a block node the renderers deliberately render as _nothing_ by default —
deciding what markup is safe belongs to the host with its own sanitizer, not to a
framework-agnostic library, so the app supplies an `Html` component backed by the schema the
markdown pipeline always used.

react-markdown remains for two things that are not document markdown: HTML-in-record documents
(WordPress, Ghost, Known, Gutenberg-as-HTML), which need an HTML pipeline rather than a markdown
one, and small in-app strings such as a collection colophon.

**One block vocabulary, too.** The app used to keep a second copy of `StructuredRenderableBlock`
and of every parser that produces it. The copies drifted — core grew nested list items, image
captions, raw-HTML blocks and callout metadata that the app's copy never received — so a document
core could parse could not be handed to an app consumer. The types and parsers now live only in
`renderer-core`; the app re-exports them, and `structuredFormatBlocks` delegates to core's dispatch.
The app still walks blocks itself for the third-party block formats (`StructuredBlockView`); folding
that last path into `renderer-react` is the remaining step.

### Record meta tags (`at:`)

Every page we serve says, in its `<head>`, which AT Protocol records it is built from — the
convention the Atmosphere converged on in 2026. These sit **alongside**, not instead of, the
`<link rel="site.standard.*">` discovery hints: the rels are part of the site.standard spec and
plenty of clients read only those, while the meta tags carry intent the rels can't express.
Article, publication and collection pages emit both.

| Tag            | Means                               | Example on `/a/$did/$rkey`        |
| -------------- | ----------------------------------- | --------------------------------- |
| `at:canonical` | the records the page is made of     | the `site.standard.document`      |
| `at:alternate` | records the page merely shows       | its publication, its Bluesky post |
| `at:author`    | the identity that wrote the content | the document's repo DID           |

Where they come from and why they're not route `head.meta`:

- A route declares its records by returning an **`atMeta`** key from its loader
  (`WithAtMeta` in `src/lib/at-meta-tags.ts`). `AtRecordMeta` reads the deepest match that has
  one and renders the tags as raw elements in `RootDocument`'s `<head>`.
- They **can't** be route `head.meta` entries: TanStack dedupes head meta by `name`, and these
  names repeat — an article carries two `at:alternate` tags. Same reason `theme-color` is a raw
  tag. `src/components/at-record-meta.ssr.test.ts` renders a router through the shell to keep
  that property from regressing silently.
- Covered routes: `/a/…` (document + publication + Bluesky post), `/p/…`, `/l/…`,
  `/collection/…`, and `/u/…` — the profile page declares **no canonical**, since it is a
  directory of someone's publications with their Bluesky profile draped over it and stands up
  fine without that record.
- We do **not** emit `at:me`. That tag asserts the page belongs to the identity, and every
  record we render belongs to someone else; it's the right tag for a platform serving an
  author's own site, not for a reader.

### HTML `rel=canonical` — the reader gives the ranking back

Not to be confused with `at:canonical` above: that one names a **record**, this one names a
**URL for search engines**. They answer different questions and a page carries both.

We render other people's writing natively, which makes an article page on the reader a
near-duplicate of the same article on the publication's own site. Left alone, a search engine
picks a winner between the two by itself, and it sometimes picks us. So we choose instead:

| Route                  | Canonicalizes to                                | Why                                                            |
| ---------------------- | ----------------------------------------------- | -------------------------------------------------------------- |
| `/a/$did/$rkey`        | the article on the publication's site, if known | their writing, their ranking — we're a mirror                  |
| `/comic/$did/$rkey`    | same, plus folds the `?page=` deep links        | the page-flip reader is our presentation of their comic        |
| `/collection/…`        | itself (folds `?ids=`)                          | an edition is curation we assembled — we _are_ the original    |
| `/p/…`, `/l/…`, `/u/…` | themselves (fold `?filter=` / sort / tab views) | directories over the network, with no single off-site original |

- The helpers are `canonicalLink` (`src/lib/site-metadata.ts`) and `articleSourceUrl`
  (`src/components/reader/format.ts`). A source URL that is unparseable, non-`http(s)`, or on
  our own host is discarded and the page self-canonicalizes.
- `articleSourceUrl` is deliberately **stricter** than `articlePublicationUrl`: it refuses to
  fall back to the publication root. That fallback is right for "open this on the author's
  site", but as a canonical it would claim the article duplicates a home page.
- We do **not** use `noindex`. Canonical keeps us crawlable — so internal discovery of
  publications and topics still works — and a search engine may still surface the reader page
  when the original is unstable or has weaker signal, which is a win rather than a loss.
- Everything that isn't a mirror (home, `/discover`, `/topics/…`, `/tag/…`, `/search`, docs,
  guide) is unaffected and indexes normally. That's where "Standard Reader" gets found.

### Browser extension architecture

```
Web page / bsky.app                Extension (WXT MV3)
        │                                   │
        │  content script (overlay/badges)  │
        │ ───────── sendMessage ──────────► │ background worker
        │                                   │  Cookie: standard-reader-auth.session_token
        │                                   ▼
        │                          TanStack Start /api/extension/*
        │                          (session, resolve, bookmark, follow)
        ▼                                   │
   Neon read-model ◄──── same ingest ───────┘
```

- **Resolve:** canonical URL → document/publication (`src/server/extension/resolve-page-url.server.ts`).
  When the URL isn't indexed, fall back to the page's own record hints: the `at:canonical` /
  `at:alternate` meta tags first, then the older `<link rel="site.standard.*">` tags
  (`src/lib/discovery-hints.ts`). Our own pages emit both — see "Record meta tags" below.
- **Writes:** bookmark + follow reuse existing repo-record + ingest handlers.
- **Login completion:** `/extension/connected` landing tab after OAuth redirect.

### Origin prototype (being ported)

- Single-page **React 18 + Babel-in-browser**, no build step.
- Entry `Postcard.html` → `data.js`, `icons.jsx`, `components.jsx`, `views.jsx`,
  `views-detail.jsx`, `app.jsx`, plus `styles.css` + `components.css` and `tweaks-panel.jsx`,
  with a `screens/` reference folder.
- Component scope shared via `window` assignment at the end of each JSX file.
- Theming via CSS custom properties on `:root` / `[data-theme]` — carried over to StyleX tokens.

> **Naming:** working title is **Standard Reader**. Open to alternatives.
