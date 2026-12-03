import { useEffect, useState } from 'react';
import { serverSpeechAvailable, type ServerSpeechPhase } from '../engine/serverSpeech';
import { t } from '../lib/i18n';
import { Chips } from './controls';

export const SERVER_SPEECH_LABELS: Record<ServerSpeechPhase | 'prepare', string> = {
  prepare: 'Preparing the sound…',
  upload: 'Uploading audio…',
  queued: 'Waiting for the server…',
  running: 'Recognizing Russian speech on the server…',
};

export function useSpeechExecution() {
  const [availability, setAvailability] = useState<boolean | null>(null);
  const [execution, setExecution] = useState<'device' | 'server'>('device');
  useEffect(() => {
    const ac = new AbortController();
    void serverSpeechAvailable(ac.signal).then((available) => {
      if (!ac.signal.aborted) setAvailability(available);
    });
    return () => ac.abort();
  }, []);
  return { availability, execution, setExecution };
}

export function SpeechExecutionPicker({ choice, label }: { choice: ReturnType<typeof useSpeechExecution>; label: string }) {
  return (
    <>
      {choice.availability ? (
        <>
          <h3>{label}</h3>
          <Chips even options={['device', 'server'] as const} value={choice.execution} onChange={choice.setExecution}
            label={label} render={(where) => where === 'device' ? t('On this device') : t('On the server')} />
        </>
      ) : choice.availability === false && <p className="ck-hint">{t('Server recognition is unavailable. You can process speech on this device.')}</p>}
    </>
  );
}
