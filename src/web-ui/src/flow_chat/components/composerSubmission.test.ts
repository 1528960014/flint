import { describe, expect, it } from 'vitest';

import { getComposerSubmissionText, getImageOnlyPrompt } from './composerSubmission';

const imagePrompt = 'Use the attached images as context.';

describe('composerSubmission', () => {
  it('enables and submits an image-only message with a non-empty prompt', () => {
    const imageOnlyMessage = getImageOnlyPrompt(1, imagePrompt);
    const text = getComposerSubmissionText('', '', imageOnlyMessage);

    expect(imageOnlyMessage).toBe(imagePrompt);
    expect(text).toBe(imagePrompt);
  });

  it('keeps truly empty input disabled', () => {
    expect(getImageOnlyPrompt(0, imagePrompt)).toBe('');
    expect(getComposerSubmissionText('   ', '', '')).toBe('');
  });

  it('prefers typed text over the image prompt', () => {
    expect(getComposerSubmissionText('  describe this  ', '', imagePrompt)).toBe('describe this');
  });

  it('uses an annotation prompt when there is annotation commentary', () => {
    expect(getComposerSubmissionText('', 'Please address these annotations.', '')).toBe(
      'Please address these annotations.',
    );
  });
});
