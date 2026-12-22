import { API_BASE, getApiToken } from '../../config';
import { requestJson } from '../../utils/serverRequest';

// The requests of People in photos, one function per route of the contract (docs/plan-v0110-contracts.md, section 8).
// Each answers like requestJson: { ok, data } or { ok: false, status, code, message }. Ids go through
// encodeURIComponent; a person's holds a colon.

const part = encodeURIComponent;
const page = (offset, limit) => `offset=${offset}&limit=${limit}`;

export const fetchPeopleStatus = () => requestJson('GET', '/people/status');

// { people: [PersonRow], groups, questions }; a viewer gets `people` only
export const fetchPeople = () => requestJson('GET', '/people/list');

export const suggestPeople = (query, limit) => (
  requestJson('GET', `/people/suggest?q=${part(query)}&limit=${limit}`)
);

export const fetchGroups = (offset, limit) => requestJson('GET', `/people/groups?${page(offset, limit)}`);
export const fetchGroup = (groupId) => requestJson('GET', `/people/groups/${part(groupId)}`);
export const fetchQuestions = (offset, limit) => requestJson('GET', `/people/questions?${page(offset, limit)}`);
export const fetchHiddenFaces = (offset, limit) => requestJson('GET', `/people/hidden?${page(offset, limit)}`);

// `state`: all, confirmed, auto or maybe. { person, state, total, offset, next_offset, faces: [{ id, source, picture }] }
export const fetchPersonFaces = (personId, state, offset, limit) => (
  requestJson('GET', `/people/${part(personId)}/faces?state=${part(state)}&${page(offset, limit)}`)
);

export const fetchFacesInPhoto = (path) => requestJson('GET', `/people/in-photo?path=${part(path)}`);

export const setPeopleEnabled = (enabled) => requestJson('POST', '/people/enabled', { enabled });
export const startPeopleDownload = () => requestJson('POST', '/people/download');
export const cancelPeopleDownload = () => requestJson('POST', '/people/download/cancel');
export const startFaceScan = (retryFailed = false) => requestJson('POST', '/people/scan', { retry_failed: retryFailed });

// `target`: { person_id } for a person there is, { name } for a new one (a name that exists is that person)
export const assignFaces = (faceIds, target) => requestJson('POST', '/people/assign', { face_ids: faceIds, ...target });
export const refuseFaces = (faceIds, personId) => (
  requestJson('POST', '/people/refuse', { face_ids: faceIds, person_id: personId })
);
export const hideFaces = (faceIds) => requestJson('POST', '/people/hide', { face_ids: faceIds });
export const unhideFaces = (faceIds) => requestJson('POST', '/people/unhide', { face_ids: faceIds });
export const undoChange = (token) => requestJson('POST', '/people/undo', { undo: token });

// The most faces one request may name
export const MAX_FACES_PER_CALL = 2000;

// One change of any number of faces: `send(ids, person)` once per 2,000, `person` being the one the first answer named
// (so that a new name is created once). The answer is the first one, with `undo` the tokens of all of them, oldest
// first. When one is refused, the ones before it are undone and that refusal is the answer: all or nothing.
export const inBatches = async (faceIds, send) => {
  const tokens = [];
  let first = null;
  for (let start = 0; start < faceIds.length; start += MAX_FACES_PER_CALL) {
    const result = await send(faceIds.slice(start, start + MAX_FACES_PER_CALL), first?.data?.person);
    if (!result.ok) {
      for (const token of tokens.reverse()) await undoChange(token);
      return result;
    }
    first ??= result;
    if (result.data?.undo) tokens.push(result.data.undo);
  }
  return tokens.length > 1 ? { ...first, data: { ...first.data, undo: tokens } } : first;
};

// A refusal of a name that exists carries that person, so the answer's body is kept: `data.person`.
export const renamePerson = (personId, name) => (
  requestJson('POST', `/people/${part(personId)}/rename`, { name }, { keepErrorBody: true })
);
export const setPersonCover = (personId, faceId) => (
  requestJson('POST', `/people/${part(personId)}/cover`, { face_id: faceId })
);
// The person `personId` goes into `intoId`, whose name stays
export const mergePerson = (personId, intoId) => requestJson('POST', `/people/${part(personId)}/merge`, { into: intoId });
export const deletePerson = (personId) => requestJson('POST', `/people/${part(personId)}/delete`);
export const deleteAllFaceData = () => requestJson('POST', '/people/delete-all', { confirm: true });

// The address of a face's square picture (`size`: 96 or 224), for an <img>. An <img> sends no headers, so the desktop
// app's token goes in the query, as for GET /image (a browser of the network server has its session cookie instead).
export const faceCropUrl = (faceId, size) => {
  const params = new URLSearchParams({ size: String(size) });
  const token = getApiToken();
  if (token) params.set('token', token);
  return `${API_BASE}/people/faces/${part(faceId)}/crop?${params.toString()}`;
};
