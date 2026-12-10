# Document tools · lane ⑤ handoff

`./index.ts` is a cold registry. Its named components are React.lazy components; render under Suspense. Each entry in `documentToolLoaders` returns `Promise<{default: Component}>`. No engine, listener, RPC or worker is started by importing the registry.

| Entry | Bound input |
| --- | --- |
| `PdfReader` / `PdfReview` | `host, path, bytes?, version?`. Pass changed immutable bytes for a build artifact, or advance version to reread a file. Use PdfReader for read-only preview. |
| `AnnotatedExport` | `session, base`: explicit controller export only. `loadAnnotatedExportEngine()` is the independent, non-UI reader/writer of embedded review records. |
| `MEditor` / `RichMarkdownEditor` | `document: MarkdownDocument, initialMode?: 'ir' \| 'edit', readOnly?, ref?`. The handle supports getContent/getSelection/gotoLine/undo/redo/markSaved. Markdown is the only source of truth. |
| `PlanViewer` | Same text owner plus `sessionId, onBuild`. Dispatch the request to **that session**; the receipt resolves on acceptance. The request ID survives a retry of the same revision. Missing dispatch/session disables Build. |
| `LatexWorkspaceView` | Same text owner. Compile uses the execution host; its PDF sidecar belongs to the TeX root, not a controller temp file. |
| `ImageViewer` | `host, path, version?`; reads bytes only and releases its blob URL on switch. |

## File ownership and draft guards

1. Create **one** `DocumentPort` per document instance on its original workspace and surface. `bindDocumentPort` lives in `@/daemon-sdk/domains/document-tools`; pass a lease assertion that rejects after retirement/remapping, not merely when the pane is hidden. A peer requires an already pinned transport. Never bind by active path alone.
2. Retain `MarkdownDocument` from `@/domains/document-tools` on the tab owner, not inside the render function. Construct from the exact source, or call `MarkdownDocument.open(host, path, signal?, savePort?)`. A supplied Markdown save port belongs to the original text editor and receives the **expected source baseline**. Without that port or a negotiated CAS writer, draft editing is available but workspace saving is explicitly unavailable. Feed external watcher reads to `document.externalChange(contentsOrNull)`. Pass acknowledged bytes as a string to `markSaved(source)` if the surrounding workbench owns a write.
3. PDF sessions are retained by `getPdfReviewSession(host, sourcePath)` and register with the same `documentSaveParticipants(host)` as text. Feed its `subscribe/getSnapshot` into the shell's existing draft guard (dirty **or** saving); call `save()` for Save All and re-check `canClose()` immediately before closing. Only explicit discard consent for the observed revision may call `discard(revision)`. Hiding/suspending a pane does not discard anything. Retire the document-scoped port on final close.
4. Missing/corrupt review data are different. Never translate RPC errors to “absent”. Sidecar/Fingerprint conflicts require user action. Opening a `*.annotated.pdf` for review imports embedded metadata if no sidecar/draft exists. For renamed exports, use **Inspect embedded review**. A failed metadata check protects the original bytes; an uninspected embedded catalog cannot be silently replaced by the session exporter.

## Host capabilities

- Current stock daemon: scoped base64 reads. Its staging upload/atomic text write is **not** cursor + SHA-256 CAS. Do not enable `uploadProtocol: 'cursor-sha256-cas-v1'` from command availability; only a negotiated compatible bound transport can provide it. A restricted reader may still annotate in memory and explicitly export to the viewing device.
- TeX: stock local daemon returns the compiler log with its final receipt (or PATH diagnostic); it does **not** stream stdout. A bound compiler port can supply live lines. A negotiated transport can implement `watchCompileLog` with the request ID; this adapter subscribes before RPC and retires the subscription on completion/abort. No controller-local compile fallback for SSH/Peer.
- Inline AI subscribes to the three real editor-AI topics before dispatch. A rewrite is a preview for one selection and revision; cancellation is local-first. Do not route a peer document to controller AI implicitly.

## Verification

From repository root: `pnpm --dir src/web-ui-next run type-check` and `pnpm --dir src/web-ui-next exec vitest run document-tools`. Host failure/peer/SSH scenarios in the suite use pinned test ports. They do not certify a live remote daemon, native dialog, TeX installation, or packaged renderer.
