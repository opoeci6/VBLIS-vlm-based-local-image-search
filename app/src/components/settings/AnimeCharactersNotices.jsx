import { AlertTriangle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { formatBytes, formatNumber } from '../../utils/formatters';
import { assetErrorText } from '../../utils/backendText';
import { primaryButton } from './serverUi';

// What a download left behind when it failed or was cancelled (the detail of a failure in small print).
export function DownloadErrorBox({ assets }) {
  const { t } = useTranslation('settings');
  const detail = assetErrorText(assets);
  return (
    <div className="flex items-start gap-2.5 border border-rose-300 dark:border-rose-500/30 bg-rose-50/80 dark:bg-rose-950/30 rounded-xl p-3" role="alert" data-testid="anime-download-error">
      <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0 text-rose-600 dark:text-rose-400" aria-hidden="true" />
      <div className="min-w-0 space-y-1">
        <p className="text-xs font-semibold text-rose-700 dark:text-rose-300">
          {assets.error === 'cancelled' ? t('animeCharacters.download.cancelled') : t('animeCharacters.download.failed')}
        </p>
        {assets.error === 'failed' && detail && (
          <p className="font-mono text-[11px] text-neutral-500 dark:text-neutral-400 break-all">{detail}</p>
        )}
      </div>
    </div>
  );
}

// A newer revision of the files can be downloaded while the old ones keep working: how many characters it adds and
// how much it downloads, and the button. After a failed or cancelled try the error is shown above, and the button
// says Retry.
export function UpdateNotice({ assets, isBusy, onUpdate }) {
  const { t } = useTranslation('settings');
  const count = Number(assets.update_characters) || 0;
  const size = formatBytes(Number(assets.update_bytes) || 0);
  const failed = assets.error === 'failed' || assets.error === 'cancelled';
  return (
    <div className="space-y-2.5" data-testid="anime-update">
      {failed && <DownloadErrorBox assets={assets} />}
      <p className="text-xs font-semibold text-neutral-700 dark:text-neutral-300">
        {count > 0
          ? t('animeCharacters.update.available', { count, formatted: formatNumber(count), size })
          : t('animeCharacters.update.availableNoCount', { size })}
      </p>
      <button type="button" onClick={onUpdate} disabled={isBusy} className={primaryButton}>
        {failed ? t('common:retry') : t('animeCharacters.update.button')}
      </button>
    </div>
  );
}
