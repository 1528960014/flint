/**
 * OrchestrationLoadError — shared failure state for the initial store pulls
 * (items and background workers). Without it a failed IPC call renders as an
 * empty surface, which reads as "nothing here" instead of "load failed".
 */

import React from 'react';

interface OrchestrationLoadErrorProps {
  label: string;
  retryLabel: string;
  onRetry: () => void;
  testId: string;
  className?: string;
}

const OrchestrationLoadError: React.FC<OrchestrationLoadErrorProps> = ({
  label,
  retryLabel,
  onRetry,
  testId,
  className,
}) => (
  <div
    className={className ? `flint-orchestration-load-error ${className}` : 'flint-orchestration-load-error'}
    role="alert"
    data-openbitfun-component="orchestration-load-error"
    data-openbitfun-part="root"
    data-testid={testId}
  >
    <p className="flint-orchestration-load-error__title">{label}</p>
    <button
      type="button"
      className="flint-orchestration-load-error__retry"
      data-testid={`${testId}-retry`}
      onClick={onRetry}
    >
      {retryLabel}
    </button>
  </div>
);

export default OrchestrationLoadError;
