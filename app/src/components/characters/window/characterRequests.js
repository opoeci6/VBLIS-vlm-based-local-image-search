import { requestJson } from '../../../utils/serverRequest';

// The requests of the Characters window. Each answers like requestJson: { ok, data } or { ok: false, status, code,
// message }. Ids go through encodeURIComponent; they hold a colon.

// The backend takes this many paths in one request.
export const MAX_PATHS = 2000;

const part = encodeURIComponent;

// `changes` holds only what changed: { name?, series? }
export const changeOwn = (id, changes) => requestJson('PATCH', `/characters/own/${part(id)}`, changes);

export const deleteOwn = (id) => requestJson('POST', `/characters/own/${part(id)}/delete`);

// Replaces the user's names for a character
export const setNames = (id, names) => requestJson('POST', `/characters/${part(id)}/names`, { names });

// A page of the character's pictures, the cover first: { available, id, count, offset, next_offset, results }, the
// results shaped like search results.
export const fetchCharacterPictures = (id, offset, limit) => (
  requestJson('GET', `/characters/${part(id)}/pictures?offset=${offset}&limit=${limit}`)
);

// `picture`: a result of the call above; null goes back to the automatic cover. A picture has no frame, a video
// gives the one at its time. The answer holds the character's preview afterwards.
export const setCharacterCover = (id, picture) => requestJson('POST', `/characters/${part(id)}/cover`, {
  path: picture?.path ?? null,
  timestamp_seconds: picture?.media_type === 'video' ? (picture.timestamp_seconds ?? null) : null,
});

// A page of the named pictures that seem to show more people than they have names (May show more characters):
// { count, dismissed, pictures } with the pictures shaped like search results, each with up to 3 `maybe` suggestions.
export const fetchMore = (offset, limit) => requestJson('GET', `/characters/more?offset=${offset}&limit=${limit}`);

// Adds a character to one picture (`picture`: a result of the call above); answers { characters, own, maybe }.
export const addCharacterToPicture = (picture, characterId) => requestJson('POST', '/characters/fix', {
  record_id: picture.id, path: picture.path, character_id: characterId, verdict: 1,
});

// Takes back a "not this character" mark of one picture (`picture`: a result of fetchRefused); the picture may get the
// character again. Answers like addCharacterToPicture.
export const undoRefusal = (picture, characterId) => requestJson('POST', '/characters/fix', {
  record_id: picture.id, path: picture.path, character_id: characterId, verdict: 0,
});

// A page of the pictures marked as having no one else to name (newest first): { count, pictures }, shaped like fetchMore's.
export const fetchSettled = (offset, limit) => requestJson('GET', `/characters/more/settled?offset=${offset}&limit=${limit}`);

// A page of the pictures with "not this character" marks (newest first): { count, pictures }, each picture with
// `refused`: [{ id, en, zh, name, own }].
export const fetchRefused = (offset, limit) => requestJson('GET', `/characters/refused?offset=${offset}&limit=${limit}`);

// "No one else to name" for these pictures, until they are restored: { count, dismissed }
export const dismissMore = (paths) => requestJson('POST', '/characters/more/dismiss', { paths });

// `paths`: the pictures to list again; all of them without
export const restoreMore = (paths) => (
  paths ? requestJson('POST', '/characters/more/restore', { paths }) : requestJson('POST', '/characters/more/restore')
);

export const loadGroup = (id) => requestJson('GET', `/characters/unknown/${part(id)}`);

// `target`: { character_id } for an existing character, { name, series } for a new one of the user's own
export const markPictures = (paths, target) => requestJson('POST', '/characters/mark', { paths, ...target });

export async function hidePictures(paths) {
  let result = { ok: true, data: null };
  for (let start = 0; start < paths.length && result.ok; start += MAX_PATHS) {
    result = await requestJson('POST', '/characters/hide', { paths: paths.slice(start, start + MAX_PATHS) });
  }
  return result;
}

// `paths`: the pictures to show again; all of them without
export async function unhidePictures(paths) {
  if (!paths) return requestJson('POST', '/characters/unhide');
  let result = { ok: true, data: null };
  for (let start = 0; start < paths.length && result.ok; start += MAX_PATHS) {
    result = await requestJson('POST', '/characters/unhide', { paths: paths.slice(start, start + MAX_PATHS) });
  }
  return result;
}
