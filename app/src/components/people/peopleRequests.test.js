import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { failure, installPeopleBackend, respond } from '../../test/peopleWindowFixtures';
import { foldName, mergePeople, moveCounts } from './peopleList';
import * as requests from './peopleRequests';

// Every request as the contract (section 8) has it, the face picture's address and the helpers of the list.

let backend;

beforeEach(() => {
  backend = installPeopleBackend();
  backend.fetch.mockImplementation(async (url, init) => {
    backend.calls.push({
      method: init?.method ?? 'GET',
      url: String(url).replace('http://127.0.0.1:8000', ''),
      body: init?.body ? JSON.parse(init.body) : undefined,
    });
    return respond({});
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the requests', () => {
  it.each([
    ['fetchPeopleStatus', [], 'GET', '/people/status'],
    ['fetchPeople', [], 'GET', '/people/list'],
    ['suggestPeople', ['a b&c', 8], 'GET', '/people/suggest?q=a%20b%26c&limit=8'],
    ['fetchGroups', [0, 60], 'GET', '/people/groups?offset=0&limit=60'],
    ['fetchGroup', ['abc'], 'GET', '/people/groups/abc'],
    ['fetchQuestions', [60, 30], 'GET', '/people/questions?offset=60&limit=30'],
    ['fetchHiddenFaces', [0, 60], 'GET', '/people/hidden?offset=0&limit=60'],
    ['fetchPersonFaces', ['p:1', 'maybe', 0, 60], 'GET', '/people/p%3A1/faces?state=maybe&offset=0&limit=60'],
    ['fetchFacesInPhoto', ['C:\\a b.jpg'], 'GET', '/people/in-photo?path=C%3A%5Ca%20b.jpg'],
    ['setPeopleEnabled', [true], 'POST', '/people/enabled', { enabled: true }],
    ['startPeopleDownload', [], 'POST', '/people/download'],
    ['cancelPeopleDownload', [], 'POST', '/people/download/cancel'],
    ['startFaceScan', [true], 'POST', '/people/scan', { retry_failed: true }],
    ['assignFaces', [['f'], { name: 'Ann' }], 'POST', '/people/assign', { face_ids: ['f'], name: 'Ann' }],
    ['assignFaces', [['f'], { person_id: 'p:1' }], 'POST', '/people/assign', { face_ids: ['f'], person_id: 'p:1' }],
    ['refuseFaces', [['f'], 'p:1'], 'POST', '/people/refuse', { face_ids: ['f'], person_id: 'p:1' }],
    ['hideFaces', [['f']], 'POST', '/people/hide', { face_ids: ['f'] }],
    ['unhideFaces', [['f']], 'POST', '/people/unhide', { face_ids: ['f'] }],
    ['undoChange', ['t'], 'POST', '/people/undo', { undo: 't' }],
    ['renamePerson', ['p:1', 'Ann'], 'POST', '/people/p%3A1/rename', { name: 'Ann' }],
    ['setPersonCover', ['p:1', 'f'], 'POST', '/people/p%3A1/cover', { face_id: 'f' }],
    ['mergePerson', ['p:1', 'p:2'], 'POST', '/people/p%3A1/merge', { into: 'p:2' }],
    ['deletePerson', ['p:1'], 'POST', '/people/p%3A1/delete'],
    ['deleteAllFaceData', [], 'POST', '/people/delete-all', { confirm: true }],
  ])('%s', async (name, args, method, url, body) => {
    const result = await requests[name](...args);
    expect(result.ok).toBe(true);
    expect(backend.calls).toEqual([{ method, url, body }]);
  });

  it('keeps the person of a refused name', async () => {
    backend.fetch.mockImplementation(async () => failure(409, 'duplicate_name', 'taken', { person: { id: 'p:2' } }));
    const result = await requests.renamePerson('p:1', 'Ann');
    expect(result).toMatchObject({ ok: false, code: 'duplicate_name', data: { person: { id: 'p:2' } } });
  });

  it('puts the token of the desktop app in the address of a face picture', () => {
    expect(requests.faceCropUrl('ab12', 96)).toBe('http://127.0.0.1:8000/people/faces/ab12/crop?size=96');
    vi.stubGlobal('electronAPI', { apiToken: 'secret' });
    expect(requests.faceCropUrl('ab12', 224)).toBe('http://127.0.0.1:8000/people/faces/ab12/crop?size=224&token=secret');
  });
});

describe('the helpers of the list', () => {
  it('compares names without accents, but keeps the marks of kana', () => {
    expect(foldName('Ãlice  Ｂ')).toBe(foldName('alice b'));
    expect(foldName('が')).not.toBe(foldName('か'));
  });

  it('moves the counts of a person, and leaves a row without counts alone', () => {
    const person = { confirmed: 1, auto: 2, maybe: 1 };
    expect(moveCounts(person, [{ source: 'auto' }, { source: 'maybe' }], 'you')).toEqual({ confirmed: 3, auto: 1, maybe: 0 });
    expect(moveCounts(person, [{ source: 'you' }], null)).toEqual({ confirmed: 0, auto: 2, maybe: 1 });
    expect(moveCounts({ photos: 1 }, [{ source: 'you' }], null)).toEqual({});
  });

  it('adds up two merged people', () => {
    const into = { id: 'a', name: 'A', photos: 2, confirmed: 1, auto: 1, maybe: 0, cover: null };
    const source = { id: 'b', name: 'B', photos: 3, confirmed: 2, auto: 1, maybe: 1, cover: 'f' };
    expect(mergePeople([into, source], source, into)).toEqual([
      { id: 'a', name: 'A', photos: 5, confirmed: 3, auto: 2, maybe: 1, cover: 'f' },
    ]);
  });
});
