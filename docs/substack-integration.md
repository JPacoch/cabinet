# Automated MDX-to-Substack Draft Synchronization

This integration synchronizes articles from `src/content/articles/*.mdx` to **Substack drafts** whenever articles are added or edited on `main` (or when triggered manually).

The website at `https://fromthecabinet.com` remains the single canonical source of truth. Substack only receives unpublished drafts for manual review and distribution—**this integration never publishes posts, schedules releases, or sends subscriber emails.**

---

## 1. Architecture & Zero Website Overhead

The synchronization pipeline lives entirely outside the Astro build and runs only in GitHub Actions (or locally via Bun). It adds **zero runtime code and zero server load** to `fromthecabinet.com` or Netlify deploys.

```text
.github/
  substack-sync.json                  # Persistent slug -> Substack draftId / status state
  workflows/substack-sync.yml         # Push & manual workflow (concurrency-safe)

scripts/substack/
  sync.ts                             # CLI entrypoint & orchestrator
  config.ts                           # CLI flags & secret/URL validation
  discover-articles.ts                # Git diff / --all / --slug discovery
  parse-article.ts                    # Strict YAML frontmatter & slug validation
  convert-footnotes.ts                # Footnote extraction, classification & numbering
  convert-dialogues.ts                # Speaker turn parser for dialogues
  convert-mdx.ts                      # AST-based MDX -> Substack ProseMirror JSON
  upload-images.ts                    # Local asset resolution, SVG->PNG (d2), uploads
  substack-client.ts                  # Isolated, draft-only Substack HTTP adapter
  sync-state.ts                       # Schema validation, migration & atomic writes
  logger.ts                           # Structured logging with automatic secret redaction
  types/                              # Shared TypeScript interfaces
  __tests__/                          # Unit and mock-client integration tests
```

---

## 2. How Synchronization Works

1. **Discovery (`discover-articles.ts`)**:
   - On push to `main` touching `src/content/articles/**/*.mdx`, runs `git diff --name-status -M <before>..<after>` to detect added, modified, renamed, and deleted `.mdx` files.
   - If `<before>` is GitHub's all-zero initial-push SHA (or unavailable in history), falls back to full directory discovery.
   - Deleted articles are **never** deleted or archived on Substack; they are logged as warnings / `manual_review`.
   - Renamed articles preserve their original Substack draft ID if the previous slug exists in `.github/substack-sync.json` as an unpublished draft and does not conflict with another mapping.
2. **Parsing & Validation (`parse-article.ts`)**:
   - Parses YAML frontmatter matching `src/content.config.ts` (`title`, `type`, `date`, `readingTime`, `excerpt`, `summary`, `tags`, `featured`, `diagram`, `isDialogue`, `legacyUrl`).
   - Validates non-empty title, valid calendar date, valid slug, and meaningful body before touching Substack.
   - Computes canonical URL: `https://fromthecabinet.com/writing/<slug>/`.
3. **Conversion (`convert-mdx.ts`)**:
   - Converts MDX into Substack's native **ProseMirror JSON** (`doc`) via `marked.lexer()` AST traversal (no browser required).
   - Computes a deterministic SHA-256 `contentHash` over the converted payload.
4. **Draft Safeguards (`substack-client.ts` & `sync.ts`)**:
   - **No publish methods exist** in the client (`publish`, `prepublish`, `schedule`, and email endpoints are intentionally omitted).
   - If an article is tracked as `status: "published"` in `.github/substack-sync.json`, or if `GET /api/v1/drafts/{id}` reveals `is_published: true` or a non-null `post_date`, the sync refuses to modify it and reports `manual_review`.
   - Unchanged drafts (matching `contentHash`) are skipped.
   - Changed drafts are updated via `PUT /api/v1/drafts/{id}`.
   - New articles are created via `POST /api/v1/drafts` without blind retries; if a create request times out, the client lists recent drafts to reconcile before failing safely.
5. **Atomic State Persistence (`sync-state.ts`)**:
   - `.github/substack-sync.json` is written atomically (`temp file + rename`) only after remote operations succeed.
   - In GitHub Actions, changes to `.github/substack-sync.json` are committed with `[skip ci] [skip substack-sync]` to prevent workflow loops.

