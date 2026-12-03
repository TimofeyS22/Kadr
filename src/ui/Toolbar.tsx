import {
  Activity, ArrowRightToLine, TrianglesCenterlineDashedVertical, Pipette, AudioLines, Bell, Check, Clapperboard, CopyCheck, Disc3, EyeOff, Zap, ScanFace, Captions, CircleDashed, Copy, Crop, Film, Frame, Gauge, Layers, Layers3, Mic, Move, Music, PersonStanding, Rewind, Scissors,
  LayoutGrid, SlidersHorizontal, Smile, Snowflake, Sparkles, Trash2, Type, Video, Volume2, WandSparkles, X,
  type LucideIcon,
} from 'lucide-react';
import { useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { findClip } from '../core/timeline';
import { useEditor, type SheetId } from '../state/store';
import {
  addMedia, addText, autoReframe, deleteMulti, deleteSelected, detachSelectedAudio, duplicateMulti, duplicateSelected, freezeFrame, multiToPlayhead, reverseSelected,
  preloadVision, splitAtPlayhead, startCaptions, toggleCutout, toggleFlip,
} from './actions';
import { t } from '../lib/i18n';
// Chetko, stage Ч4 release 3 (docs/17): the ribbon of the system. The order, the names and the groups are those of 1.7.1;
// `toolbar`, `tool` and `tool-back` stay as hooks for the tests and the iPhone scripts.
import { Ribbon, Tool as ToolButton } from './ck/controls';
import { Sheet } from './ck/Sheet';
import { useMedia } from './controls';
import './desktop-toolbar.css';

/** `on`: the tool has changed the piece (said as «изменено»). `pressed`: the tool is itself a switch, one tap turns it on and off. */
interface Tool { icon: LucideIcon; label: string; run: () => void; danger?: boolean; on?: boolean; pressed?: boolean; disabled?: boolean }

interface ToolGroup {
  title: string;
  tools: Tool[];
  compact: number;
  wide: number;
}

const group = (title: string, tools: Tool[], compact = tools.length, wide = compact): ToolGroup => ({ title, tools, compact, wide });

const button = (x: Tool, desktop?: 'compact' | 'wide' | 'catalog', onClick = x.run) => (
  <ToolButton key={x.label} hook="tool" icon={<x.icon aria-hidden />} label={x.label} danger={x.danger} on={x.on} onNote={t('changed')}
    pressed={x.pressed} disabled={x.disabled} onClick={onClick} data-desktop-tool={desktop} />
);

const DESKTOP_TOOLBAR = '(min-width: 900px) and (hover: hover) and (pointer: fine)';

/** Safari's keyboard setting can skip buttons on Tab. Keep every catalog action reachable while the dialog is open. */
function moveCatalogFocus(e: KeyboardEvent<HTMLElement>) {
  if (e.key !== 'Tab' || e.altKey || e.ctrlKey || e.metaKey || e.nativeEvent.isComposing) return;
  const buttons = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
  const current = buttons.findIndex(button => button === document.activeElement);
  const step = e.shiftKey ? -1 : 1;
  const next = current === -1
    ? (e.shiftKey ? buttons.at(-1) : buttons[0])
    : buttons[(current + step + buttons.length) % buttons.length];
  if (!next) return;
  e.preventDefault();
  next.focus();
}

function AllTools({ open, onClose, groups }: { open: boolean; onClose: () => void; groups: ToolGroup[] }) {
  // Put the desktop dialog next to the whole editor so the sheet's inert handling covers the header and preview.
  const desktop = useMedia(DESKTOP_TOOLBAR);
  const host = desktop ? document.querySelector('.ck-editor') : null;
  const panel = (
    <Sheet open={open} title={t('All tools')} closeLabel={t('Close')} closeIcon={<X aria-hidden />} onClose={onClose}
      onKeyDown={desktop ? moveCatalogFocus : undefined}>
      <div className="ck-editor-all">
        {open && groups.map(({ title, tools }) => (
          <div className="ck-toolgrid" key={title}>
            <h3 className="ck-desktop-tool-heading">{t(title)}</h3>
            {tools.map(x => button(x, undefined, () => { onClose(); x.run(); }))}
          </div>
        ))}
      </div>
    </Sheet>
  );
  return host ? createPortal(panel, host) : panel;
}

function AllToolsButton({ onClick }: { onClick: () => void }) {
  return <ToolButton icon={<LayoutGrid aria-hidden />} label={t('All')} aria-label={t('All tools')} aria-haspopup="dialog"
    data-desktop-label={t('All tools')} onClick={onClick} />;
}

const sheet = (id: SheetId) => () => useEditor.getState().openSheet(id);

/**
 * A ref for the group of Cutout and Hide faces: scrolled into sight in the ribbon, it starts the vision runtime's
 * download (SW-L-3). In sight from the start — a wide screen — it does not: that is only a picked clip.
 */
const whenScrolledTo = (el: HTMLDivElement | null) => {
  if (!el || typeof IntersectionObserver === 'undefined') return;
  let first = true;
  const io = new IntersectionObserver(([e]) => {
    const was = first;
    first = false;
    if (!e?.isIntersecting) return;
    io.disconnect();
    if (!was) preloadVision();
  }, { threshold: 0.5 });
  io.observe(el);
  return () => io.disconnect();
};

export function Toolbar() {
  const [all, setAll] = useState(false);
  const clip = useEditor((s) => (s.project && s.selection ? findClip(s.project, s.selection)?.clip ?? null : null));
  const kind = clip?.kind ?? null;
  const multi = useEditor((s) => s.multi);
  const project = useEditor((s) => s.project);
  if (multi) {
    const live = project ? multi.filter((id) => findClip(project, id)) : []; // undo may have removed some
    const off = !live.length;
    const edit = group('Selected clips', [
      { icon: Trash2, label: t('Delete'), danger: true, disabled: off, run: deleteMulti },
      { icon: Copy, label: t('Duplicate'), disabled: off, run: duplicateMulti },
      { icon: ArrowRightToLine, label: t('To playhead'), disabled: off, run: multiToPlayhead },
    ]);
    return (
      <>
        <Ribbon label={t('Tools')} hook="toolbar multi"
          start={<ToolButton hook="tool" icon={<Check aria-hidden />} label={t('Done')} aria-label={t('Done: finish selecting')} onClick={() => useEditor.getState().setMulti(null)} />}
          end={<AllToolsButton onClick={() => setAll(true)} />}>
          <span className="ck-editor-count" role="status">{t('{n} selected', { n: live.length })}</span>
          <div className="ck-ribbon-group">{edit.tools.map(x => button(x, 'compact'))}</div>
        </Ribbon>
        <AllTools open={all} onClose={() => setAll(false)} groups={[edit]} />
      </>
    );
  }
  const split: Tool = { icon: Scissors, label: t('Split'), run: splitAtPlayhead };
  const dup: Tool = { icon: Copy, label: t('Duplicate'), run: duplicateSelected };
  const del: Tool = { icon: Trash2, label: t('Delete'), run: deleteSelected, danger: true };
  const pick: Tool = { icon: CopyCheck, label: t('Select several'), run: () => { const s = useEditor.getState(); s.setMulti(s.selection ? [s.selection] : []); } };
  const look: Tool[] = [
    { icon: SlidersHorizontal, label: t('Adjust'), run: sheet('adjust') },
    { icon: Sparkles, label: t('Filters'), run: sheet('filters') },
    { icon: Move, label: t('Transform'), run: sheet('transform') },
  ];
  const crop: Tool = { icon: Crop, label: t('Crop'), run: sheet('crop') };
  // Layers (v1.6) for clips over the main video: what is drawn over what.
  const onTop = !!(clip && project && findClip(project, clip.id)?.track.kind === 'overlay');
  const layers: Tool[] = onTop ? [{ icon: Layers3, label: t('Layers'), run: sheet('layers') }] : [];
  const pauses: Tool = { icon: WandSparkles, label: t('Remove pauses'), run: sheet('pauses') };
  const mask: Tool = { icon: CircleDashed, label: t('Mask'), run: sheet('mask'), on: !!(clip && 'mask' in clip && clip.mask) };
  const fx: Tool = { icon: Zap, label: t('Effects'), run: sheet('effects'), on: !!(clip && 'effect' in clip && clip.effect) };
  const hide: Tool = { icon: EyeOff, label: t('Hide faces'), run: sheet('privacy'), on: !!(clip && 'privacy' in clip && clip.privacy && (clip.privacy.faces || clip.privacy.areas.length)) };
  const cutout: Tool = { icon: PersonStanding, label: t('Cutout'), run: () => void toggleCutout(), pressed: !!(clip && 'removeBg' in clip && clip.removeBg) };
  const mirror: Tool = { icon: TrianglesCenterlineDashedVertical, label: t('Mirror'), run: () => toggleFlip('x'), pressed: !!(clip && 'flipX' in clip && clip.flipX) };
  // Next to Cutout, where people look for it (it used to sit at the bottom of Transform, docs/09 Q3).
  const chroma: Tool = { icon: Pipette, label: t('Chroma key'), run: sheet('chroma'), on: !!(clip && 'chroma' in clip && clip.chroma.enabled) };
  // One tap: captions for the whole timeline, every video (v1.3); existing captions open for editing.
  const captions: Tool = { icon: Captions, label: t('Captions'), run: startCaptions };
  const sound: Tool[] = [
    { icon: Gauge, label: t('Speed'), run: sheet('speed') },
    { icon: Volume2, label: t('Volume'), run: sheet('volume') },
    { icon: AudioLines, label: t('Voice'), run: sheet('voice'), on: !!(clip && 'voice' in clip && clip.voice) },
  ];

  const autoReframeTool: Tool = { icon: ScanFace, label: t('Auto reframe'), run: () => void autoReframe() };
  const freeze: Tool = { icon: Snowflake, label: t('Freeze'), run: () => void freezeFrame() };
  const reverse: Tool = { icon: Rewind, label: t('Reverse'), run: () => void reverseSelected(), on: !!(clip?.kind === 'video' && clip.reversedFrom) };
  const extract: Tool = { icon: AudioLines, label: t('Extract audio'), run: detachSelectedAudio };
  const beat: Tool = { icon: Activity, label: t('Beat'), run: sheet('beats'), on: !!clip && clip.kind === 'audio' && !!useEditor.getState().project?.assets[clip.assetId]?.beats };
  const [adjust, filters, transform] = look;

  // In groups, what is used most first: the first screen of a phone holds five tools (audit V-165).
  let groups: ToolGroup[];
  switch (kind) {
    case 'video': groups = [
      group('Clip edits', [split, dup, del]),
      group('Sound and captions', [...sound, captions, pauses], 4),
      group('Picture', [crop, mirror, transform, ...layers, adjust, filters, fx], 1, 4),
      group('Masks and privacy', [mask, hide, cutout, chroma, autoReframeTool], 0),
      group('Clip utilities', [freeze, reverse, extract, pick], 0),
    ]; break;
    case 'image': groups = [
      group('Clip edits', [split, dup, del]),
      group('Picture', [crop, mirror, transform, ...layers, adjust, filters, fx], 4, 6),
      group('Masks and privacy', [mask, hide, cutout, chroma, pick], 0, 2),
    ]; break;
    case 'audio': groups = [
      group('Clip edits', [split, dup, del]),
      group('Sound and captions', [...sound, beat, captions, pauses, pick], 5, 7),
    ]; break;
    case 'text': groups = [
      group('Text and placement', [{ icon: Type, label: t('Edit text'), run: sheet('text') }, transform, ...layers]),
      group('Clip edits', [split, dup, del, pick]),
    ]; break;
    case 'caption': groups = [
      group('Text and placement', [{ icon: Captions, label: t('Edit captions'), run: sheet('captionEdit') }, transform, ...layers]),
      group('Clip edits', [split, del, pick]),
    ]; break;
    default: groups = [
      group('Build the project', [
        { icon: Clapperboard, label: t('Reel in 1 tap'), run: sheet('reel') },
        { icon: Film, label: t('Media'), run: () => void addMedia('main') },
        captions,
        { icon: Type, label: t('Text'), run: addText },
        { icon: Disc3, label: t('Music'), run: sheet('music') },
      ]),
      group('Layers and sound', [
        { icon: Layers, label: t('Overlay'), run: () => void addMedia('overlay') },
        { icon: Smile, label: t('Stickers'), run: sheet('stickers') },
        { icon: Bell, label: t('Sounds'), run: sheet('sfx') },
        { icon: Music, label: t('Audio'), run: () => void addMedia('audio') },
      ], 3, 4),
      group('Capture and canvas', [
        { icon: Video, label: t('Camera'), run: sheet('camera') },
        { icon: Mic, label: t('Record'), run: sheet('voiceover') },
        { icon: Frame, label: t('Canvas'), run: sheet('canvas') },
      ], 0, 3),
    ];
  }

  // «Все»: the whole panel with names, a sheet away (audit UI-5: 23 tools in one row, four of them in sight). A tool
  // runs in the same tap that chose it, so a file picker it opens still counts as the person's own act.
  return (
    <>
      <Ribbon label={t('Tools')} hook="toolbar"
        start={kind ? <ToolButton hook="tool tool-back" icon={<X aria-hidden />} label={t('Back')} aria-label={t('Back: close tools')} onClick={() => useEditor.getState().select(null)} /> : undefined}
        end={<AllToolsButton onClick={() => { setAll(true); if (kind === 'video' || kind === 'image') preloadVision(); }} />}>
        {groups.map(({ title, tools, compact, wide }) => (
          <div className="ck-ribbon-group" key={title} ref={tools.includes(cutout) ? whenScrolledTo : undefined}>
            {tools.map((x, i) => button(x, i < compact ? 'compact' : i < wide ? 'wide' : 'catalog'))}
          </div>
        ))}
      </Ribbon>
      <AllTools open={all} onClose={() => setAll(false)} groups={groups} />
    </>
  );
}
