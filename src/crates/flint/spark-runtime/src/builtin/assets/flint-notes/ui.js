const STORAGE_KEY = 'flint.spark.notes.content';
const DEFAULT_TEXT = '# 灵感草稿纸\n\n- 随手记录想法、待办或临时代码片段\n- 支持一键发给当前助理，或沉淀到 Memory 2.0\n';

function loadText() {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    return saved !== null ? saved : DEFAULT_TEXT;
  } catch (_e) {
    return DEFAULT_TEXT;
  }
}

function saveText(value) {
  try {
    localStorage.setItem(STORAGE_KEY, value);
  } catch (_e) {}
}

function boot() {
  const editor = document.getElementById('notes-editor');
  const status = document.getElementById('notes-status');
  if (!editor) return;

  const syncStatus = (extra) => {
    if (!status) return;
    status.textContent = extra ? `${editor.value.length} 字 · ${extra}` : `${editor.value.length} 字 · 自动保存`;
  };

  editor.value = loadText();
  syncStatus();

  editor.addEventListener('input', () => {
    saveText(editor.value);
    syncStatus();
  });

  document.getElementById('btn-tile')?.addEventListener('click', () => {
    window.sparkSurface?.mountTile({ title: '灵感草稿纸' }).catch(() => {});
  });

  document.getElementById('btn-send')?.addEventListener('click', async () => {
    const clean = editor.value.trim();
    if (!clean) return;
    try {
      await window.sparkSurface?.sendToChat(clean);
      window.sparkUI?.toast('已发给当前助理', 'success');
      syncStatus('已发送');
    } catch (err) {
      window.sparkUI?.toast(String(err.message || err), 'error');
    }
  });

  document.getElementById('btn-memory')?.addEventListener('click', async () => {
    const clean = editor.value.trim();
    if (!clean) return;
    try {
      await window.sparkSurface?.saveMemory(clean, { tags: ['scratchpad', 'flint-notes'] });
      window.sparkUI?.toast('已存入 Memory 2.0', 'success');
      syncStatus('已存记忆');
    } catch (err) {
      window.sparkUI?.toast(String(err.message || err), 'error');
    }
  });

  window.sparkAgentTools?.register({
    appId: 'builtin-flint-notes',
    observe: () => ({ length: editor.value.length, content: editor.value }),
    tools: {
      'notes.focus': () => { editor.focus(); return { focused: true }; },
      'notes.read': () => ({ content: editor.value }),
      'notes.append': (p) => {
        const chunk = String(p?.text ?? '').trim();
        if (!chunk) return { ok: false, error: 'text is required' };
        editor.value = editor.value.trimEnd() ? `${editor.value.trimEnd()}\n- ${chunk}\n` : `${chunk}\n`;
        saveText(editor.value);
        syncStatus('AI 已追加');
        return { ok: true, length: editor.value.length };
      },
      'notes.replace': (p) => {
        editor.value = String(p?.text ?? '');
        saveText(editor.value);
        syncStatus('AI 已更新');
        return { ok: true, length: editor.value.length };
      },
    },
  });
}

boot();
