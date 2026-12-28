# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What Clipso is

Clipso is a macOS menu bar clipboard manager written in Swift (SwiftUI + AppKit). It polls the
pasteboard, stores history in Core Data, and layers on-device AI over it: OCR for images, sentence
embeddings for semantic search, and tag suggestions learned from the user's own tags. Everything runs
locally — the only network calls the app makes are license validation against `api.clipso.app`.

The repository holds three separate deliverables:

| Deliverable | Location | Runtime |
|---|---|---|
| macOS app | `AI/`, `Core/`, `Managers/`, `Models/`, `Views/`, `Utilities/`, `ClipsoApp.swift` | Swift 5, macOS 13.0+ |
| License server | `license-worker/` (deployed target); `backend/` is the older Express + PostgreSQL version, kept for reference | Cloudflare Workers + D1 |
| Marketing site | `docs/` (live at clipso.app via GitHub Pages); `website/` is an out-of-date copy | Static HTML/CSS/JS |

Product identity: bundle `com.crivac.clipso`, scheme and product name `Clipso`.

`README.md` is marketing copy and is wrong about the code: its `ClipsoApp.swift:NNN` references and
project tree predate the file split, and its free-tier description (unlimited history, 10 semantic
searches a day) doesn't match what `LicenseManager` enforces.

---

## Read this before editing any Swift file

The repository contains several Swift files that are **not compiled**. Editing them has no effect on
the built app, and it is the single easiest mistake to make here.

**`ClipboardManagerApp.swift` (repo root) is dead code.** It is an earlier monolithic
version of the entire app, including its own `@main struct ClipboardManagerApp`, `AppDelegate`,
`ClipboardMonitor`, `ContentView`, and so on. It is not referenced by `Clipso.xcodeproj`. The live
entry point is **`ClipsoApp.swift`**. If you are asked to change app behavior and you find the
relevant code in `ClipboardManagerApp.swift`, you are in the wrong file — find its counterpart under
`AI/`, `Core/`, `Managers/`, `Models/`, `Views/`, or `Utilities/`.

Also excluded from the build target:

- **`Managers/PaddleConfig.swift`** — a second `struct PaddleConfig` that shadows nothing. The
  `PaddleConfig` the app actually compiles and uses is declared inside
  `Managers/LicenseManager.swift` (top of the file). Change checkout URLs and price IDs there.
