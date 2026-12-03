import { produce } from 'immer';
import { afterEach, expect, it, vi } from 'vitest';
import { createAudioClip, createCaptionClip, createProject, createTextClip, createVideoClip } from '../core/defaults';
import { CAPTION_PRESETS } from '../core/presets';
import { splitClip } from '../core/timeline';
import type { Asset, Project } from '../core/types';
import { Player } from './player';

function fixture() {
  const project = createProject('Edit while playing', '9:16');
  const speech: Asset = { id: 'speech', kind: 'video', name: 'Speech', mime: 'video/mp4',
    size: 100, duration: 10, width: 640, height: 480, hasAudio: true };
  const silent: Asset = { ...speech, id: 'silent', name: 'Silent', hasAudio: false };
  const music: Asset = { ...speech, id: 'music', kind: 'audio', name: 'Music', mime: 'audio/mp4', width: 0, height: 0 };
  project.assets = { speech, silent, music };
  project.tracks[0].clips.push(createVideoClip(speech), createVideoClip(silent, 10));
  project.tracks.push(
    { id: 'music-track', kind: 'audio', clips: [{ ...createAudioClip(music), duck: 0.6 }] },
    { id: 'titles', kind: 'overlay', clips: [
      createTextClip(0, 'First title'),
      createCaptionClip([{ t0: 0, t1: 1, text: 'Spoken' }], CAPTION_PRESETS[0]),
    ] },
  );
  return project;
}

