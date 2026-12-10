import { bindControllerFiles } from '@/domains/parity-extras/workbenchFiles';
import { daemonSdk, type WorkspaceInfo } from '@/daemon-sdk';
import { bindDocumentPort } from '@/daemon-sdk/domains/document-tools';
import { MarkdownDocument } from '@/domains/document-tools/MarkdownDocument';
import { documentSaveParticipants } from '@/domains/document-tools/saveParticipants';
import { observe } from '@/domains/document-tools/observable';
import { binaryDocument, documentKind } from '@/domains/contracts/documentRoute';
import { tabParticipants } from '@/domains/stores/documentBindings';
import { useEngineeringSceneStore, type OpenEditorFile } from '@/domains/stores/engineeringSceneStore';
import { useWorkspaceStore } from '@/domains/stores/workspaceStore';

export function workspaceDocumentPort(ws: WorkspaceInfo, current: () => boolean) {
  const files = bindControllerFiles(ws);
  return bindDocumentPort({ origin: { workspaceId: ws.id, workspacePath: ws.rootPath,
    surfaceId: 'controller-local', kind: 'local' },
    assertCurrent() {
      files.assertCurrent();
      if (!current()) throw Error('文档所属工作区已变更');
    },
  });
}

type Owner = ReturnType<typeof createOwner>;
const owners = new Map<number, Owner>();
function createOwner(file: OpenEditorFile) {
  const ws = file.workspaceId && useWorkspaceStore.getState().workspacesById[file.workspaceId];
  if (!ws || ws.rootPath !== file.workspacePath) throw Error('未绑定文档工作区');
  const live = () => useEngineeringSceneStore.getState().openFiles[file.path];
  const host = workspaceDocumentPort(ws, () => live()?.instanceId === file.instanceId);
  host.assertCurrent();
  file.owner?.assertCurrent();
  const scope = {workspaceId: ws.id, workspacePath: ws.rootPath};
  const text = binaryDocument(documentKind(file.path)) ? undefined : new MarkdownDocument(host, file.path, file.savedContent,
    async (source, expected) => {
      // Existing text-editor save port. Check exact bytes before the stock atomic replacement.
      // This is NOT an atomic compare-and-swap; never advertise it as the PDF publish protocol.
      const disk = await daemonSdk.workspace.readFileContent(file.path, scope);
      host.assertCurrent();
      if (disk.truncated || disk.content !== expected) throw Error('磁盘内容已更改，未覆盖');
      await daemonSdk.workspace.writeFileContent(file.path, source, scope);
      host.assertCurrent();
      const confirmed = await daemonSdk.workspace.readFileContent(file.path,scope);
      if(confirmed.truncated || confirmed.content!==source)throw Error('保存后内容未得到确认');
    });
  if (text && file.content !== file.savedContent) text.edit(file.content);
  const participants = documentSaveParticipants(host);
  let lastSource = text?.getSnapshot().source;
  const sync = () => {
    const tab = live();
    if (!tab || tab.instanceId !== file.instanceId) return;
    const {dirty, saving} = participants.getSnapshot(), state = text?.getSnapshot();
    const source = state?.source;
    const changed = source !== lastSource || (dirty && !saving && !tab.saving);
    lastSource = source;
    useEngineeringSceneStore.setState(s => ({openFiles: {...s.openFiles, [file.path]: {...tab,
      content: source ?? tab.content, savedContent: !state?.dirty && source !== undefined ? source : tab.savedContent,
      dirty, saving, revision: tab.revision + Number(changed), error: state?.error ?? null,
    }}}));
  };
  const off = observe(participants, s => s.revision, sync);
  tabParticipants.set(file.instanceId, {
    async save() {
      try { await participants.save(); return live()?.instanceId === file.instanceId && participants.canClose(); }
      catch (e) {
        const tab = live();
        if (tab?.instanceId === file.instanceId) useEngineeringSceneStore.setState(s => ({ openFiles: {
          ...s.openFiles, [file.path]: {...tab, error: String(e)},
        }}));
        return false;
      }
    },
    discard: () => participants.discard(participants.getSnapshot().revision),
    retire: () => { off(); owners.delete(file.instanceId); },
  });
  return {host, text};
}
// Lifetime is the guarded file incarnation, not an editor pane or React effect.
export function ownerFor(file: OpenEditorFile) {
  let owner = owners.get(file.instanceId);
  if (!owner) { owner = createOwner(file); owners.set(file.instanceId, owner); }
  return owner;
}
