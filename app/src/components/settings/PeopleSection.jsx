import { useState } from 'react';
import { Loader2, UsersRound } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { ConfirmBox } from './AnimeCharactersParts';
import { PermissionSwitch } from './PermissionSwitch';
import { AlertBox, DownloadCard, MissingFiles, ScanInfo } from './PeopleParts';
import { usePeopleActionError } from './peopleText';
import { SectionTitle } from './SectionTitle';
import { Fact, cardClass, errorClass, primaryButton, secondaryButton } from './serverUi';
import { usePeople } from '../../hooks/usePeople';
import { useReplica } from '../../session/replicaContext';
import { useSession } from '../../session/sessionContext';
import { assetErrorText } from '../../utils/backendText';
import { formatBytes, formatNumber } from '../../utils/formatters';

const subtleClass = 'text-[11px] text-neutral-500 dark:text-neutral-400';
const listClass = 'list-disc space-y-1 pl-5 text-xs text-neutral-700 dark:text-neutral-300';

// What the backend says about the file of the user's names and decisions, one sentence each.
const problemText = (t, code) => {
  switch (code) {
    case 'broken_file_moved': return t('people.problem.broken_file_moved');
    case 'newer_version': return t('people.problem.newer_version');
    case 'unavailable': return t('people.problem.unavailable');
    default: return t('people.problem.other');
  }
};

// Said before the feature is turned on: what VBLIS does with the faces, what it downloads and who sees it.
// `server`: the window runs in a browser, so "this computer" would be the wrong one and there may be accounts.
function EnableFacts({ server, hasFiles, sizeBytes }) {
  const { t } = useTranslation('settings');
  let download;
  if (hasFiles) download = t('people.confirmEnable.filesPresent');
  else if (sizeBytes > 0) download = t('people.confirmEnable.download', { size: formatBytes(sizeBytes) });
  else download = t('people.confirmEnable.downloadNoSize');
  return (
    <ul className={listClass}>
      <li>{server ? t('people.confirmEnable.whatServer') : t('people.confirmEnable.what')}</li>
      <li>{t('people.confirmEnable.private')}</li>
      <li>{download}</li>
      <li>{t('people.confirmEnable.deletable')}</li>
      <li>{server ? t('people.confirmEnable.ownerOnlyServer') : t('people.confirmEnable.ownerOnly')}</li>
    </ul>
  );
}

