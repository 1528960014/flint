# PPT Live v2 — frontend integration

The existing built-in MiniApp and hidden Cowork session remain the host. No-argument legacy callers continue to generate HTML. No disk migration is required.

## Read, write and run

- Deck root is the same `appDataWorkspace` used by `app.backend.ensureSession` and `app.backend.call`. Use the same session ID on continuation.
- `app.backend.call('ppt.generate', {schemaVersion: 2, mode, instruction, imageMode, …}, {appDataWorkspace, sessionId})` uses the existing event stream. Modes: `outline_only`, `from_outline`, `full`, `revise_slide`, `revise_block`. For revision pass `slideId` (e.g. `slide-01`), and `blockId` for single-block revision. Prompt constraints are authoring instructions, not access control.
- `project.json` is the manifest; individual slide files are canonical. `src/ir/deck-ir-schema.js` exports runtime validators, chart/block/layout lists and `DeckIrValidationError.path`. Use `validateProjectManifestV2`, `validateSlideNode` or `validateDeckDocumentV2` (assembled `{…manifest, slides: SlideNode[]}`). Optional `imageMode` defaults to `typography`.
- `readDeckProjectOutline(read)` reads the v2 plan without waiting for slides. Persist the confirmed edits before `from_outline`; `slide_order` is the display order and must list the same unique IDs as `outline[].slide_id`. Do not rename physical files when reordering. `outline_ready` is never host-finalized.
- `readDeckSlideFile(read, slideId, {schemaVersion: 2})` supports incremental page updates. `readDeckProjectContract(read, options)` returns `{plan, slides}` ordered by the manifest. Descriptors contain `slideId`, `slideNumber` (1-based), `relPath`, `outlineEntry`, and JSON `node` (`format: 'ir'`) or `html` (`format: 'html'` in v2, absent in v1). `custom-html` descriptors carry both `node` and `html`. Missing JSON can fall back to historical HTML; invalid JSON does not silently shadow an error with stale HTML. Preserve original HTML bytes when saving a legacy deck; use the existing HTML sanitization and rendering pipeline.

## Render and export

- `resolveThemeTokens(theme, slide.styleOverride)` merges preset light/dark tokens, deck custom tokens, then slide overrides. Block overrides merge on the resolved slide theme. Overlay geometry is normalized to the 16:9 canvas; overlays paint after blocks.
- `createDeckImageReader(window.app.fs, projectDir)` scopes deck relative paths to `assets/` and `.openbitfun/generated-images/`; `window.app.fs.readFileBase64` still performs host-side authorization and raster validation. Keep local image bytes as data URLs. A sourced HTTPS reference requires `sourceNote`; the exporter never fetches arbitrary URLs itself. To export it, import to `assets/` or provide an explicit vetted `resolveExternalImage` callback returning a raster data URL. No SVG or page snapshots.
- `compileSlideToScene(slide, theme, {slideNumber, readImage, resolveExternalImage, onDiagnostic})` resolves native geometry in inches without DOM. Width/overflow is estimated, not exact font measurement: report `ir_text_overflow` in the editor so the user can shorten or split. `ir_image_unavailable` keeps the rest of the slide editable.
- `exportDeckProjectPptx(project, {readImage, resolveExternalImage, compileHtml, onDegrade})` handles mixed decks; `compileHtml(html, descriptor)` must call the existing DOM → EditableSlideScene pipeline. Result: `{filename,mimeType,base64}`. Semantic charts, tables, shapes, and text are native PPTX objects, raster assets are embedded pictures, and speaker/source notes remain notes. HTML pages retain existing export capabilities.

The exact authoring fields and mode semantics are also documented in `assembly/core/builtin_skills/ppt-design/SKILL.md`.
