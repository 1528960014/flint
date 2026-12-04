/**
 * Composer text that is actually sent to the backend.
 *
 * Images and annotations ride out of band, so a composer with an attachment and
 * no typed text still needs a non-empty prompt. Keeping that derivation here
 * makes the send-button predicate and the submission path share one rule.
 */
export function getImageOnlyPrompt(imageCount: number, prompt: string): string {
  return imageCount > 0 ? prompt : '';
}

export function getComposerSubmissionText(
  value: string,
  annotationOnlyMessage: string,
  imageOnlyMessage: string,
): string {
  return (value.trim() || annotationOnlyMessage || imageOnlyMessage).trim();
}
