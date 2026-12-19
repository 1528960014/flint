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
import { SettingsPage } from '../shared/SettingsPage';
import { VoiceInputSettingsSection } from './VoiceInputSettingsSection';

const MediaVoiceSettingsPage: React.FC = () => {
  const { t: tMedia } = useTranslation('settings/media');
  const imageSettings = useImageGenerationSettings();

  return (
    <SettingsPage pageId="ai.media">
      <ConfigPageSectionStack>
        <VoiceInputSettingsSection />

        <ConfigPageSection title={tMedia('title')} description={tMedia('subtitle')}>
          <ImageGenerationAcquisitionRow settings={imageSettings} />
          <ImageGenerationDefaultSlot settings={imageSettings} />
        </ConfigPageSection>
      </ConfigPageSectionStack>

      <ImageGenerationDialogs settings={imageSettings} />
    </SettingsPage>
  );
};

export default MediaVoiceSettingsPage;