---

## 3. Supported & Unsupported MDX Features

### Supported
- **Standard Markdown**: H1–H3 headings, bold, italics, bold+italic, strikethrough, inline code, fenced code blocks (with language attribute), ordered/unordered/nested lists, blockquotes, horizontal rules, links (protocol-validated), and Markdown tables (formatted cleanly as structured list rows since Substack ProseMirror lacks native tables).
- **Footnotes & Citations**: `[^label]` references and `[^label]: ...` definitions are converted into Substack's native `footnoteAnchor` inline markers and bottom `footnote` blocks in deterministic order of first appearance. Preserves the site's category labels (**Citation**, **Commentary**, **Aside**, **Note**), inline links, and repeated references without duplicating definitions.
- **Dialogues (`isDialogue: true`)**: Preserves speaker turns (`Speaker: ...`) as distinct paragraphs with bold speaker labels (`**Alexander:** ...`).
- **Bilingual articles (`---lang:pl---`)**: Splits cleanly before Markdown lexing (never mistaken for `<hr>`), rendering the English version first, a divider + `Wersja polska / Polish version` heading, and the Polish version second with continuous footnote numbering.
- **Images**: Local images (root-relative `/images/...` resolved under `public/`, or relative paths next to the `.mdx` file) are validated against path traversal, uploaded via `POST /api/v1/image` (SVG assets are rasterized to PNG via `@resvg/resvg-js`), and embedded as Substack `captionedImage` / `image2` nodes. External `http(s)` image URLs are validated and preserved.
- **Interactive diagrams (`diagram: d2`)**: Rasterizes `public/images/d2.svg` to a crisp PNG via `@resvg/resvg-js`, uploads it to Substack, and includes a caption linking back to the interactive diagram at the canonical website URL. Falls back to a clear link paragraph if the SVG source is unavailable.
- **Attribution & License**: Appends a canonical footer attributing Jakub Pacocha, linking back to `https://fromthecabinet.com/writing/<slug>/`, and noting the **CC BY-NC-SA 4.0** license.

### Unsupported & Fallbacks
- **Custom MDX/JSX components & module statements**: `import` / `export` lines are stripped with a warning. Arbitrary JSX expressions are never executed. Custom `<Component>text</Component>` tags preserve readable inner text where possible and emit a warning; `<script>`, `<style>`, `<iframe>`, `<object>`, and `<embed>` blocks are stripped.
- **Interactive client-side widgets** (citation popovers, interactive pan/zoom diagrams, language switchers): Converted to their readable static equivalents (native footnotes, static diagram image + link, sequential bilingual sections).

---

## 4. Substack Authentication & GitHub Secrets

Because Substack does **not** offer an official public API for creating or updating drafts, this integration uses Substack's authenticated web endpoints with a browser session cookie.

### Required GitHub Repository Secrets

Configure these under **GitHub Repository → Settings → Secrets and variables → Actions**:

| Secret | Value |
|---|---|
| `SUBSTACK_SESSION_COOKIE` | Your `substack.sid` cookie value (or full `Cookie` header pairs like `substack.sid=...; connect.sid=...`) |
| `SUBSTACK_PUBLICATION_URL` | `https://jakubpacocha.substack.com` |

### How to obtain / renew `SUBSTACK_SESSION_COOKIE`

1. Sign in to `https://jakubpacocha.substack.com` in your browser.
2. Open Developer Tools (`F12`) → **Application** (Chrome/Edge) or **Storage** (Firefox) → **Cookies** → `https://substack.com` (or `https://jakubpacocha.substack.com`).
3. Copy the value of the **`substack.sid`** cookie.
4. Paste it into the `SUBSTACK_SESSION_COOKIE` GitHub Actions secret (never commit it to Git or paste it into source files).

> **Session renewal:** Browser session cookies eventually expire or get invalidated when you log out. When that happens, the workflow fails fast with `HTTP 401` / `SubstackAuthError` and makes no partial state updates. Simply grab a fresh `substack.sid` cookie, update the secret, and re-run the failed workflow job.