// Settings, Search, "People in photos" (owner only; also in a browser): turns the feature on and off,
// downloads its files, shows how far VBLIS got through the photos, opens the People window (`onOpenPeople`; no
// button without it) and deletes all face data. A read-only copy has no such section. See usePeople for what is
// read and when.
export function PeopleSection({ uiTheme, onOpenPeople, setToast }) {
  const { t } = useTranslation('settings');
  const { mode } = useSession();
  const { readOnly } = useReplica();
  const api = usePeople({ active: !readOnly });
  const { status, secondsLeft, loadFailed, isBusy } = api;
  // 'enable' | 'delete' | null: the question asked in place.
  const [confirming, setConfirming] = useState(null);
  const { error, run, clearError } = usePeopleActionError();

  if (readOnly || status?.available === false) return null;

  if (!status) {
    return (
      <div className="space-y-4" data-testid="people-section">
        <SectionTitle>{t('people.title')}</SectionTitle>
        {loadFailed ? (
          <div className="space-y-2">
            <p className={errorClass} role="alert">{t('people.loadFailed')}</p>
            <button type="button" onClick={api.reload} className={secondaryButton}>{t('common:retry')}</button>
          </div>
        ) : (
          <p className="flex items-center gap-2 text-xs text-neutral-500" role="status">
            <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
            {t('people.loading')}
          </p>
        )}
      </div>
    );
  }

  const assets = status.assets ?? {};
  const enabled = status.enabled === true;
  const ready = status.ready === true;
  const unavailable = assets.state === 'unavailable';
  const downloading = assets.state === 'downloading';
  const filesReady = assets.state === 'ready';
  // Complete files that do not load
  const broken = assets.state === 'broken';
  const hasFiles = filesReady || broken;
  const sizeBytes = Number(assets.size_bytes) || 0;
  const brokenDetail = assetErrorText(assets);
  // Something to delete: also with the feature off, as long as files or results are left
  const hasData = enabled || hasFiles || status.stored === true || Number(status.faces) > 0 || Number(status.people) > 0 || Boolean(status.problem);

  const change = (action) => {
    setConfirming(null);
    return run(action);
  };
  const onSwitch = (next) => {
    clearError();
    if (next) setConfirming('enable');
    else change(() => api.setEnabled(false));
  };
  const deleteAll = async () => {
    if (await change(() => api.deleteAll())) setToast?.({ message: t('people.delete.done'), type: 'success' });
  };

  return (
    <div className="space-y-4" data-testid="people-section">
      <SectionTitle>{t('people.title')}</SectionTitle>

      <div className={cardClass}>
        <PermissionSwitch
          label={t('people.switchLabel')}
          checked={enabled}
          busy={isBusy}
          disabled={isBusy || (unavailable && !enabled)}
          onChange={onSwitch}
          uiTheme={uiTheme}
        />
        <p className={subtleClass}>{t('people.intro')}</p>
        {unavailable && !enabled && <p className="text-xs font-medium text-neutral-600 dark:text-neutral-300">{t('people.unavailable')}</p>}
      </div>

      {error && <p className={errorClass} role="alert">{error}</p>}

      {confirming === 'enable' && !enabled && (
        <ConfirmBox
          message={t('people.confirmEnable.title')}
          confirmLabel={hasFiles ? t('people.confirmEnable.turnOn') : t('people.confirmEnable.button')}
          busy={isBusy}
          onConfirm={() => change(() => api.setEnabled(true))}
          onCancel={() => setConfirming(null)}
          testId="people-enable-confirm"
        >
          <EnableFacts server={mode === 'network'} hasFiles={hasFiles} sizeBytes={sizeBytes} />
        </ConfirmBox>
      )}

      {enabled && downloading && (
        <DownloadCard assets={assets} isBusy={isBusy} onCancel={() => run(() => api.cancelDownload())} />
      )}

      {enabled && !downloading && !hasFiles && !unavailable && (
        <MissingFiles assets={assets} isBusy={isBusy} onDownload={() => run(() => api.download())} />
      )}

      {enabled && broken && (
        <div className="space-y-2.5" data-testid="people-broken-files">
          <AlertBox message={t('people.brokenRead')} detail={brokenDetail} />
          <button type="button" onClick={() => run(() => api.download())} disabled={isBusy} className={primaryButton}>
            {t('people.brokenAgain')}
          </button>
        </div>
      )}

      {enabled && filesReady && !ready && !status.problem && (
        <AlertBox message={t('people.brokenFiles')} testId="people-broken-files" />
      )}

      {enabled && status.problem && (
        <AlertBox tone="warning" message={problemText(t, status.problem)} testId="people-problem" />
      )}

      {enabled && ready && (
        <>
          <div className={cardClass} data-testid="people-summary">
            <Fact label={t('people.summary.photos')}>{formatNumber(Number(status.photos_with_faces) || 0)}</Fact>
            <Fact label={t('people.summary.people')}>{formatNumber(Number(status.people) || 0)}</Fact>
            <Fact label={t('people.summary.groups')}>{formatNumber(Number(status.groups) || 0)}</Fact>
            <Fact label={t('people.summary.questions')}>{formatNumber(Number(status.questions) || 0)}</Fact>
            <ScanInfo
              scan={status.scan ?? {}}
              secondsLeft={secondsLeft}
              isBusy={isBusy}
              onStart={() => run(() => api.scan(false))}
              onRetryFailed={() => run(() => api.scan(true))}
            />
          </div>

          {onOpenPeople && (
            <button type="button" onClick={onOpenPeople} className={primaryButton}>
              <UsersRound className="w-4 h-4" aria-hidden="true" />
              {t('people.open')}
            </button>
          )}
        </>
      )}

      {hasData && (
        <div className="space-y-2" data-testid="people-delete">
          {confirming === 'delete' ? (
            <ConfirmBox
              danger
              message={t('people.delete.question')}
              confirmLabel={t('people.delete.button')}
              busy={isBusy}
              onConfirm={deleteAll}
              onCancel={() => setConfirming(null)}
              testId="people-delete-confirm"
            >
              <ul className={listClass}>
                <li>{t('people.delete.names')}</li>
                <li>{t('people.delete.faces')}</li>
                <li>{t('people.delete.pictures')}</li>
                <li>{t('people.delete.models')}</li>
              </ul>
              <p className="text-xs text-neutral-700 dark:text-neutral-300">{t('people.delete.keeps')}</p>
            </ConfirmBox>
          ) : (
            <button type="button" onClick={() => { clearError(); setConfirming('delete'); }} disabled={isBusy} className={secondaryButton}>
              {t('people.delete.button')}
            </button>
          )}
          <p className={subtleClass}>{t('people.delete.hint')}</p>
        </div>
      )}
    </div>
  );
}
