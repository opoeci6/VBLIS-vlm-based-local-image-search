import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { usePeopleReady } from '../../session/peopleContext';
import { useReplica } from '../../session/replicaContext';
import { useSession } from '../../session/sessionContext';
import {
  assignFaces, fetchFacesInPhoto, hideFaces, refuseFaces, unhideFaces,
} from '../people/peopleRequests';
import { usePeopleActions } from '../people/usePeopleActions';

// How many of the last changed photos are read again after a change or an Undo (only the latest toast has one)
const TOUCHED_KEPT = 3;
const NONE = Object.freeze([]);

const personKey = (person) => person.id ?? `name:${person.name}`;

// The people of a photo's faces, for the chips under it: each once, "confirmed by you" winning over "found by
// VBLIS", in the order the result had them.
export function peopleOfFaces(faces, order = NONE) {
  const byKey = new Map();
  for (const face of faces) {
    if (!face.person || face.hidden) continue;
    const key = personKey(face.person);
    if (byKey.get(key)?.source === 'you') continue;
    byKey.set(key, { id: face.person.id, name: face.person.name, source: face.source });
  }
  const rank = (person) => {
    const index = order.findIndex((entry) => entry.id === person.id);
    return index < 0 ? order.length : index;
  };
  return [...byKey.values()].sort((a, b) => rank(a) - rank(b));
}

/**
 * The people of the picture in the full-size view: the chips under it, the faces over it ("Show faces") and the
 * owner's changes to them. Photos only, and only while People in photos is ready and the session may see people.
 *  - `onChanged()`: the server changed something
 *  - `onPeopleChanged(path, people)`: the people of a photo after a change, for the results behind
 *  - `revision`: goes up when something was changed outside the view, which makes the faces be read again
 * Faces are kept by path while the view is open. "Show faces" stays pressed for the next photos.
 */
