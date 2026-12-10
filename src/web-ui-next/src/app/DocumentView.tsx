import { useEffect, useState, useMemo, useRef } from 'react';
import { daemonSdk } from '@/daemon-sdk';
import { documentKind } from '@/domains/contracts/documentRoute';
import { PdfReader, PdfReview, ImageViewer, MEditor, LatexWorkspaceView, PlanViewer } from '@/scenes/document-tools';
import type { PlanBuildRequest } from '@/domains/document-tools';
import type { OpenEditorFile } from '@/domains/stores/engineeringSceneStore';
import { useSessionCatalogStore } from '@/domains/stores/sessionCatalogStore';
import { selectActiveWorkspace, useWorkspaceStore } from '@/domains/stores/workspaceStore';
import { Button, ErrorCard } from '@/ui';
import { useWorkbenchFiles } from '@/domains/parity-extras/workbenchFiles';
import { compareDocument } from './compareDocument';
import { sessionInSearchScope } from '@/domains/sessionContentSearch';
import { ownerFor, workspaceDocumentPort } from './documentOwner';

async function buildPlan(req: PlanBuildRequest) {
  const catalog = useSessionCatalogStore.getState(), session = catalog.sessionsById[req.sessionId];
  if (catalog.activeSessionId !== req.sessionId || useWorkspaceStore.getState().activeWorkspaceId!==req.origin.workspaceId ||
      !session || !sessionInSearchScope(session, req.origin) || session.archived ||
      req.origin.kind !== 'local' || session.mode?.startsWith('acp:')) throw Error('当前会话不支持此构建请求');
  const receipt = await daemonSdk.chat.startTurn({ sessionId: req.sessionId, turnId: req.requestId,
    workspacePath: req.origin.workspacePath, workspaceId: req.origin.workspaceId, userInput: 'Build this plan:\n\n' + req.source });
  if (!receipt?.success) throw Error(receipt?.message || '未收到构建回执');
}

export function DocumentView({file, sessionId}: {file: OpenEditorFile; sessionId: string | null}) {
  const [owner, setOwner] = useState<ReturnType<typeof ownerFor>>();
  const [error, setError] = useState('');
  const [readNote, setReadNote] = useState('');
  const readRequest = useRef<AbortController | null>(null);
  useEffect(() => () => readRequest.current?.abort(), [file.instanceId]);
  useEffect(() => { try { setOwner(ownerFor(file)); } catch(e) { setError(String(e)); } }, [file]);
  if (error) return <ErrorCard title="无法绑定文档" detail={error} />;
  if (!owner) return <p role="status">正在绑定文档…</p>;
  const kind = documentKind(file.path);
  return <div data-slot="document-editor" className="min-h-0 min-w-0 flex-1 overflow-auto">
    {owner.text && <div className="flex flex-wrap items-center gap-2 p-2">
      <Button size="sm" variant="ghost" onClick={() => {
        readRequest.current?.abort();
        const controller = readRequest.current = new AbortController();
        setReadNote('正在读取磁盘版本…');
        void compareDocument(owner.text!, controller.signal)
          .then(() => { if (!controller.signal.aborted) setReadNote('已对照宿主文件'); })
          .catch(e => { if (!controller.signal.aborted) setReadNote('无法对照：' + String(e)); });
      }}>对照磁盘版本</Button>{readNote && <small role="status">{readNote}</small>}
    </div>}
    {kind === 'pdf' ? <PdfReview host={owner.host} path={file.path} /> :
      kind === 'image' ? <ImageViewer host={owner.host} path={file.path} /> :
      owner.text && (kind === 'plan' ? <PlanViewer document={owner.text} sessionId={sessionId ?? undefined}
        onBuild={owner.host.origin.kind === 'local' ? buildPlan : undefined} /> :
      kind === 'latex' ? <LatexWorkspaceView document={owner.text} /> : <MEditor document={owner.text} />)}
  </div>;
}

export function BinaryPreview({path, workspaceId, onClose}: {path: string; workspaceId: string; onClose(): void}) {
  const ws = useWorkspaceStore(selectActiveWorkspace);
  const [version, refresh] = useState(0);
  const binding = useWorkbenchFiles(ws, workspaceId, ws?.rootPath);
  const host = useMemo(() => binding.owner && ws ? workspaceDocumentPort(ws, () => true) : null, [ws, binding]);
  if (!host) return <ErrorCard title="只读预览不可用" detail={binding.error} />;
  return <section data-slot="binary-preview" className="flex h-full min-h-0 flex-col">
    <div className="flex items-center justify-between p-2 text-xs">只读预览
      <Button size="sm" onClick={() => refresh(v => v+1)}>刷新</Button><Button size="sm" onClick={onClose}>关闭预览</Button></div>
    <div className="min-h-0 flex-1 overflow-auto">{documentKind(path) === 'pdf'
      ? <PdfReader host={host} path={path} version={String(version)} /> : <ImageViewer host={host} path={path} version={String(version)} />}</div>
  </section>;
}