---

## 5. Pre-Seeded Published Articles & Backfilling Missing Drafts

`.github/substack-sync.json` is pre-seeded with the **5 articles already published** on `https://jakubpacocha.substack.com` (verified from the publication archive):

- `welcome` (Substack ID `185414772`)
- `christocentric-determinism` (Substack ID `189138769`)
- `sartrean-trap` (Substack ID `196627857`)
- `the-wall-and-nausea` (Substack ID `196628165`)
- `phenomenology-certainty` (Substack ID `196628586`)

All 5 are marked `"status": "published"`, so the sync engine will never overwrite or duplicate them.

The remaining **3 articles** (`dialogue1-on-socmed`, `what-we-run-from`, `happy-new-year`) do not yet exist in `.github/substack-sync.json`. Once your GitHub secrets are set, you can create drafts for them at any time via either:

- **GitHub Actions UI**: Open **Actions → Sync Articles to Substack Drafts → Run workflow** and toggle `sync_all: true` (or specify a single `slug`, and optionally test first with `dry_run: true`).
- **Locally**:
  ```bash
  export SUBSTACK_PUBLICATION_URL="https://jakubpacocha.substack.com"
  export SUBSTACK_SESSION_COOKIE="<your-substack-sid>"
  bun run substack:sync -- --all
  ```

---

## 6. Local Development, Dry-Run & Testing

No Substack credentials are required for validation, dry-run inspection, or automated tests:

```bash
# Validate frontmatter & conversion of all articles
bun run substack:validate

# Dry-run conversion & planned actions (no mutating Substack API calls)
bun run substack:sync:dry -- --all --verbose

# Dry-run a single article
bun run substack:sync:dry -- --slug happy-new-year --verbose

# Run unit & mock-client integration test suite
bun run substack:test

# Verify existing Astro website build still succeeds
bun --bun run build
```

### Supported CLI Flags

- `--dry-run`: Discover, parse, validate, convert, and report intended actions without calling mutating Substack APIs or writing state.
- `--validate-only`: Validate and convert articles; exits non-zero on validation errors.
- `--slug <slug>`: Process a specific slug (repeatable).
- `--all`: Process all `.mdx` files under `src/content/articles/`.
- `--base <sha>` / `--head <sha>`: Discover changed files from Git diff.
- `--state <path>`: Override sync state JSON path.
- `--verbose` / `-v`: Print debug logs and dry-run text previews.

---

## 7. Known Limitations & Troubleshooting

### Unofficial API Limitations
- Substack does not offer an officially supported public API for writing drafts. Endpoints (`/api/v1/user/profile/self`, `/api/v1/drafts`, `/api/v1/drafts/{id}`, `/api/v1/image`) and the ProseMirror `draft_body` schema are reverse-engineered from Substack's web editor and may change without notice.
- **Cloudflare protection**: Substack sits behind Cloudflare. Occasionally, GitHub Actions datacenter IPs can receive an HTTP `403` Cloudflare challenge. If that occurs, the client detects the challenge, fails safely without corrupting state, and you can either re-run the job or run `bun run substack:sync` locally from your residential IP.
- **Tags**: While tags are preserved in the converted payload metadata and content hash, Substack manages publication tags via a separate tagging endpoint rather than inline on draft creation; verify/apply Substack tags manually before publishing your draft in the Substack editor.

### Recovery & Manual Intervention
- **Failed synchronization**: State is never saved for failed articles. Fix the underlying issue (e.g., expired cookie, missing image file, validation error) and re-run with `--slug <slug>` or re-run the GitHub Actions job.
- **Published post modified in Git**: The workflow logs a `manual_review` warning and leaves the published Substack post untouched. Copy edits manually in Substack if you want the published newsletter post updated.
- **Deleted article in Git**: The workflow logs a `manual_review` warning and leaves the Substack draft intact for manual cleanup.
- **Disabling the workflow**: Disable **Sync Articles to Substack Drafts** from the GitHub **Actions** tab, or remove/rename `.github/workflows/substack-sync.yml`.
