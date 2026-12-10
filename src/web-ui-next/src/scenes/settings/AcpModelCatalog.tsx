import { useEffect, useRef, useState } from 'react';
import type { WorkspaceInfo } from '@/daemon-sdk/types/workspace';
import { useSessionCatalogStore } from '@/domains/stores/sessionCatalogStore';
import { selectActiveWorkspace, useWorkspaceStore } from '@/domains/stores/workspaceStore';
import { Card, Button } from '@/ui';
import { readAcpModelSettings } from './acpModelSettings';

function Catalog({ owner, engineId, sessionId }: { owner: WorkspaceInfo; engineId: string; sessionId?: string }) {
  const pending = useRef<AbortController | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  useEffect(() => () => pending.current?.abort(), []);
  const load = async () => {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setMessage('');
    try {
      const { models } = await readAcpModelSettings({
        engineId, sessionId, workspaceId: owner.id, workspacePath: owner.rootPath,
      }, controller.signal);
      if (!controller.signal.aborted) setMessage(models.map(m => m.name || m.id).join('、') || '该引擎未返回可用模型。');
    } catch (error) {
      if (!controller.signal.aborted) setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  };
  return (
    <Card render={<section />} variant="outlined" className="space-y-2 p-4">
      <h3 className="font-semibold text-text">工作区ACP模型：{engineId}</h3>
      {owner.kind === 'remote' ? <p>SSH工作区不能使用本机模型目录。</p> :
        <Button size="sm" disabled={busy} onClick={() => void load()}>{busy ? '正在读取…' : '读取可用模型'}</Button>}
      {message && <p role="status" className="text-xs text-text-muted">{message}</p>}
    </Card>
  );
}

export function AcpModelCatalog() {
  const owner = useWorkspaceStore(selectActiveWorkspace);
  const session = useSessionCatalogStore(s => s.activeSessionId ? s.sessionsById[s.activeSessionId] : undefined);
  // Only an explicit ACP identity is an engine target. A UUID, a generic mode or
  // a builtin/kernel harness is not evidence of an ACP session.
  const engineId = owner?.harnessType;
  if (!owner || typeof engineId !== 'string' || !engineId.startsWith('acp:') || !engineId.slice(4).trim()) return null;
  const sessionId = session?.workspaceId === owner.id && session.mode === engineId ? session.sessionId : undefined;
  return <Catalog key={JSON.stringify([owner.id, owner.rootPath, owner.kind, engineId, sessionId])}
    owner={owner} engineId={engineId} sessionId={sessionId} />;
}
