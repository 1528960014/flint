import React from 'react';
import { useTranslation } from 'react-i18next';
import {
  ConfigPageSection,
  ConfigPageSectionStack,
} from '@/infrastructure/config/components/common';
import {
  ImageGenerationAcquisitionRow,
  ImageGenerationDefaultSlot,
  ImageGenerationDialogs,
} from '@/infrastructure/config/components/image-generation/ImageGenerationSection';
import { useImageGenerationSettings } from '@/infrastructure/config/components/image-generation/useImageGenerationSettings';
import { useSettingsSectionAnchor } from '../shared/useSettingsSectionAnchor';
import { SettingsPage } from '../shared/SettingsPage';
import { VoiceInputSettingsSection } from './VoiceInputSettingsSection';

export const MediaVoiceSection: React.FC = () => {
  const { t: tMedia } = useTranslation('settings/media');
  const voiceAnchor = useSettingsSectionAnchor('voice-input');
  const imageAnchor = useSettingsSectionAnchor('image-generation');
  const imageSettings = useImageGenerationSettings();

  return (
    <>
      <ConfigPageSectionStack>
        <div id={voiceAnchor}>
          <VoiceInputSettingsSection />
        </div>

        <ConfigPageSection id={imageAnchor} title={tMedia('title')} description={tMedia('subtitle')}>
          <ImageGenerationAcquisitionRow settings={imageSettings} />
          <ImageGenerationDefaultSlot settings={imageSettings} />
        </ConfigPageSection>
      </ConfigPageSectionStack>

      <ImageGenerationDialogs settings={imageSettings} />
    </>
  );
};

const MediaVoiceSettingsPage: React.FC = () => (
  <SettingsPage pageId="ai.session" hideSubtitle>
    <MediaVoiceSection />
  </SettingsPage>
);

export default MediaVoiceSettingsPage;
