import { cn } from '../../utils/cn';
import { formatNumber } from '../../utils/formatters';
import { mutedText } from '../characters/window/windowStyles';

// The top of a section: the narrow window's menu (`menu`), the title and, when known, a count. The space on the
// right is for the window's close button. With `headingRef` the title can be given the focus.
export function SectionHeader({ menu, title, count, headingRef }) {
  return (
    <div className="flex min-h-14 flex-shrink-0 flex-wrap items-center gap-2 border-b border-gray-100 px-3 py-2 pr-14 dark:border-neutral-800 sm:px-4 sm:pr-16">
      {menu}
      <h3 ref={headingRef} tabIndex={headingRef ? -1 : undefined} className="flex min-w-0 items-baseline gap-2 font-bold text-neutral-900 outline-none dark:text-white">
        {title}
        {typeof count === 'number' && <span className={cn('text-xs font-normal tabular-nums', mutedText)}>{formatNumber(count)}</span>}
      </h3>
    </div>
  );
}