export function useLightboxPeople({ item, isOpen, setToast, onChanged, onPeopleChanged, revision = 0 }) {
  const { t } = useTranslation('media');
  const ready = usePeopleReady();
  const { isOwner } = useSession();
  const { readOnly } = useReplica();
  const canEdit = isOwner && !readOnly;
  const path = item?.path ?? null;
  const eligible = ready && Boolean(path) && !item.isBrowsing && item.media_type !== 'video';

  const [show, setShow] = useState(false);
  const [byPath, setByPath] = useState(() => new Map());
  const [failedPath, setFailedPath] = useState(null);
  const [openId, setOpenId] = useState(null);
  const [openPath, setOpenPath] = useState(path);
  // The panel belongs to one photo
  if (openPath !== path) {
    setOpenPath(path);
    setOpenId(null);
  }

  // The number of the newest request or change per path: an older answer is dropped
  const newestRef = useRef(new Map());
  const touchedRef = useRef(NONE);
  const isOpenRef = useRef(isOpen);
  const byPathRef = useRef(byPath);
  const peopleChangedRef = useRef(onPeopleChanged);
  useEffect(() => {
    isOpenRef.current = isOpen;
    byPathRef.current = byPath;
    peopleChangedRef.current = onPeopleChanged;
  });

  const bump = useCallback((target) => {
    const number = (newestRef.current.get(target) ?? 0) + 1;
    newestRef.current.set(target, number);
    return number;
  }, []);

  // The faces of one photo, or null when the answer was not used or did not come
  const load = useCallback(async (target) => {
    const number = bump(target);
    setFailedPath((previous) => (previous === target ? null : previous));
    const result = await fetchFacesInPhoto(target);
    if (newestRef.current.get(target) !== number) return null;
    if (!result.ok || !Array.isArray(result.data?.faces)) {
      setFailedPath(target);
      return null;
    }
    const { faces } = result.data;
    if (isOpenRef.current) setByPath((previous) => new Map(previous).set(target, faces));
    return faces;
  }, [bump]);

  useEffect(() => {
    if (!isOpen) {
      setByPath((previous) => (previous.size === 0 ? previous : new Map()));
      setFailedPath(null);
      setOpenId(null);
    }
  }, [isOpen]);

  const wanted = isOpen && eligible && show;
  useEffect(() => {
    if (wanted) load(path);
  }, [wanted, path, load]);

  const seenRevision = useRef(revision);
  useEffect(() => {
    if (seenRevision.current === revision) return;
    seenRevision.current = revision;
    for (const target of byPathRef.current.keys()) load(target);
  }, [revision, load]);

  const { run, version } = usePeopleActions({ setToast, onChanged });
  useEffect(() => {
    if (version === 0) return;
    for (const target of touchedRef.current) {
      load(target).then((faces) => {
        if (faces) peopleChangedRef.current?.(target, peopleOfFaces(faces));
      });
    }
  }, [version, load]);

  const all = eligible ? byPath.get(path) ?? null : null;
  const faces = useMemo(() => {
    if (!all) return null;
    const shown = canEdit ? all : all.filter((face) => face.person && !face.hidden);
    // Numbered from left to right, as they are read
    return [...shown].sort((a, b) => (a.box[0] - b.box[0]) || (a.box[1] - b.box[1]));
  }, [all, canEdit]);
  const resultPeople = item?.people;
  const people = useMemo(() => {
    if (!eligible) return NONE;
    if (all) return peopleOfFaces(all, resultPeople);
    return resultPeople ?? NONE;
  }, [eligible, all, resultPeople]);

  // One change of one face: shows at once, is put back when refused, and offers Undo
  const change = useCallback((face, { send, fields, message }) => {
    const target = path;
    touchedRef.current = [target, ...touchedRef.current.filter((other) => other !== target)].slice(0, TOUCHED_KEPT);
    const replace = (next) => setByPath((previous) => {
      const list = previous.get(target);
      if (!list) return previous;
      return new Map(previous).set(target, list.map((entry) => (entry.id === next.id ? next : entry)));
    });
    setOpenId(null);
    return run({
      send,
      apply: () => {
        bump(target);
        replace({ ...face, ...fields });
        return () => replace(face);
      },
      message,
    });
  }, [path, run, bump]);

  const actions = useMemo(() => {
    const one = (name) => ({ count: 1, formatted: '1', name });
    const unnamed = { person: null, source: null, maybe: [] };
    return {
      confirm: (face) => change(face, {
        send: () => assignFaces([face.id], { person_id: face.person.id }),
        fields: { source: 'you' },
        message: () => t('people:toast.confirmed', one(face.person.name)),
      }),
      refuse: (face) => change(face, {
        send: () => refuseFaces([face.id], face.person.id),
        fields: unnamed,
        message: () => t('people:toast.refused', one(face.person.name)),
      }),
      // `target`: { person_id } or { name }; `name`: what to show until the answer is there
      assign: (face, target, name) => change(face, {
        send: () => assignFaces([face.id], target),
        fields: { person: { id: target.person_id ?? null, name }, source: 'you', maybe: [], hidden: false },
        message: (data) => t('people:toast.confirmed', one(data?.person?.name ?? name)),
      }),
      hide: (face) => change(face, {
        send: () => hideFaces([face.id]),
        fields: { ...unnamed, hidden: true },
        message: () => t('people:toast.hidden', { count: 1, formatted: '1' }),
      }),
      unhide: (face) => change(face, {
        send: () => unhideFaces([face.id]),
        fields: { hidden: false },
        message: () => t('faces.shownAgain'),
      }),
    };
  }, [change, t]);

  const toggle = useCallback(() => {
    setOpenId(null);
    setShow((value) => !value);
  }, []);
  const closePanel = useCallback(() => setOpenId(null), []);

  return {
    eligible,
    canEdit,
    show,
    toggle,
    people,
    faces: show ? faces : null,
    loading: wanted && !all && failedPath !== path,
    failed: wanted && !all && failedPath === path,
    openId,
    openFace: show && openId ? faces?.find((face) => face.id === openId) ?? null : null,
    setOpenId,
    closePanel,
    actions,
  };
}
