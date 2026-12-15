import '@/tokens/tailwind.css';
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { InfiniteDagViewport } from '@/scenes/super-agent/InfiniteDagViewport';
import type { DagGraphLayout } from '@/scenes/super-agent/types';
import type { Point } from '@/scenes/super-agent/canvasGeometry';
import { GitScene } from '@/scenes/git/GitScene';
import { TerminalScene } from '@/scenes/terminal/TerminalScene';
import { daemonSdk } from '@/daemon-sdk';
import { EMPTY_REPO } from '@/domains/stores/engineeringSceneHelpers';
import { useEngineeringSceneStore as store } from '@/domains/stores/engineeringSceneStore';

const root = createRoot(document.querySelector('main')!);
const noop = () => {};
const layout: DagGraphLayout = {
  nodes: Array.from({ length: 224 }, (_, i) => ({
    id: String(i), title: 'Mission ' + i, subtitle: 'Review · ' + i, kind: 'solo', status: 'running',
    x: i % 16 * 264, y: Math.floor(i / 16) * 110, width: 224, height: 86,
    layer: i % 16, row: Math.floor(i / 16), dependencyCount: Number(i % 16 !== 0), artifactCount: 0,
  })),
  edges: [], height: 1540, width: 4224, layerCount: 16,
};
layout.edges = layout.nodes.filter(n => n.layer).map(n => ({
  id: 'edge-' + n.id, fromId: String(Number(n.id) - 1), toId: n.id, active: true, pathD: '',
}));
function Canvas() {
  const [positions, place] = useState(new Map<string, Point>());
  return <InfiniteDagViewport scope="fixture" positions={positions} layout={layout} selectedId={null}
    draft={false} busy={false} onPlace={(id, p) => place(new Map(positions).set(id, p))}
    onInspect={noop} onAdd={noop} onChain={noop} onLink={noop} />;
}

const repo = '/fixture';
const file = 'ledger.txt';
function git() {
  // 20 MiB of ASCII payload, plus the hunk header and identifiable last row.
  const line = '+' + '0123456789abcdef'.repeat(64).slice(0, 1022) + '\n';
  const diff = '@@ -0,0 +1,20481 @@\n' + line.repeat(20480) + '+END-OF-LEDGER\n';
  document.body.dataset.patchBytes = String(diff.length); // ASCII fixture
  const state = { ...EMPTY_REPO, isRepo: true, status: { staged: [], unstaged: [
    { path: file, staged: false, status: 'M' },
  ], untracked: [], branch: 'fixture', ahead: 0, behind: 0 } };
  store.setState({ refreshGit: async () => {}, gitByRepo: { [repo]: state },
    selectGitFile: async (_, selectedFile) => {
      store.setState({ gitByRepo: { [repo]: { ...state, selectedFile, selectedDiff: diff } } });
    } });
  root.render(<GitScene workspaceId="fixture" workspacePath={repo} sessionId={null} />);
}

function terminal() {
  // Only the producer/IPC is synthetic: selection, replay, xterm parsing,
  // rasterization and input are the real terminal path. DSR is acknowledged
  // by xterm after parsing the LAST byte, not when the last page is fetched.
  const line = ('build: ' + '0123456789'.repeat(6)).slice(0, 62) + '\r\n';
  const stream = line.repeat(32768) + 'END-OF-REPLAY\x1b[6n';
  let started = 0;
  let cursor = 0, notify: ((id: string) => void) | undefined;
  daemonSdk.terminal.onOutput = listener => { notify = listener; return () => { notify = undefined; }; };
  const sessions = ['build', 'shell'].map(id => ({ id, title: id, cwd: repo, shell: 'sh', alive: true, cols: 80, rows: 24 }));
  store.setState({ loadTerminals: async () => {}, resizeTerminal: async () => {},
    terminalWorkspaceId: 'fixture', terminalOrder: sessions.map(s => s.id), activeTerminalId: 'build',
    terminalsById: Object.fromEntries(sessions.map(s => [s.id, s])),
    getTerminalHistoryPage: async (id, offset = 0) => {
      const size = id === 'build' ? cursor : 0, next = Math.min(size, offset + 65536);
      return { sessionId: id, cursor: size, nextOffset: next, data: stream.slice(offset, next), historySize: size,
        events: [], truncated: false, cols: 80, rows: 24 };
    },
    writeTerminal: async (id, data) => {
      if (id === 'build' && data === 'g') {
        started = performance.now();
        document.body.dataset.replayRenderer = document.querySelector<HTMLElement>('[data-terminal-renderer]')?.dataset.terminalRenderer;
        cursor = stream.length; notify?.(id);
      }
      if (id === 'build' && data.startsWith('\u001b[') && /^\[\d+;\d+R$/.test(data.slice(1))) {
        document.body.dataset.replayMs = String(performance.now() - started);
        document.body.dataset.parsed = String(cursor);
      }
      if (data === 'x') document.body.dataset.typed = id;
    },
  });
  root.render(<TerminalScene workspaceId="fixture" workspacePath={repo} sessionId={null} />);
}
switch (location.search.slice(1)) {
  case 'canvas': root.render(<Canvas />); break;
  case 'diff': git(); break;
  case 'terminal': terminal(); break;
  default: throw Error('Unknown fixture');
}
