import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useBackdropDismiss } from '../../hooks/useBackdropDismiss';
import { useBackToClose } from '../../hooks/useBackToClose';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import { useUpdates } from '../../hooks/updatesContext';
import { cn } from '../../utils/cn';
import { parseReleaseNotes } from '../../utils/releaseNotes';
import { secondaryButton } from '../settings/serverUi';
import { UpdateStatus } from './UpdateStatus';

const textClass = 'text-xs leading-relaxed text-neutral-700 dark:text-neutral-300 break-words';

// Text only: every node of the notes becomes an element with a string as its child, never HTML.
function InlineNodes({ nodes }) {
  return nodes.map((node, index) => {
    if (node.type === 'strong') {
      return <strong key={index} className="font-bold text-neutral-900 dark:text-white"><InlineNodes nodes={node.children} /></strong>;
    }
    if (node.type === 'em') return <em key={index}><InlineNodes nodes={node.children} /></em>;
    if (node.type === 'code') {
      return <code key={index} className="rounded bg-gray-100 dark:bg-neutral-800 px-1 py-0.5 font-mono text-[11px]">{node.text}</code>;
    }
    return node.text;
  });
}

function NoteBlocks({ blocks }) {
  return blocks.map((block, index) => {
    switch (block.type) {
      case 'heading': {
        const className = 'font-bold text-neutral-900 dark:text-white break-words';
        return block.level <= 2
          ? <h4 key={index} className={cn(className, 'text-sm pt-1')}><InlineNodes nodes={block.inline} /></h4>
          : <h5 key={index} className={cn(className, 'text-xs')}><InlineNodes nodes={block.inline} /></h5>;
      }
      case 'list': {
        const Tag = block.ordered ? 'ol' : 'ul';
        return (
          <Tag
            key={index}
            {...(block.ordered && block.start > 1 ? { start: block.start } : {})}
            className={cn('pl-5 space-y-1', block.ordered ? 'list-decimal' : 'list-disc')}
          >
            {block.items.map((item, itemIndex) => (
              <li key={itemIndex} className={textClass}>
                <InlineNodes nodes={item.inline} />
                {item.children.length > 0 && <div className="mt-1 space-y-1"><NoteBlocks blocks={item.children} /></div>}
              </li>
            ))}
          </Tag>
        );
      }
      case 'code':
        return (
          <pre key={index} className="overflow-x-auto rounded-xl bg-gray-100 dark:bg-neutral-950 p-3 text-[11px] leading-relaxed font-mono text-neutral-800 dark:text-neutral-200">
            <code>{block.text}</code>
          </pre>
        );
      case 'rule':
        return <hr key={index} className="border-gray-200 dark:border-neutral-800" />;
      default:
        return <p key={index} className={textClass}><InlineNodes nodes={block.inline} /></p>;
    }
  });
}

const formatDate = (value, language) => {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString(language, { dateStyle: 'long' });
};

// The window itself. It is mounted only while it is open, so Esc, Back and the focus need no `open` switch.
function NotesWindow({ release, uiTheme, onClose }) {
  const { t, i18n } = useTranslation('settings');
  const { openReleasePage } = useUpdates();
  const titleId = useId();
  const panelRef = useRef(null);
  const backdropDismiss = useBackdropDismiss(onClose);
  useEscapeKey(true, onClose);
  useBackToClose(true, onClose);
  const isModern = uiTheme !== 'terminal';

  // Focus goes into the window and, when it closes, back to what had it (the button that opened it, if it is still there).
  useEffect(() => {
    const previous = document.activeElement;
    panelRef.current?.focus();
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);

  const blocks = useMemo(() => parseReleaseNotes(release.notes), [release.notes]);
  const published = formatDate(release.publishedAt, i18n.language);

  // 6rem: the app's title bar (2rem) lies over the overlay, and a long text must not reach under it.
  return (
    <div
      className="app-overlay fixed inset-0 !m-0 z-[80] flex items-center justify-center p-4 bg-black/60 backdrop-blur-md animate-in fade-in duration-150"
      {...backdropDismiss}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={cn(
          'w-full max-w-lg max-h-[calc(100dvh-6rem)] flex flex-col rounded-3xl shadow-2xl border outline-none animate-in zoom-in-95 duration-150',
          isModern
            ? 'bg-white dark:bg-neutral-900 border-gray-200 dark:border-neutral-800 text-neutral-900 dark:text-white'
            : 'bg-black border-2 border-white text-white'
        )}
      >
        <div className="flex-shrink-0 px-5 pt-5 pb-3 space-y-0.5">
          <h3 id={titleId} className="text-sm font-bold break-words">{t('updates.notes.title', { version: release.version })}</h3>
          {published && <p className="text-[11px] text-neutral-500 dark:text-neutral-400">{t('updates.notes.published', { date: published })}</p>}
        </div>

        <div
          role="region"
          aria-label={t('updates.notes.label')}
          tabIndex={0}
          className="flex-1 min-h-[6rem] overflow-y-auto px-5 py-1 space-y-2.5 custom-scrollbar"
        >
          {blocks.length > 0
            ? <NoteBlocks blocks={blocks} />
            : <p className="text-xs text-neutral-500 dark:text-neutral-400">{t('updates.notes.empty')}</p>}
        </div>

        <div className="flex-shrink-0 px-5 pt-3 pb-5 flex flex-col gap-3 sm:flex-row sm:items-end">
          <div className="min-w-0 sm:flex-1"><UpdateStatus /></div>
          <div className="flex flex-col gap-2 sm:flex-row sm:flex-shrink-0">
            <button type="button" onClick={() => openReleasePage()} className={secondaryButton}>{t('updates.openReleasePage')}</button>
            <button type="button" onClick={onClose} className={secondaryButton}>{t('common:close')}</button>
          </div>
        </div>
      </div>
    </div>
  );
}

// "What's new in VBLIS x.y.z": the notes of the release `updates.state.latest`, with what to do about it (Update,
// Cancel, Restart to update) and the release page. App mounts it once and opens it with showNotes.
// A re-check keeps showing the release it knew; a check that finds nothing any more closes the window.
export function UpdateNotesDialog({ open, onClose, uiTheme }) {
  const { enabled, state } = useUpdates();
  const { latest, phase } = state;

  // The last release the window knew, for the moments a check runs and `latest` is empty.
  const [lastRelease, setLastRelease] = useState(null);
  if (open && latest && latest !== lastRelease) setLastRelease(latest);
  if (!open && lastRelease) setLastRelease(null);

  const release = latest ?? (phase === 'checking' ? lastRelease : null);
  // Nothing to show any more (no update, or updates turned off): the window shuts instead of staying empty.
  const gone = open && !release;
  useEffect(() => {
    if (gone) onClose();
  }, [gone, onClose]);

  if (!open || !enabled || !release) return null;
  return <NotesWindow release={release} uiTheme={uiTheme} onClose={onClose} />;
}
