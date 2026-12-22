import { useState } from 'react';
import { Check, UserRound } from 'lucide-react';
import { API_BASE } from '../../../config';
import { getMediaPreviewUrl } from '../../../utils/media';
import { cn } from '../../../utils/cn';

// A picture of the library (`preview`: { path, media_type, timestamp_seconds }) filling its parent, or a person's icon
// when there is none or it does not load.
export const CharacterThumb = ({ preview, className }) => {
  const url = preview?.path ? getMediaPreviewUrl(API_BASE, preview, 'thumbnail') : null;
  const [failedUrl, setFailedUrl] = useState(null);
  if (!url || failedUrl === url) {
    return (
      <span className="flex h-full w-full items-center justify-center text-neutral-400 dark:text-neutral-500" data-testid="character-no-picture">
        <UserRound className="h-1/2 w-1/2" aria-hidden="true" />
      </span>
    );
  }
  return (
    <img
      loading="lazy"
      alt=""
      draggable={false}
      src={url}
      onError={() => setFailedUrl(url)}
      className={cn('h-full w-full object-cover object-top', className)}
    />
  );
};

// The round tick on a picture that is chosen (or not yet). `tick-on`: its colours in the Terminal theme (index.css)
export const Tick = ({ on, className }) => (
  <span
    aria-hidden="true"
    className={cn(
      'flex h-6 w-6 items-center justify-center rounded-full border-2 transition-all',
      on ? 'tick-on border-white bg-indigo-600 text-white' : 'border-white/90 bg-black/25',
      className
    )}
  >
    {on && <Check className="h-3.5 w-3.5" strokeWidth={3} />}
  </span>
);
