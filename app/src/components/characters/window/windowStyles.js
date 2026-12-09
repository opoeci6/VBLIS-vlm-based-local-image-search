// Classes the pieces of the Characters window share. On a phone everything to tap is at least 40 px high and the
// fields have a 16 px font (a smaller one makes iOS zoom in).

export const mutedText = 'text-neutral-500 dark:text-neutral-400';

export const inputClass = 'min-h-10 w-full rounded-xl border border-gray-200 bg-white px-3 py-2 text-base text-neutral-900 outline-none transition-all placeholder:text-neutral-400 focus:border-indigo-400 focus:ring-4 focus:ring-indigo-500/10 disabled:opacity-60 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-100 sm:text-sm';

const buttonBase = 'inline-flex min-h-10 items-center justify-center gap-2 rounded-xl px-4 py-2 text-sm font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-40';
export const primaryButton = `${buttonBase} bg-indigo-600 text-white hover:bg-indigo-500`;
export const plainButton = `${buttonBase} border border-gray-200 bg-white text-neutral-700 hover:bg-gray-50 dark:border-neutral-700 dark:bg-neutral-800/60 dark:text-neutral-300 dark:hover:bg-neutral-700`;
export const dangerButton = `${buttonBase} bg-rose-600 text-white hover:bg-rose-500`;

export const iconButton = 'flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-xl text-neutral-500 transition-colors hover:bg-gray-100 hover:text-neutral-900 disabled:opacity-40 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-white';

export const errorText = 'text-sm font-medium text-rose-600 dark:text-rose-400';

// The title bar of a section: a small heading with a count
export const headingClass = 'mb-3 flex items-baseline gap-2 whitespace-nowrap text-sm font-bold text-neutral-900 dark:text-white';
