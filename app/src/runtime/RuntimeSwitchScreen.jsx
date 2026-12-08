import { Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { RuntimeShell } from './RuntimeShell';
import { variantName } from './runtimeText';

// Over the whole window (the app stays mounted underneath) while the main process stops the running AI engine and
// starts the next one: nothing else on screen says what happens for those seconds. `switching` is
// `state.switching`: {variant, restart}. A restart of the same engine (repair, restart) has its own title.
// The background is opaque on purpose: a blur over the running page would cost GPU time. The layer is below the
// title bar of the app (z-[200]) and above Settings (z-[80]) and the other pop-ups; toasts (z-[100]) stay on top.
// The shell brings its own title strip with the window buttons: the app's title bar is inert while this shows,
// so a click on its buttons reaches the ones of the shell underneath.
export function RuntimeSwitchScreen({ switching }) {
  const { t } = useTranslation('runtime');
  const title = switching.restart ? t('switching.restartTitle') : t('switching.title', { name: variantName(t, switching.variant) });
  return (
    <div className="fixed inset-0 z-[95]" data-testid="runtime-switching">
      <RuntimeShell>
        <div className="flex flex-col items-center justify-center gap-3 py-16 text-center text-neutral-500 dark:text-neutral-400" role="status">
          <Loader2 className="w-5 h-5 animate-spin" aria-hidden="true" />
          <span className="text-sm font-semibold text-neutral-800 dark:text-neutral-200">{title}</span>
          <span className="text-xs">{t('switching.text')}</span>
        </div>
      </RuntimeShell>
    </div>
  );
}
