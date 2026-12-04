/**
 * Structured decision card for `needs_you` items. Options answer in one click;
 * a question without options falls back to the free-text composer below the
 * timeline, so the card never renders an empty option row.
 */

import { useCallback, useState } from 'react';
import { UserCheck } from 'lucide-react';
import { Button } from '@openbitfun/ui';
import { useI18n } from '@/infrastructure/i18n';
import { useOrchestrationStore } from '@/core/orchestration/useOrchestrationStore';
import type { FlintItem, FlintItemQuestionOption } from '@/core/orchestration/types';
import './ItemsPanel.scss';

function QuestionOptionButton({
  itemId,
  questionId,
  option,
  disabled,
  onAnswer,
}: {
  itemId: string;
  questionId: string;
  option: FlintItemQuestionOption;
  disabled?: boolean;
  onAnswer: (itemId: string, questionId: string, optionLabel: string) => void;
}) {
  const { t } = useI18n('components');
  return (
    <Button
      size="xs"
      variant={option.recommended ? 'primary' : 'outline'}
      className="flint-items-panel__option-btn"
      disabled={disabled}
      data-testid="item-question-option"
      data-openbitfun-recommended={option.recommended ? 'true' : undefined}
      onClick={() => onAnswer(itemId, questionId, option.label)}
    >
      <span className="flint-items-panel__option-label">{option.label}</span>
      {option.description && (
        <span className="flint-items-panel__option-description">{option.description}</span>
      )}
      {option.recommended && (
        <span className="flint-items-panel__option-recommended">{t('itemsPanel.recommended')}</span>
      )}
    </Button>
  );
}

export function ItemDecisionCard({ item }: { item: FlintItem }) {
  const { t } = useI18n('components');
  const answerItemQuestion = useOrchestrationStore(state => state.answerItemQuestion);
  const [answeringQuestionId, setAnsweringQuestionId] = useState<string | null>(null);

  const handleAnswer = useCallback(async (id: string, qid: string, label: string) => {
    if (answeringQuestionId) return;
    setAnsweringQuestionId(qid);
    try {
      await answerItemQuestion(id, qid, label);
    } finally {
      setAnsweringQuestionId(null);
    }
  }, [answerItemQuestion, answeringQuestionId]);

  if (item.questions.length === 0) return null;

  return (
    <section
      className="flint-items-panel__decision-card"
      data-openbitfun-component="items-panel"
      data-openbitfun-part="decisionCard"
      data-testid="item-decision-card"
    >
      <h4 className="flint-items-panel__decision-title">
        <UserCheck size={13} aria-hidden="true" />
        <span>{t('itemsPanel.decisionTitle')}</span>
      </h4>
      {item.questions.map(question => {
        const options = question.options ?? [];
        return (
          <div
            key={question.id}
            className="flint-items-panel__question"
            data-openbitfun-component="items-panel"
            data-openbitfun-part="decisionQuestion"
          >
            <p className="flint-items-panel__question-prompt" data-openbitfun-component="items-panel" data-openbitfun-part="decisionPrompt">
              {question.prompt}
            </p>
            <div className="flint-items-panel__options" data-openbitfun-component="items-panel" data-openbitfun-part="decisionOptions">
              {options.map(option => (
                <QuestionOptionButton
                  key={option.label}
                  itemId={item.id}
                  questionId={question.id}
                  option={option}
                  disabled={answeringQuestionId === question.id}
                  onAnswer={(id, qid, label) => void handleAnswer(id, qid, label)}
                />
              ))}
              {options.length === 0 && (
                <p className="flint-items-panel__question-hint">{t('itemsPanel.question.freeTextHint')}</p>
              )}
            </div>
          </div>
        );
      })}
    </section>
  );
}
