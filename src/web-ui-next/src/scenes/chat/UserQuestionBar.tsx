import { useState, type FormEvent } from 'react';
import { answerSessionQuestion } from '@/domains/chat-engine/sessionInteractions';
import { useChatInteractionStore, type PendingQuestionItem } from '@/domains/stores/chatInteractionStore';
import { Button, Input } from '@/ui';

function QuestionForm({ item }: { item: PendingQuestionItem }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const respond = async (answers: Record<string, string | string[]>, cancelled = false) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await answerSessionQuestion(item, answers, cancelled);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const answers: Record<string, string | string[]> = {};
    for (const [i, question] of item.questions.entries()) {
      const custom = String(data.get('text-' + i) ?? '').trim();
      const choices = data.getAll('choice-' + i).map(String);
      if (!custom && !choices.length) {
        setError('请回答每个问题后再提交。');
        return;
      }
      answers[i] = question.multiSelect ? [...choices, ...(custom ? [custom] : [])] : custom || choices[0]!;
    }
    void respond(answers);
  };
  return (
    <form aria-label="待回答问题" onSubmit={submit} className="mx-auto mb-2 max-h-72 w-full max-w-3xl overflow-auto rounded-xl border-[length:var(--flint-hairline)] border-border bg-surface p-3.5 text-sm shadow-control">
      {item.questions.map((q, i) => (
        <fieldset key={i} disabled={busy} className="mb-2 space-y-1">
          <legend className="font-medium">{q.question}</legend>
          {q.options.map((label, k) => <label key={k} className="mr-3 inline-flex items-center gap-1">
            <input type={q.multiSelect ? 'checkbox' : 'radio'} name={'choice-' + i} value={label} />{label}
          </label>)}
          <Input name={'text-' + i} aria-label={q.question} placeholder={q.options.length ? '也可以输入自己的回答' : '输入回答'} />
        </fieldset>
      ))}
      {error && <p role="alert" className="text-danger">{error}</p>}
      <div className="flex justify-end gap-2">
        <Button size="sm" type="button" disabled={busy} onClick={() => void respond({}, true)}>跳过问题</Button>
        <Button size="sm" type="submit" variant="primary" disabled={busy}>提交回答</Button>
      </div>
    </form>
  );
}

export function UserQuestionBar({ sessionId }: { sessionId: string }) {
  const item = useChatInteractionStore(s => {
    const id = s.questionOrder.find(id => s.pendingQuestionsById[id]?.sessionId === sessionId);
    return id ? s.pendingQuestionsById[id] : null;
  });
  return item ? <QuestionForm key={item.questionId} item={item} /> : null;
}