- **`INTEGRATION_CODE_SNIPPETS.swift`** — a documentation file of copy-paste examples, not a module.
- **`ClipsoTests/` and `Tests/`** — see [Testing](#testing).
- **`ClipboardManager.xcdatamodeld.zip`** — a stale archived copy of the Core Data model. The live
  model is the `ClipboardManager.xcdatamodeld/` directory.

`guides/CLAUDE.MD` is an outdated architecture document written before the code was split out of the
monolith. Every line reference in it points into `ClipboardManagerApp.swift` and is wrong. Prefer
this file; do not trust that one.

### Adding a new Swift file

There is no Swift Package Manager manifest and no file-system-synchronized group — `project.pbxproj`
lists every source file explicitly. A new file is invisible to the compiler until it is registered
in **three** places in `Clipso.xcodeproj/project.pbxproj`:

1. A `PBXFileReference` entry (in the file reference section).
2. A `PBXBuildFile` entry referencing that file reference.
3. An entry in the target's `PBXSourcesBuildPhase` `files` list.

Add it to the matching `PBXGroup` too so it appears in the Xcode navigator. If you have Xcode
available, adding the file through the IDE does all of this correctly and is far less error-prone
than hand-editing the pbxproj.

---

## Building

**The app cannot be built on Linux.** It needs macOS with Xcode; Swift on Linux has no AppKit,
SwiftUI, Vision, CryptoKit, or Carbon. In a Linux container, restrict yourself to reading and
editing source, and let CI or a Mac do the compiling. `BUILD_ON_MACOS.md` covers this.

```bash
# Debug build, the same invocation CI uses
xcodebuild build \
  -project Clipso.xcodeproj \
  -scheme Clipso \
  -configuration Debug \
  -destination 'platform=macOS' \
  -derivedDataPath ./DerivedData \
  CODE_SIGN_IDENTITY="" CODE_SIGNING_REQUIRED=NO CODE_SIGNING_ALLOWED=NO
```

For releases, see [CI and release](#ci-and-release).

### License server (Cloudflare Worker)

```bash
cd license-worker
npm ci
npm test                # node:test, runs the real D1 schema on SQLite (Node >= 22.5)
node --no-warnings --test --test-name-pattern='Activation' test/worker.test.js   # one suite

cp .dev.vars.example .dev.vars && npm run migrate:local   # first run only
npm run dev             # http://localhost:8787
npx wrangler deploy --dry-run --outdir dist               # bundle check, same as CI
```

The tests apply every file in `migrations/` in name order, so add schema changes as a new numbered file.

`npm run deploy` and `npm run migrate:remote` act on the production Worker and database. Custom
domain, Paddle destination, and secrets setup are in `license-worker/README.md`.

### Backend (older Express version, not deployed)

```bash
cd backend
npm ci
npm test                                # jest; DB integration tests are skipped by default
npx jest server.test.js -t 'Health'     # one suite

# Include the integration tests (needs PostgreSQL)
export DATABASE_URL=postgres://postgres:postgres@localhost:5432/clipso_licenses DATABASE_SSL=disable
npm run migrate && RUN_DB_TESTS=1 npm test
```

---

## Testing

**There is no Xcode test target.** `ClipsoTests/` (XCTest files) and `Tests/LicenseManagerTests.swift`
exist as source but are not part of `Clipso.xcodeproj`, and the shared scheme sets
`buildForTesting = "NO"`. Consequences:

- `xcodebuild test` fails. Do not add it to CI or suggest it as a verification step.
- CI builds the app and checks the `.app` bundle exists; that is the whole Swift-side gate.
- Swift test files you add or edit are documentation until someone creates the target. Say so plainly
  rather than reporting tests as passing.

`ClipsoTests/README.md` has step-by-step instructions for wiring up the target, and
`ClipsoTests/MANUAL_TESTING_CHECKLIST.md` covers the manual pass that currently substitutes for it.
The automated tests that do run are all JavaScript: `license-worker/`, `backend/`, and
`node --test scripts/build-pricing-config.test.mjs` (not run by CI).

---

## Architecture

### Startup path

`ClipsoApp.swift` holds `@main struct ClipsoApp` plus `AppDelegate`, which owns everything the menu
bar app does:

- Creates the `NSStatusItem`; left click toggles an `NSPopover` hosting `ContentView`, right click
  opens the menu (Show, Upgrade/Activate or "Pro License Active", Settings, Quit).
- Registers the global hotkey **Cmd+Shift+V** through Carbon `RegisterEventHotKey` (keycode 9).
- Starts `ClipboardMonitor` 0.5s after launch, once the Core Data context is ready.
- Retains `settingsWindow`, `licenseWindow`, and `upgradeWindow` in properties and clears them in
  `windowWillClose`. Any new `NSWindow` needs the same treatment **and
  `isReleasedWhenClosed = false`**; without it the window is freed twice and the app crashes on close.
  SwiftUI's `dismiss()` does nothing in these windows, so hosted views take an `onClose` closure.

`showSettings` tries the SwiftUI `Settings` scene first and falls back to a custom window. The gear
icon in `ContentView` shows the same `SettingsView` in a popover.

### Capture pipeline

`Managers/ClipboardMonitor.swift` is the heart of the app. A 0.5s `Timer` (added to
`RunLoop.main` in `.common` mode so it survives menu tracking) compares `NSPasteboard.general.changeCount`:

1. Frontmost app is checked against `SettingsManager.excludedApps` → skip if excluded.
2. Content is read as string, PNG/TIFF image, or URL, in that order.
3. Text is classified by `categorizeText()` — regex for link/email/phone/hex color, then a keyword
   scan for code, defaulting to `.text`.
4. A fetch rejects exact duplicates. Images are compared by `imageData`, because they all share the
   placeholder content "Image"; everything else by `content`, or by `encryptedContent` for encrypted items.
5. The entity is created; when `enableEncryption` is on, the plaintext goes to `encryptedContent`,
   `content` is left nil, and `imageData` is encrypted. If encryption fails, the item isn't saved.
6. If OCR is enabled and the item is an image, `OCREngine` runs asynchronously and stores the text
   with `setOCRText()`, which encrypts it if the item is encrypted.
7. If semantic search is enabled and the user has Pro, `EmbeddingProcessor.processNewItem` is
   dispatched to a background queue.
8. `enforceItemLimit()` trims to `settings.effectiveMaxItems`. It fetches only the items over the limit;
   loading the whole history pulls in every image and takes seconds.

`cleanupOldItems()` runs once at monitoring start and deletes anything older than
`effectiveRetentionDays`. `encryptExistingImages()` then converts images that earlier versions left
readable on encrypted items, and `convertExistingEncryptedText()` re-encrypts older text so duplicates
match. Each runs once, marked by the `didEncryptExistingImages` and `didConvertEncryptedText` defaults.

### Core Data

Model name is **`ClipboardManager`**, not `Clipso` — `PersistenceController` passes that string to
`NSPersistentContainer`, and renaming the `.xcdatamodeld` without updating it will crash on launch
(`fatalError` in `loadPersistentStores`).

One entity, `ClipboardItemEntity`. The original set (`id`, `timestamp`,
`content`, `type`, `category`, `imageData`, `encryptedContent`, `isEncrypted`, `sourceApp`,
`ocrText`, `tags`, `isFavorite`) is joined by the AI-era additions: `embedding`, `projectTag`,
`contextScore`, `relatedItemIDs`, `lastAccessedAt`, `accessCount`. Nothing currently updates
`accessCount` (always 0) or `lastAccessedAt`, so the frequency part of every ranking formula is inert.

Properties are hand-written in `ClipboardItemEntity+CoreDataProperties.swift` (codegen is manual), so
**a new attribute must be added to both the `.xcdatamodeld` and that file**. There are no versioned
model files and no mapping model — added attributes must be optional or carry a default so
lightweight migration succeeds for existing users.

`Core/ClipboardItemEntity+Ext.swift` adds the accessors views should use: `clipboardCategory`,
`displayContent` (transparently decrypts, falls back to `"[Encrypted]"`), `displayImage`, and
`displayOCRText`. Use these, not `content`, `imageData` or `ocrText`, anywhere an item is shown or searched.

Encrypted images are told apart from plain ones by the missing PNG signature, and encrypted OCR text by
its `enc:v1:` prefix. Clipboard content is encrypted with `EncryptionHelper.encryptRepeatably`, which
derives its nonce from the key and the data so that duplicates encrypt to the same bytes; a random
nonce (as in `encrypt`, used for OCR text) would break the duplicate check. The store
runs with `secure_delete` on, and code that encrypts existing rows must also call
`truncateWriteAheadLog()`, or old readable copies stay in the `-wal` file.

### AI layer (`AI/`)

All on-device, all Apple frameworks — no model files, no network.

- **`SemanticEngine`** — wraps `NLEmbedding.sentenceEmbedding(for: .english)`. Text is truncated to
  1000 characters, embeddings are JSON-encoded into the `embedding` Binary attribute, and there is an
  in-memory `[UUID: [Double]]` cache behind a concurrent queue. Provides `cosineSimilarity` and
  `findSimilarItems`. `embeddingModel` is optional and nil on systems without the model — every
  caller must handle the nil case and degrade to keyword behavior.
- **`EmbeddingProcessor`** — serial utility queue that generates embeddings, refreshes each item's
  `relatedItemIDs` (top 5 above 0.75 similarity), and recomputes `contextScore` as
  recency (≤0.4) + frontmost-app match (0.3) + access frequency (≤0.3), clamped to 0…1.
- **`SmartSearchEngine`** — `SearchMode` is `.keyword`, `.semantic`, or `.hybrid`. Hybrid merges both
  result sets and ranks them 40% keyword / 30% semantic / 20% recency / 10% frequency.
- **`ContextDetector`** — only `suggestProjectTags` is called (from the row context menu; suggestions
  learned from existing tags). The app-pattern, time-window, and content-cluster methods have no
  callers, and the settings meant for them (`enableAutoProjects`, `contextWindowMinutes`,
  `similarityThreshold`) appear in `SettingsView` but change nothing.
- **`OCREngine`** — `VNRecognizeTextRequest` at `.accurate`, `en-US` only, performed on a background
  queue with a completion handler.
- **`SmartPasteEngine`** — rewrites content for the destination app: fenced code blocks for
  Slack/Discord/Notion/Obsidian, re-indentation for Xcode/VS Code, shell quoting for
  Terminal/iTerm, markdown links for URLs.
- **`AIClipboardAssistant`** — summarize, extract action items, naive grammar fixes, via `NLTokenizer`.

### Licensing (`Managers/LicenseManager.swift`)

`LicenseManager.shared` is an `ObservableObject` published into the views. Free versus Pro is
decided by `hasProAccess()`, and gating flows through four methods:

| Method | Free | Pro |
|---|---|---|
| `canUseSemanticSearch()` | false | true |
| `canUseContextDetection()` | false | true |
| `getMaxItems()` | 250 | `Int.max` |
| `getMaxRetentionDays()` | 30 | `Int.max` |

**Never read `SettingsManager.maxItems` or `retentionDays` directly when enforcing a limit.** Use
`effectiveMaxItems` / `effectiveRetentionDays`, which are `min(userSetting, licensedMax)`. That is
the whole enforcement mechanism, and bypassing it silently removes the free-tier cap.

License keys, email, type, and last-validation date are stored in the Keychain under
`com.clipboardmanager.license.*` keys. A daily timer revalidates once 7 days have passed. Only an
explicit `valid: false` from the server deactivates Pro; network errors leave it active. Purchases
open `https://clipso.app/checkout.html` with a `price_id` query parameter; the app never handles
payment itself.

In `#if DEBUG` builds, `isDevelopmentMode` (toggled from Settings) makes `hasProAccess()` return true
so Pro features can be exercised without a key. The flag and its methods are compiled out of Release
builds — keep any new use of it inside `#if DEBUG`. See `DEVELOPMENT_MODE.md`.

### Views (`Views/`)

`ContentView` is the popover: search field, search-mode picker (locked options show 🔒 for free
users and snap back to `.keyword`), category filter row, and the item list. `SettingsView` is the
settings window, including a "rebuild embeddings" action. `TagInputSheet` is the tag entry sheet.

`FlowLayout.swift` is misleadingly named — besides the `FlowLayout` container it also holds
**`CategoryButton`** and **`ClipboardItemRow`**, the list row view. The row's context menu is in
`ContentView`. `LicenseActivationView` and `ProUpgradePromptView` are at the bottom of
`Managers/LicenseManager.swift`.

### License server (`license-worker/`)

`src/index.js` holds the router, license endpoints, admin endpoints, and webhook handling;
`src/paddle.js` holds signature checks, the Paddle IP allowlist, and customer lookup. The request and
response JSON is a contract with shipped app versions (`LicenseManager.swift` switches on the `error`
codes), so don't rename fields or codes.

- **Purchase flow:** checkout → Paddle `transaction.completed` webhook → license row → key emailed
  through Resend. Webhooks carry only `customer_id`, so the buyer's email is fetched from Paddle's API.
- **Keys are derived from the transaction ID**, so a retried webhook yields the same key. A renewal has
  a new transaction ID; it is matched on `paddle_subscription_id` and extends the existing license.
- **Webhooks are idempotent:** `planEvent` returns D1 statements, which run in one `DB.batch` together
  with marking the event processed. A failure returns 500 so Paddle retries. Add new events there
  rather than writing to the database directly.
- **License emails:** `email_status` goes `pending` → `sent` or `failed`. The webhook sends right after
  its batch commits, and an hourly cron (`scheduled()`) retries what is still pending. `NULL` means no
  email is owed (manual licenses, rows from before migration 0002). Resend 401/403 or missing settings
  don't use up attempts.
- **Refunds:** an approved full refund sets status `refunded` and a chargeback sets `chargeback`; only a
  `chargeback_reverse` restores the latter. Later transaction events must not undo either status.
- **Device limit** is enforced inside a single SQL statement so simultaneous activations can't exceed it.

### Configuration and secrets

Paddle price IDs and the client-side token are public and live in source. **Price IDs must match in two
places:** `PaddleConfig` at the top of `Managers/LicenseManager.swift`, and `docs/paddle-config.js`
(used by both the homepage and checkout). `legacyPriceIds` in the latter keeps the buy buttons in app
v1.0.3 and earlier working; don't remove it. Displayed prices are in `PaddleConfig`'s labels, but
`LicenseActivationView` hardcodes them again.

Worker settings are in `license-worker/wrangler.toml`; its secrets (`PADDLE_WEBHOOK_SECRET`,
`PADDLE_API_KEY`, `ADMIN_TOKEN`, `RESEND_API_KEY`) are set with `wrangler secret put`, or in
`.dev.vars` locally. The token, price IDs, webhook secret, and API key must all come from the same
Paddle account.

`.env.example` is only for `scripts/build-pricing-config.mjs`, which generates config for a 3-tier
pricing page (`docs/pricing/`) that isn't in the repo at present.

---

## Conventions

- **Singletons everywhere.** Engines and managers expose `static let shared`. Follow the pattern for
  new engines rather than introducing dependency injection piecemeal.
- **`// MARK: -` section headers** at the top of every type and between logical groups.
- **Emoji-prefixed logging.** `✅` success, `❌` error, `⚠️` warning, `🔄` in progress, `📋` clipboard,
  `💾` save. Keep the vocabulary consistent.
- **Never log clipboard content**, only lengths or types. `debugLog()` is a plain `NSLog` wrapper; it
  used to write to a world-readable file in `/tmp`, which was removed because it leaked copied text.
- Core Data writes go through `PersistenceController.shared.save()`, which no-ops when there are no
  changes. Background work uses `context.perform`.
- Errors are generally logged and swallowed rather than propagated; the app favors staying alive over
  surfacing failures. Match that in the capture path, but prefer real error handling in new
  user-facing flows.
- 4-space indentation, standard Swift API design naming. There is no SwiftLint
  or swift-format configuration — match the surrounding file.

The `code-quality` CI job warns (without failing) about trailing whitespace, `TODO:`/`FIXME:`
markers, and `print(` calls. The codebase has many `print`/`NSLog` calls by design; you do not need to
remove them, but don't add gratuitous new ones.

---

## CI and release

Workflows in `.github/workflows/`:

- **`test.yml`** ("Build") — the main gate for the app. Runs on pushes to `main`, `develop`, and
  `claude/**`, and on PRs. Debug builds on `macos-15-intel` and Release on `macos-latest` (Apple
  silicon), so a shortage of one runner type doesn't block both; plus `code-quality` and an
  `All Builds Passed` job. A newer push cancels the older run. No tests.
- **`license-worker.yml`** — tests, local migrations, and a dry-run bundle. It does not deploy.
- **`backend.yml`** — migrations and jest against PostgreSQL, plus `npm audit` on production deps.
- **`release.yml`** — on a `v*` tag, builds the DMG and ZIP and publishes the GitHub release. It signs
  and notarizes only when the `APPLE_*` secrets are set (see `docs/SIGNING_SETUP.md`); otherwise it
  **publishes an unsigned build without failing**. A manual run builds artifacts but no release.
- **`test-build.yml`** — manual diagnostic; its build step can't fail the run.
- **`claude.yml`, `claude-code-review.yml`** — Claude Code automation on issues and PRs.

The worker and backend workflows run only when their own folder changes.

To release:

1. Bump `MARKETING_VERSION` and `CURRENT_PROJECT_VERSION` in **both** configurations in
   `project.pbxproj`. No script does this.
2. Write `RELEASE_vX.Y.Z.md`; `release.yml` puts it at the top of the release notes.
3. Merge to `main`, then from a clean `main` run `./release.sh -v X.Y.Z`. It pushes `main` and the tag,
   which starts `release.yml`.

Don't use the release scripts in `scripts/` (`release.sh`, `build-release.sh`,
`create-github-release.sh`, `update-download-links.sh`): they are hardcoded to 1.0.3 and build
unsigned. Download buttons point to `releases/latest/download/Clipso.dmg`, so they need no update per
release, but every release must include an asset with that exact name.

## Website

GitHub Pages serves `docs/` at clipso.app, so **make site changes in `docs/`**. `website/` has drifted:
its checkout still uses the token and price IDs from an old Paddle account. Never copy `website/` over
`docs/`; doing so would break live purchases.

`docs/checkout.html` is the Paddle.js page the app opens. It reads `price_id` from the query string and
maps old IDs through `legacyPriceIds`.

---

## Where the rest of the documentation lives

The repository root and `guides/` hold ~40 markdown files, mostly release, marketing, and Paddle
setup runbooks. The ones worth reading before touching related code:

- `docs/SIGNING_SETUP.md`, `RELEASE_PROCESS.md`, `CODE_SIGNING_GUIDE.md` — build & ship
- `DEVELOPMENT_MODE.md` — testing Pro features without a license
- `SECURITY_IMPROVEMENTS.md` — encryption and Keychain decisions
- `guides/LICENSE_INTEGRATION_GUIDE.md`, `guides/PADDLE_SETUP.md`, `PADDLE_400_ERROR_FIX.md` — licensing
- `ClipsoTests/TESTING_STRATEGY.md`, `guides/TEST_COVERAGE_ANALYSIS.md` — testing intent
- `license-worker/README.md` — license server setup and operations