function playing(project: Project) {
  vi.useFakeTimers();
  vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  const player = new Player();
  vi.spyOn(player.audio, 'unlock').mockImplementation(() => undefined);
  vi.spyOn(player.audio, 'heard').mockReturnValue(3.125);
  const start = vi.spyOn(player.audio, 'start').mockImplementation(() => undefined);
  player.setProject(project);
  player.play();
  expect(start).toHaveBeenCalledExactlyOnceWith(project, 0, player.pool, true);
  start.mockClear();
  const levels = vi.spyOn(player.audio, 'updateVolumes');
  return { player, start, levels };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('keeps the active mix when caption words and title style change', () => {
  const project = fixture();
  const { player, start } = playing(project);
  const edited = produce(project, (draft) => {
    const [title, caption] = draft.tracks[2].clips;
    if (title.kind !== 'text' || caption.kind !== 'caption') throw new Error('Expected title and captions');
    title.style.size = 0.08;
    caption.words[0].text = 'Corrected';
    title.duration = 25;
  });
  player.setProject(edited);
  expect(start).not.toHaveBeenCalled();
  expect(player.playing).toBe(true);
  expect(player.duration).toBe(25);
});

it('updates gain without restarting the positive-volume mix', () => {
  const project = fixture();
  const { player, start, levels } = playing(project);
  const edited = produce(project, (draft) => {
    const clip = draft.tracks[1].clips[0];
    if (clip.kind === 'audio') clip.volume = 0.75;
  });
  player.setProject(edited);
  expect(start).not.toHaveBeenCalled();
  expect(levels).toHaveBeenCalledExactlyOnceWith(expect.arrayContaining([
    expect.objectContaining({ clip: edited.tracks[1].clips[0], duck: 0.6 }),
  ]));
});

const audibilityEdits: [string, (project: Project, silent: boolean) => void][] = [
  ['zero volume', (p, silent) => { const clip = p.tracks[1].clips[0]; if (clip.kind === 'audio') clip.volume = silent ? 0 : 0.75; }],
  ['clip mute', (p, silent) => { const clip = p.tracks[1].clips[0]; if (clip.kind === 'audio') clip.muted = silent; }],
  ['track mute', (p, silent) => { p.tracks[1].muted = silent; }],
];

it.each(audibilityEdits)('remaps audible slots on %s and its reversal', (_name, update) => {
  const project = fixture();
  const { player, start } = playing(project);
  const audibility = vi.spyOn(player.audio, 'updateAudibility');
  // The track we silence is the ducked music, so changing it does not alter who ducks the other slots.
  const muted = produce(project, (draft) => update(draft, true));
  player.setProject(muted);
  expect(start).not.toHaveBeenCalled();
  expect(audibility).toHaveBeenLastCalledWith(muted, expect.arrayContaining([
    expect.objectContaining({ clip: muted.tracks[0].clips[0] }),
  ]), [0]);
  const restored = produce(muted, (draft) => update(draft, false));
  player.setProject(restored);
  expect(start).not.toHaveBeenCalled();
  expect(audibility).toHaveBeenLastCalledWith(restored, expect.arrayContaining([
    expect.objectContaining({ clip: restored.tracks[1].clips[0], duck: 0.6 }),
  ]), [0, undefined]);
});

const envelopeEdits: [string, boolean, (project: Project) => void][] = [
  ['clip fade', false, (p) => { const clip = p.tracks[1].clips[0]; if (clip.kind === 'audio') clip.fadeOut = 2; }],
  ['duck depth', false, (p) => { const clip = p.tracks[1].clips[0]; if (clip.kind === 'audio') clip.duck = 0.25; }],
  ['duck switch', true, (p) => { const clip = p.tracks[1].clips[0]; if (clip.kind === 'audio') clip.duck = 0; }],
  ['crossfade from a silent neighbor', false, (p) => {
    const clip = p.tracks[0].clips[1];
    if (clip.kind === 'video') clip.transitionIn = { type: 'fade', duration: 0.5 };
  }],
];

it.each(envelopeEdits)('updates automation in place on %s', (_name, remapDucks, update) => {
  const project = fixture();
  const { player, start } = playing(project);
  const envelopes = vi.spyOn(player.audio, 'updateEnvelopes');
  const edited = produce(project, update);
  player.setProject(edited);
  expect(start).not.toHaveBeenCalled();
  expect(envelopes).toHaveBeenCalledExactlyOnceWith(edited, expect.any(Array), remapDucks);
});

it('retains the music slots and refreshes their envelopes when a speaker is muted or restored', () => {
  const project = fixture();
  const { player, start } = playing(project);
  const audibility = vi.spyOn(player.audio, 'updateAudibility');
  const envelopes = vi.spyOn(player.audio, 'updateEnvelopes');
  const muted = produce(project, (draft) => {
    const clip = draft.tracks[0].clips[0];
    if (clip.kind === 'video') clip.muted = true;
  });
  player.setProject(muted);
  expect(start).not.toHaveBeenCalled();
  expect(audibility).toHaveBeenLastCalledWith(muted, expect.any(Array), [1]);
  expect(envelopes).toHaveBeenLastCalledWith(muted, expect.any(Array), true);
  player.setProject(project);
  expect(start).not.toHaveBeenCalled();
  expect(audibility).toHaveBeenLastCalledWith(project, expect.any(Array), [undefined, 0]);
  expect(envelopes).toHaveBeenLastCalledWith(project, expect.any(Array), true);
});

it('reuses unchanged audio occurrences after removing and restoring a duplicate ID', () => {
  const project = fixture();
  const first = project.tracks[1].clips[0];
  const backing = { ...createAudioClip(project.assets.music, 1), id: first.id, duck: 0.6 };
  project.tracks[1].clips.push(backing);
  const { player, start } = playing(project);
  const slots = vi.spyOn(player.audio, 'updateAudibility');
  const removed = produce(project, (draft) => { draft.tracks[1].clips.shift(); });
  player.setProject(removed);
  expect(start).not.toHaveBeenCalled();
  expect(slots).toHaveBeenLastCalledWith(removed, expect.any(Array), [0, 2]);
  player.setProject(project);
  expect(start).not.toHaveBeenCalled();
  expect(slots).toHaveBeenLastCalledWith(project, expect.any(Array), [0, undefined, 1]);
});

it('updates the surviving crossfade when an added or removed neighbor affects it', () => {
  const project = fixture();
  project.assets.silent.hasAudio = true;
  const neighbor = project.tracks[0].clips[1];
  if (neighbor.kind !== 'video') throw new Error('Expected a video clip');
  neighbor.transitionIn = { type: 'fade', duration: 0.5 };
  neighbor.guide = true;
  const { player, start } = playing(project);
  const envelopes = vi.spyOn(player.audio, 'updateEnvelopes');
  const removed = produce(project, (draft) => { draft.tracks[0].clips.pop(); });
  player.setProject(removed);
  expect(start).not.toHaveBeenCalled();
  expect(envelopes).toHaveBeenLastCalledWith(removed, expect.arrayContaining([
    expect.objectContaining({ clip: removed.tracks[0].clips[0], fadeOut: 0 }),
  ]), false);
  player.setProject(project);
  expect(start).not.toHaveBeenCalled();
  expect(envelopes).toHaveBeenLastCalledWith(project, expect.arrayContaining([
    expect.objectContaining({ clip: project.tracks[0].clips[0], fadeOut: 0.5 }),
  ]), false);
});

it('retains the future half across successive splits and applies later volume and mute to it', () => {
  const project = produce(fixture(), (draft) => {
    const clip = draft.tracks[1].clips[0];
    if (clip.kind === 'audio') clip.duck = 0;
  });
  const { player, start, levels } = playing(project);
  const clock = vi.spyOn(player.audio, 'now').mockReturnValue(3.125);
  const mapping = vi.spyOn(player.audio, 'updateAudibility');
  const stop = vi.spyOn(player.audio, 'stop');
  const first = produce(project, (draft) => { splitClip(draft, project.tracks[1].clips[0].id, 3); });
  player.setProject(first);
  expect(start).not.toHaveBeenCalled();
  expect(mapping).toHaveBeenLastCalledWith(first, expect.any(Array), [0, undefined, 1]);

  clock.mockReturnValue(6.125);
  const second = produce(first, (draft) => { splitClip(draft, first.tracks[1].clips[1].id, 6); });
  player.setProject(second);
  expect(start).not.toHaveBeenCalled();
  expect(mapping).toHaveBeenLastCalledWith(second, expect.any(Array), [0, 1, undefined, 2]);
  const quieter = produce(second, (draft) => {
    const clip = draft.tracks[1].clips[2];
    if (clip.kind === 'audio') clip.volume = 0.5;
  });
  player.setProject(quieter);
  expect(levels).toHaveBeenLastCalledWith(expect.arrayContaining([
    expect.objectContaining({ clip: quieter.tracks[1].clips[2] }),
  ]));
  const muted = produce(quieter, (draft) => {
    const clip = draft.tracks[1].clips[2];
    if (clip.kind === 'audio') clip.muted = true;
  });
  player.setProject(muted);
  expect(start).not.toHaveBeenCalled();
  expect(mapping).toHaveBeenLastCalledWith(muted, expect.any(Array), [0, 1, 2]);
  player.pause();
  expect(stop).toHaveBeenCalledOnce();
});

it.each(['fade', 'ducking'] as const)('retains the right source and refreshes the envelope across split and undo with %s', (effect) => {
  const project = produce(fixture(), (draft) => {
    const clip = draft.tracks[1].clips[0];
    if (clip.kind === 'audio' && effect === 'fade') {
      clip.duck = 0;
      clip.fadeIn = 4;
    }
  });
  const { player, start } = playing(project);
  vi.spyOn(player.audio, 'now').mockReturnValue(3.125);
  const mapping = vi.spyOn(player.audio, 'updateAudibility');
  const envelopes = vi.spyOn(player.audio, 'updateEnvelopes');
  const split = produce(project, (draft) => { splitClip(draft, project.tracks[1].clips[0].id, 3); });
  player.setProject(split);
  expect(mapping).toHaveBeenLastCalledWith(split, expect.any(Array), [0, undefined, 1]);
  player.setProject(project);
  expect(mapping).toHaveBeenLastCalledWith(project, expect.any(Array), [0, 2]);
  expect(start).not.toHaveBeenCalled();
  expect(envelopes).toHaveBeenCalledTimes(2);
  expect(envelopes).toHaveBeenLastCalledWith(project, expect.any(Array), effect === 'fade');
});

it.each(['future cut', 'different source mapping', 'speed curve'] as const)('replaces only the edited branches on a split with %s', (reason) => {
  const project = produce(fixture(), (draft) => {
    const clip = draft.tracks[1].clips[0];
    if (clip.kind === 'audio') {
      clip.duck = 0;
      if (reason === 'speed curve') clip.curve = [1, 2, 1];
    }
  });
  const { player, start } = playing(project);
  const mapping = vi.spyOn(player.audio, 'updateAudibility');
  vi.spyOn(player.audio, 'now').mockReturnValue(reason === 'future cut' ? 2 : 3.125);
  const edited = produce(project, (draft) => {
    splitClip(draft, project.tracks[1].clips[0].id, 3);
    const right = draft.tracks[1].clips[1];
    if (reason === 'different source mapping' && right.kind === 'audio') right.in += 0.001;
  });
  player.setProject(edited);
  expect(start).not.toHaveBeenCalled();
  expect(mapping).toHaveBeenLastCalledWith(edited, expect.any(Array), [0, undefined, undefined]);
});

const audioChanges: [string, (draft: Project) => void, (number | undefined)[]][] = [
  ['mute and change an unknown field', (p) => { const clip = p.tracks[1].clips[0]; if (clip.kind === 'audio') Object.assign(clip, { muted: true, newSoundField: true }); }, [0]],
  ['non-finite clip volume', (p) => { const clip = p.tracks[1].clips[0]; if (clip.kind === 'audio') clip.volume = Infinity; }, [0, undefined]],
  ['volume and an unknown field', (p) => { const clip = p.tracks[1].clips[0]; if (clip.kind === 'audio') Object.assign(clip, { volume: 0.75, newSoundField: true }); }, [0, undefined]],
  ['remove a clip and retime another', (p) => { p.tracks[1].clips.pop(); p.tracks[0].clips[0].duration = 9; }, [undefined]],
  ['replace the referenced asset', (p) => { p.assets.music = { ...p.assets.music, size: 200 }; }, [0, undefined]],
  ['switch the source asset', (p) => { const clip = p.tracks[0].clips[0]; if (clip.kind === 'video') clip.assetId = 'music'; }, [undefined, 1]],
  ['exclude the speaker as a guide', (p) => { const clip = p.tracks[0].clips[0]; if (clip.kind === 'video') clip.guide = true; }, [undefined, 1]],
];

it.each(audioChanges)('only replaces changed sources after an edit to %s', (_name, update, expectedSlots) => {
  const project = fixture();
  const { player, start } = playing(project);
  const mapping = vi.spyOn(player.audio, 'updateAudibility');
  const edited = produce(project, update);
  player.setProject(edited);
  expect(start).not.toHaveBeenCalled();
  expect(mapping).toHaveBeenLastCalledWith(edited, expect.any(Array), expectedSlots);
});

it('restarts from the heard time when switching projects', () => {
  const project = fixture();
  const { player, start } = playing(project);
  const edited = produce(project, (draft) => { draft.id = 'different-project'; });
  player.setProject(edited);
  expect(start).toHaveBeenCalledExactlyOnceWith(edited, 3.125, player.pool);
});
