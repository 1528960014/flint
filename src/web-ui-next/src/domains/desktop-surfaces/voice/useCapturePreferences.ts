import { useCallback, useEffect, useState } from 'react';
import { canCaptureDesktopVoice, readCapturePreferences, watchVoiceConfiguration } from './voiceRuntime';
import type { VoiceCaptureSettings } from './dictation';

/** No model downloads, audio access or hidden polling when mounting the slot.
 * A config event invalidates the snapshot; a late read cannot reinstate it. */
export function useCapturePreferences(active: boolean) {
  const [settings, setSettings] = useState<VoiceCaptureSettings | null>(null);
  const [error, setError] = useState(false);
  const [version, setVersion] = useState(0);
  const retry = useCallback(() => setVersion(v => v + 1), []);
  useEffect(() => {
    if (!active || !canCaptureDesktopVoice()) { setSettings(null); setError(false); return; }
    let current: AbortController | undefined;
    const refresh = () => {
      current?.abort();
      const request = current = new AbortController();
      setSettings(null);
      setError(false);
      void readCapturePreferences(request.signal).then(snapshot => {
        if (!request.signal.aborted) setSettings(snapshot);
      }).catch(() => { if (!request.signal.aborted) setError(true); });
    };
    const off = watchVoiceConfiguration(refresh);
    refresh();
    return () => { current?.abort(); off(); };
  }, [active, version]);
  return { settings, error, retry };
}
