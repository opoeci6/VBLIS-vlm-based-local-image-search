import { ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useReplica } from '../../session/replicaContext';
import { getProxyApi } from '../../utils/electron';

const linkClass = 'flex min-h-11 w-full cursor-pointer items-center justify-between gap-3 rounded-xl border border-gray-200 px-3 py-2 text-left text-xs font-semibold text-neutral-700 transition-colors hover:bg-gray-50 dark:border-neutral-700 dark:text-neutral-300 dark:hover:bg-neutral-800';

// In Models and GPU: where the settings are that used to be on that page. `onOpen(group)` shows a group of Settings.
export function SettingsLinks({ onOpen }) {
  const { t } = useTranslation('settings');
  // People in photos does not exist on a read-only copy, and the proxy only in the Windows app
  const { readOnly } = useReplica();
  const links = [
    { group: 'search', text: readOnly ? t('links.characters') : t('links.charactersAndPeople') },
    { group: 'downloads', text: getProxyApi() ? t('links.downloadsAndProxy') : t('links.downloads') },
  ];
  return (
    <div className="space-y-2" data-testid="settings-links">
      {links.map(({ group, text }) => (
        <button key={group} type="button" onClick={() => onOpen(group)} className={linkClass}>
          <span className="min-w-0">{text}</span>
          <ChevronRight className="h-4 w-4 flex-shrink-0 text-neutral-400" aria-hidden="true" />
        </button>
      ))}
    </div>
  );
}
