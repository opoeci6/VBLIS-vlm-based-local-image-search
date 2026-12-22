import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { Eye } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../utils/cn';
import { formatNumber } from '../../utils/formatters';
import { Busy, Failed } from '../characters/window/UnknownSection';
import { errorText, mutedText, plainButton, primaryButton } from '../characters/window/windowStyles';
import { FaceTile } from './FaceTile';
import { LoadMore } from './LoadMore';
import { SectionHeader } from './SectionHeader';
import { pictureOfPath } from './peopleList';
import { fetchHiddenFaces, inBatches, unhideFaces } from './peopleRequests';
import { useFailureText } from './peopleText';
import { usePeoplePages } from './usePeopleData';

const idOfFace = (face) => face.id;
const NONE = new Set();

const HiddenCell = memo(function HiddenCell({ face, number, ticked, anyTicked, onOpen, onTick }) {
  const { t } = useTranslation('people');
  return (
    <li className="min-w-0">
      <FaceTile
        faceId={face.id}
        name={t('hidden.open', { number })}
        onOpen={() => onOpen(face)}
        ticked={ticked}
        tickShown={anyTicked}
        onTick={() => onTick(face.id)}
        tickLabel={t('group.choose', { number })}
      />
    </li>
  );
});

/**
 * The faces the user hid (owner only), 60 at a time: tick some and show them again; a click opens the photo. The props
 * are those of UnnamedSection, with `count` the hidden faces.
 */
export function HiddenSection({ menu, count, version = 0, run, onOpenPicture }) {
  const { t } = useTranslation('people');
  const failureText = useFailureText();
  const faces = usePeoplePages(fetchHiddenFaces, 'faces', idOfFace, version);
  const [ticked, setTicked] = useState(NONE);
  const headingRef = useRef(null);
  const { items } = faces;
  const chosen = items.filter((face) => ticked.has(face.id)).map((face) => face.id);

  const itemsRef = useRef(items);
  useEffect(() => {
    itemsRef.current = items;
  });
  const open = useCallback((face) => {
    const byPath = new Map(itemsRef.current.map((entry) => [entry.path, pictureOfPath(entry.path)]));
    const picture = byPath.get(face.path);
    if (picture) onOpenPicture?.(picture, [...byPath.values()]);
  }, [onOpenPicture]);
  const toggle = useCallback((id) => setTicked((previous) => {
    const next = new Set(previous);
    if (!next.delete(id)) next.add(id);
    return next;
  }), []);

  const show = () => {
    const ids = chosen;
    run({
      send: () => inBatches(ids, unhideFaces),
      apply: () => {
        const restore = faces.remove(ids);
        setTicked(NONE);
        headingRef.current?.focus({ preventScroll: true });
        return restore;
      },
      message: () => t('toast.shownAgain', { count: ids.length, formatted: formatNumber(ids.length) }),
    });
  };

  let body;
  if (!faces.loaded) {
    body = faces.status === 'failed'
      ? <Failed onRetry={faces.reload}>{faces.code ? failureText({ code: faces.code }) : t('hidden.failed')}</Failed>
      : <Busy>{t('hidden.loading')}</Busy>;
  } else if (items.length === 0 && faces.next === null) {
    body = <p className={cn('py-12 text-center text-sm', mutedText)}>{t('hidden.empty')}</p>;
  } else {
    body = (
      <>
        <p className={cn('mb-4 max-w-2xl text-sm', mutedText)}>{t('hidden.intro')}</p>
        <ul aria-label={t('hidden.faces')} className="grid grid-cols-[repeat(auto-fill,minmax(88px,1fr))] gap-2 sm:grid-cols-[repeat(auto-fill,minmax(112px,1fr))]">
          {items.map((face, index) => (
            <HiddenCell
              key={face.id}
              face={face}
              number={index + 1}
              ticked={ticked.has(face.id)}
              anyTicked={chosen.length > 0}
              onOpen={open}
              onTick={toggle}
            />
          ))}
        </ul>
        <LoadMore pages={faces} busyText={t('hidden.loading')} failedText={t('hidden.failed')} />
      </>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <SectionHeader menu={menu} title={t('nav.hidden')} count={faces.loaded ? faces.total : count} headingRef={headingRef} />
      <div aria-busy={faces.status === 'loading'} className="custom-scrollbar min-h-0 flex-1 overflow-y-auto p-4">
        {faces.loaded && faces.status === 'failed' && (
          <div role="alert" className="mb-4 flex flex-wrap items-center gap-3">
            <p className={errorText}>{t('hidden.refreshFailed')}</p>
            <button type="button" onClick={faces.reload} className={plainButton}>{t('common:retry')}</button>
          </div>
        )}
        {body}
      </div>
      {chosen.length > 0 && (
        <div role="group" aria-label={t('selection.label')} className="flex flex-shrink-0 flex-wrap items-center gap-2 border-t border-gray-200 bg-white p-3 dark:border-neutral-800 dark:bg-neutral-900 sm:px-4">
          <p role="status" className={cn('min-w-0 flex-1 text-sm', mutedText)}>
            {t('selection.count', { count: chosen.length, formatted: formatNumber(chosen.length) })}
          </p>
          <button type="button" onClick={show} className={primaryButton}>
            <Eye className="h-4 w-4" aria-hidden="true" />
            {t('hidden.showAgain')}
          </button>
          <button type="button" onClick={() => setTicked(NONE)} className={plainButton}>{t('selection.clear')}</button>
        </div>
      )}
    </div>
  );
}
