const FRAME_TOLERANCE_SECONDS = 0.01;

// The same picture of the library: the same file, and for a video the same frame (within a hundredth of a second).
export const isSamePicture = (a, b) => {
  if (!a || !b || a.path !== b.path) return false;
  if (a.media_type !== 'video' && b.media_type !== 'video') return true;
  return Math.abs((a.timestamp_seconds ?? 0) - (b.timestamp_seconds ?? 0)) < FRAME_TOLERANCE_SECONDS;
};
