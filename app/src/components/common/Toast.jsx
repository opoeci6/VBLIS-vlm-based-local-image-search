import { CheckCircle2, AlertTriangle, Info } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../utils/cn';

// `toast`: { message, type, action? }. An action ({ label, onClick }) is a button before the x; using it closes the toast.
export const Toast = ({ toast, onClose }) => {
  const { t } = useTranslation();
  return (
    <div
      className={cn(
        "fixed bottom-[calc(1rem+env(safe-area-inset-bottom,0px))] sm:bottom-8 left-1/2 -translate-x-1/2 z-[100] border backdrop-blur-xl px-4 sm:px-5 py-3 rounded-2xl flex items-center gap-3 shadow-2xl animate-in slide-in-from-bottom-4 fade-in duration-300 w-[calc(100%-2rem)] sm:w-auto max-w-lg sm:min-w-[320px]",
        toast.type === 'success'
          ? "bg-emerald-50 dark:bg-emerald-500/15 border-emerald-200 dark:border-emerald-500/30 text-emerald-800 dark:text-emerald-200"
          : toast.type === 'info'
            ? "bg-indigo-50 dark:bg-indigo-500/15 border-indigo-200 dark:border-indigo-500/30 text-indigo-800 dark:text-indigo-200"
            : "bg-rose-50 dark:bg-rose-500/15 border-rose-200 dark:border-rose-500/30 text-rose-800 dark:text-rose-200"
      )}
    >
      {toast.type === 'success' ? (
        <CheckCircle2 className="w-5 h-5 text-emerald-400 flex-shrink-0" />
      ) : toast.type === 'info' ? (
        <Info className="w-5 h-5 text-indigo-400 flex-shrink-0" />
      ) : (
        <AlertTriangle className="w-5 h-5 text-rose-400 flex-shrink-0" />
      )}
      <span className="text-sm font-semibold flex-1 min-w-0 break-words">{toast.message}</span>
      {toast.action && (
        <button
          type="button"
          onClick={() => {
            toast.action.onClick();
            onClose();
          }}
          className="-my-2 min-h-10 flex-shrink-0 rounded-lg px-3 text-sm font-bold underline-offset-2 hover:underline sm:my-0 sm:min-h-0 sm:py-1"
        >
          {toast.action.label}
        </button>
      )}
      <button onClick={() => onClose()} aria-label={t('common:close')} className={cn(
        "sm:ml-2 -my-2 -mr-2 sm:my-0 sm:mr-0 flex h-10 w-10 sm:h-auto sm:w-auto items-center justify-center transition-colors flex-shrink-0 sm:p-1 rounded-lg hover:bg-white/10",
        toast.type === 'success'
          ? "text-emerald-400 hover:text-emerald-100"
          : toast.type === 'info'
            ? "text-indigo-400 hover:text-indigo-100"
            : "text-rose-400 hover:text-rose-100"
      )}>
        <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M18 6 6 18" /><path d="m6 6 12 12" /></svg>
      </button>
    </div>
  );
};
