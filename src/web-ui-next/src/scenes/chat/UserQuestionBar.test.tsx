import { syncInteractionSnapshot } from '@/domains/chat-engine/sessionInteractions';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { daemonSdk } from '@/daemon-sdk';
import { ChatStreamCoordinator, sendChatMessage } from '@/domains/chat-engine';
import { useChatInteractionStore as interactions } from '@/domains/stores/chatInteractionStore';
import { useChatStreamStore as stream } from '@/domains/stores/chatStreamStore';
import { UserQuestionBar } from './UserQuestionBar';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  stream.getState().clearSession('s');
  interactions.getState().resetAll();
});

it('deduplicates native aliases, restores scoped questions and retains answers on a refused receipt', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const row = { sessionId: 's', toolId: 'tool', questions: [
    { question: 'Pick any', multiSelect: true, options: [{ label: 'A' }, { label: 'B' }] },
    { question: 'Why?', options: [] },
  ] };
  const coordinator = new ChatStreamCoordinator();
  coordinator.handleEvent('agentic://user-question-required', row);
  coordinator.handleEvent('backend-event-toolawaitinguserinput', row);
  expect(interactions.getState().questionOrder).toEqual(['tool']);
  for (const id of ['other', 's']) {
    syncInteractionSnapshot(id, { sessionId: id, userQuestions: { revision: 8, questions: [] } });
    expect(interactions.getState().questionOrder).toHaveLength(id === 's' ? 0 : 1);
  }
  syncInteractionSnapshot('s', { sessionId: 's', userQuestions: { revision: 9, questions: [row] } });
  expect(stream.getState().sessionsById.s?.phase).toBe('waiting_question');
  const answer = vi.spyOn(daemonSdk.chat, 'answerUserQuestion')
    .mockResolvedValueOnce({ success: true, resolved: false, toolId: 'tool' })
    .mockResolvedValueOnce({ success: true, resolved: true, toolId: 'tool' });
  const el = document.createElement('div');
  document.body.appendChild(el);
  const root = createRoot(el);
  try {
    await act(async () => root.render(<UserQuestionBar sessionId="s" />));
    el.querySelectorAll('input[type="checkbox"]').forEach(input => { (input as HTMLInputElement).checked = true; });
    el.querySelector<HTMLInputElement>('[aria-label="Why?"]')!.value = 'because';
    const submit = () => act(async () => { el.querySelector<HTMLButtonElement>('button[type="submit"]')!.click(); });
    await submit();
    expect(answer).toHaveBeenCalledWith({ sessionId: 's', toolId: 'tool', cancelled: false, answers: { 0: ['A', 'B'], 1: 'because' } });
    expect(el.querySelector('[role="alert"]')).not.toBeNull();
    expect(interactions.getState().questionOrder).toEqual(['tool']);
    await submit();
    expect(el.querySelector('form')).toBeNull();
    expect(stream.getState().sessionsById.s?.phase).toBe('idle');
  } finally {
    await act(async () => root.unmount());
    el.remove();
    coordinator.stop();
  }
});

it('does not clear the composer on rejection or clear a later edit on admission', async () => {
  interactions.getState().setDraftText('s', 'hello');
  const start = vi.spyOn(daemonSdk.chat, 'startTurn').mockResolvedValueOnce({ success: false, message: 'offline' });
  await sendChatMessage({ sessionId: 's', content: 'hello' });
  expect(interactions.getState().draftsBySession.s?.text).toBe('hello');
  start.mockImplementationOnce(async () => {
    interactions.getState().setDraftText('s', 'next draft');
    return { success: true, message: 'started' };
  });
  await sendChatMessage({ sessionId: 's', content: 'hello' });
  expect(interactions.getState().draftsBySession.s?.text).toBe('next draft');
});
