"""Who is who in the photos of the active collection: its faces in groups of look-alikes, and what those groups and the
single faces are called, from the user's decisions.

Two stages, because grouping is slow and naming is not:
  * _Grouping: the clear faces of the collection that are not hidden, in groups (group_faces). No names in it, so what
    the user does never changes it, with one exception: a hidden face leaves. Cached by the face version and the
    collection version. Hiding does not group again, the face is only dropped from its group when the names are given
    (grouping 50,000 faces takes seconds, too long for one click). It is grouped again when more than REGROUP_AFTER
    faces were dropped that way, or when a face that was left out as hidden is shown again.
  * PeopleView: the names, from the grouping and the user's decisions. Cached by the grouping's versions and the people
    version.

A wrong name is worse than none, and relatives look alike: a whole group is only asked about, never named, and a single
face is named only when nobody else comes near. A rival is a face or a group that is known not to be a person: what
the user refused (for that person), what they hid, other people and groups without a name.

Two faces of one photo are two people: they are never grouped together, somebody the user confirmed in a photo is not
the answer for another face of it, and only one face of a photo is named a person. Two detections that overlap
(SAME_FACE) are one face: only the better one is grouped and named. What the user confirmed always stands.

A person's average and the rivals come from all the user's decisions: how somebody looks does not depend on which
folders are indexed now. What the view says (person_of, files_of, people_of, counts) is only about the files of the
collection. A decision about a face that the face file does not have (not scanned yet, or found elsewhere by a new scan)
still counts; when a new scan found the face in about the same place, that face is taken to be it, a hidden one too
(_rows_of_decisions).

numpy only: no files, no database. File keys can hold paths: nothing here logs or raises with one."""
import hashlib
import threading
from heapq import heapify, heappop, heappush
from types import MappingProxyType
from typing import Mapping, NamedTuple, Optional

import numpy as np

from face_rules import ASK_LIKE, GROUP_LIKE, MAYBE_LIKE, NAME_LEAD, NAME_LIKE, NEAR_SLACK, TIGHT_LIKE, VECTOR_DIM

GROUP_SURE = 0.60     # likeness to the group's middle from which a face surely belongs to it (ticked in the window)
SAME_BOX = 0.5        # intersection over union from which a new scan's face is the one a decision was made about
SAME_FACE = 0.3       # ... from which two detections in one photo are one face
REGROUP_AFTER = 200   # faces that can be dropped from their groups by hiding before the faces are grouped again
BLOCK = 1024          # rows compared at once while grouping
COMPARED = 24_000_000  # ... and at most this many likenesses at once between the small groups (96 MB)
NAME_BLOCK = 2048     # single faces compared with the people at once
TINY = 1e-6           # a vector shorter than this has no direction

_EMPTY = MappingProxyType({})


# ---------------------------------------------------------------- the groups

def group_faces(vectors, strength, photos=None) -> np.ndarray:
    """The group of every face, as int64 labels [N] (equal label = same group; the numbers mean nothing else).
    `vectors`: unit rows [N,D]. `photos`: int [N], the same number = the same photo; two faces of one photo are two
    people, so no group holds both (overlapping detections of one face must be left out by the caller).

    Average linkage at GROUP_LIKE in a sparse form, because a table of all pairs of 50,000 faces does not fit in
    memory: first the faces, the best first (`strength` falling, then row order), open small tight groups, which shrinks
    a person with 10,000 photos to far fewer points; then those are joined by average linkage, only along pairs that are
    near."""
    vectors = np.asarray(vectors, dtype=np.float32)
    if not len(vectors):
        return np.zeros(0, dtype=np.int64)
    order = np.argsort(-np.asarray(strength, dtype=np.float32), kind="stable")
    small, sums, size, held = _tight_groups(vectors, order, _shared_photos(photos, len(vectors)))
    return _join(sums, size, held)[small]


def _shared_photos(photos, count) -> Optional[list]:
    """Per row the number of its photo, -1 for the only face of a photo (it can clash with none, so it costs nothing);
    None when no two faces share one."""
    if photos is None:
        return None
    photos = np.asarray(photos, dtype=np.int64)
    if photos.shape != (count,):
        raise ValueError("there must be one photo number per face")
    _, number, faces = np.unique(photos, return_inverse=True, return_counts=True)
    number = number.reshape(-1)
    shared = faces[number] > 1
    return np.where(shared, number, -1).tolist() if shared.any() else None


def _tight_groups(vectors, order, photos) -> tuple:
    """Step one: each face joins the small group whose centre is nearest, when that is at least TIGHT_LIKE and it holds
    no face of the same photo (else the nearest one that does not), else it opens one. Returns (the small group of each
    row, their vector sums, their sizes, the photos each holds or None when no two faces share one)."""
    dim = vectors.shape[1]
    sums = np.zeros((BLOCK, dim), np.float32)
    unit = np.zeros((BLOCK, dim), np.float32)
    size = np.zeros(BLOCK, np.float32)
    held = None if photos is None else []
    count = 0
    small = np.empty(len(vectors), np.int64)
    for start in range(0, len(vectors), BLOCK):
        rows = order[start:start + BLOCK]
        if count:
            near = vectors[rows] @ unit[:count].T
            best, value = near.argmax(1), near.max(1)
            del near  # tens of thousands of faces seen once make it large: not two of them at a time
        else:
            best, value = np.zeros(len(rows), np.int64), np.full(len(rows), -1.0)
        first_new = count
        for k, row in enumerate(rows.tolist()):
            vector = vectors[row]
            group, like = int(best[k]), float(value[k])
            if count > first_new:  # the groups born in this block are not in `near`
                born = unit[first_new:count] @ vector
                nearest = int(born.argmax())
                if born[nearest] > like:
                    group, like = first_new + nearest, float(born[nearest])
            photo = -1 if held is None else photos[row]
            if photo >= 0 and like >= TIGHT_LIKE and photo in held[group]:
                group, like = _next_group(unit[:count] @ vector, held, photo)
            if like < TIGHT_LIKE:
                if count == len(sums):
                    sums = np.concatenate([sums, np.zeros_like(sums)])
                    unit = np.concatenate([unit, np.zeros_like(unit)])
                    size = np.concatenate([size, np.zeros_like(size)])
                group, count = count, count + 1
                if held is not None:
                    held.append(set())
            if photo >= 0:
                held[group].add(photo)
            sums[group] += vector
            size[group] += 1
            length = np.sqrt(sums[group] @ sums[group])
            if length > TINY:
                unit[group] = sums[group] / length
            small[row] = group
    return small, sums[:count], size[:count], held


def _next_group(likeness, held, photo) -> tuple:
    """(group, likeness) of the nearest group at least TIGHT_LIKE without a face of `photo`; (-1, -1.0) when none."""
    near = np.flatnonzero(likeness >= TIGHT_LIKE)
    for group in near[np.argsort(-likeness[near], kind="stable")].tolist():
        if photo not in held[group]:
            return group, float(likeness[group])
    return -1, -1.0


def _join(sums, size, held) -> np.ndarray:
    """Step two: average linkage over the small groups (the mean cosine between the faces of two groups is the product
    of their mean vectors), the closest pair first while it is at least GROUP_LIKE. Two groups that hold faces of one
    photo (`held`) are never joined. Returns the group of each."""
    count = len(sums)
    sums = sums.astype(np.float64)
    size = size.astype(np.float64)
    mean = (sums / size[:, None]).astype(np.float32)
    near_of = [set() for _ in range(count)]
    heap = []
    step = max(1, min(BLOCK, COMPARED // max(1, count)))  # bounds the table made at once
    for start in range(0, count, step):
        likeness = mean[start:start + step] @ mean[start:].T
        a, b = np.nonzero(likeness >= GROUP_LIKE - NEAR_SLACK)  # an average can rise a little after a merge
        upper = a < b
        a, b = a[upper], b[upper]
        values = likeness[a, b]
        del likeness
        for i, j, like in zip((a + start).tolist(), (b + start).tolist(), values.tolist()):
            near_of[i].add(j)
            near_of[j].add(i)
            if like >= GROUP_LIKE and (held is None or held[i].isdisjoint(held[j])):
                heap.append((-like, i, j, 0, 0))
    heapify(heap)
    into = list(range(count))  # the group each one was merged into, always a smaller number
    stamp = [0] * count        # changes with every merge, so older entries of the heap are passed over; -1: gone
    while heap:
        _, i, j, stamp_i, stamp_j = heappop(heap)
        if stamp[i] != stamp_i or stamp[j] != stamp_j:
            continue
        sums[i] += sums[j]
        size[i] += size[j]
        into[j] = i
        stamp[i] += 1
        stamp[j] = -1
        if held is not None:  # the smaller set goes into the larger one
            larger, smaller = (held[i], held[j]) if len(held[i]) >= len(held[j]) else (held[j], held[i])
            larger |= smaller
            held[i], held[j] = larger, None
        around = (near_of[i] | near_of[j]) - {i, j}
        near_of[j] = set()
        near_of[i] = {k for k in around if stamp[k] >= 0}
        for k in near_of[i]:
            near_of[k].discard(j)
            near_of[k].add(i)
            like = float(sums[i] @ sums[k]) / (size[i] * size[k])
            if like >= GROUP_LIKE and (held is None or held[i].isdisjoint(held[k])):
                a, b = (i, k) if i < k else (k, i)
                heappush(heap, (-like, a, b, stamp[a], stamp[b]))
    for number in range(count):
        into[number] = into[into[number]]
    return np.array(into, dtype=np.int64)


def _second_detections(photos, boxes, score, strength) -> np.ndarray:
    """The rows that are a second detection of a face: in one photo, overlapping (SAME_FACE) a detection that is better
    (score, then strength, then row order) and is itself not such a second one."""
    count = len(photos)
    order = np.lexsort((np.arange(count), -strength, -score, photos))  # by photo, the best first
    photo = photos[order]
    box = boxes[order].astype(np.float64)
    pairs = []
    for step in range(1, count):
        first = np.flatnonzero(photo[:-step] == photo[step:])
        if not len(first):
            break
        a, b = box[first], box[first + step]
        width = np.minimum(a[:, 0] + a[:, 2], b[:, 0] + b[:, 2]) - np.maximum(a[:, 0], b[:, 0])
        height = np.minimum(a[:, 1] + a[:, 3], b[:, 1] + b[:, 3]) - np.maximum(a[:, 1], b[:, 1])
        both = np.maximum(width, 0) * np.maximum(height, 0)
        either = a[:, 2] * a[:, 3] + b[:, 2] * b[:, 3] - both
        near = first[(both > 0) & (both >= SAME_FACE * either)]
        pairs.extend(zip(near.tolist(), (near + step).tolist()))
    second = set()
    for better, worse in sorted(pairs):
        if better not in second:
            second.add(worse)
    return order[sorted(second)]


# ---------------------------------------------------------------- the answer

class Group(NamedTuple):
    id: str         # from the id of the most typical face, so an unchanged group keeps it
    faces: tuple    # face ids, the most typical first
    sure: tuple     # bool per face: at least GROUP_SURE to the group's middle


class Question(NamedTuple):
    group: Group    # "are these also ...
    person_id: str  # ... this person?"
    likeness: float


class Counts(NamedTuple):
    photos: int     # files (registry keys) with a confirmed or an auto face of the person
    confirmed: int  # faces the user said are the person
    auto: int       # faces VBLIS named
    maybe: int      # faces the person is suggested for


class PeopleView(NamedTuple):
    person_of: Mapping[str, tuple]     # face id -> (person id, "you" | "auto")
    maybe_of: Mapping[str, tuple]      # face id -> (person id,) or (person id, person id), the likelier first
    groups: tuple                      # Group without a name, the largest first
    questions: tuple                   # Question, the likeliest first
    files_of: Mapping[str, frozenset]  # person id -> registry keys (nobody without a file has an entry)
    people_of: Mapping[str, tuple]     # registry key -> ((person id, source), ...), the user's first
    counts: Mapping[str, Counts]       # person id -> Counts, of every person
    clear_faces: int                   # clear faces of the collection, hidden ones too
    photos_with_faces: int             # files (registry keys) of the collection with a found face, clear or not
    hidden_faces: frozenset            # current face ids (of the face file) that are hidden
    decided_as: Mapping[str, str]      # current face id -> the id its decision is stored under, where the two differ


EMPTY_VIEW = PeopleView(_EMPTY, _EMPTY, (), (), _EMPTY, _EMPTY, _EMPTY, 0, 0, frozenset(), _EMPTY)


class _Grouping(NamedTuple):
    faces_key: tuple
    files_version: object
    row_of: dict          # face id -> row, of every face of the snapshot
    rows: np.ndarray      # the rows that were grouped
    labels: np.ndarray    # their groups
    grouped: np.ndarray   # bool [N]: the row is one of `rows`
    left_out: tuple       # the rows that were not grouped because their faces are hidden
    clear_faces: int
    photos_with_faces: int


class _Published(NamedTuple):
    key: tuple
    view: PeopleView


class PeopleIndex:
    """Many readers, one builder: a finished view is published by one assignment, so a reader that takes no lock sees a
    complete view; a build takes `_build_lock`, so only one runs at a time and the others reuse its result."""

    def __init__(self):
        self._build_lock = threading.Lock()
        self._state_lock = threading.Lock()  # guards publishing against reset
        self._generation = 0
        self._current: Optional[_Published] = None
        self._grouping: Optional[_Grouping] = None
        self.builds = 0      # views built (tests)
        self.groupings = 0   # times the faces were grouped (tests)

    def finished(self, people_version) -> Optional[PeopleView]:
        """The last finished view, however old its faces and files, when it was made from the user's decisions of
        `people_version` or later; None otherwise. Never builds and never waits."""
        entry = self._current
        return entry.view if entry is not None and entry.key[2] >= people_version else None

    def reset(self):
        """Forgets the view and the groups (the collection was switched, the stores were closed or deleted); a build
        that started before is not published."""
        with self._state_lock:
            self._generation += 1
            self._current = None
            self._grouping = None

    def view(self, faces, people, files, files_version, reuse_stale=False, wait=True) -> PeopleView:
        """The PeopleView of a FaceSnapshot, a PeopleSnapshot and `files` ({file key: (registry key, ...)} of the
        active collection), built first (or again after a change) when needed. `files_version` stands for `files`; None
        means it is not known, so nothing is reused. `reuse_stale` gives the last view, however old its faces and files.
        wait=False: while another thread builds, the last view, or an empty one. Neither ever gives a view that was
        made from older decisions of the user than `people` holds."""
        faces_key = (faces.version, len(faces.ids))  # a store that could not read gives an empty one of this version
        key = (faces_key, files_version, people.version)
        entry = self._current
        if self._usable(entry, key, reuse_stale):
            return entry.view
        if not self._build_lock.acquire(blocking=wait):
            finished = self.finished(people.version)
            return EMPTY_VIEW if finished is None else finished
        try:
            entry = self._current
            if self._usable(entry, key, reuse_stale):
                return entry.view
            with self._state_lock:
                generation = self._generation
                grouping = self._grouping
            if grouping is not None and grouping.faces_key == faces_key:
                row_of = grouping.row_of
            else:
                row_of = dict(zip(faces.ids, range(len(faces.ids))))
            matched = _rows_of_decisions(row_of, faces, people)
            hidden = {matched[face_id] for face_id in people.hidden if face_id in matched}
            if not _still_good(grouping, faces_key, files_version, hidden):
                grouping = _group_collection(faces_key, faces, files, files_version, row_of, hidden)
                self.groupings += 1
            view = _name(grouping, faces, people, files, matched, hidden)
            self.builds += 1
            with self._state_lock:
                # A request that read the people before a change can build after it: its view is not published over
                # the newer one
                if generation == self._generation and (self._current is None or self._current.key[2] <= key[2]):
                    self._current = _Published(key, view)
                    self._grouping = grouping
            return view
        finally:
            self._build_lock.release()

    @staticmethod
    def _usable(entry, key, reuse_stale) -> bool:
        if entry is None:
            return False
        return bool((reuse_stale and entry.key[2] >= key[2]) or (key[1] is not None and entry.key == key))


# ---------------------------------------------------------------- stage 1: the groups of the collection

def _group_collection(faces_key, faces, files, files_version, row_of, hidden) -> _Grouping:
    """`hidden`: the rows of the faces the user hid."""
    count = len(faces.ids)
    inside = np.fromiter((key in files for key in faces.keys), dtype=bool, count=count)
    clear = inside & faces.clear
    number_of = {}
    photos = np.fromiter((number_of.setdefault(key, len(number_of)) for key in faces.keys), dtype=np.int64,
                         count=count)
    grouped = clear.copy()
    candidates = np.flatnonzero(clear)
    grouped[candidates[_second_detections(photos[candidates], faces.boxes[candidates], faces.score[candidates],
                                          faces.strength[candidates])]] = False
    # After the second detections: hiding a face must not bring up its other detection
    left_out = tuple(row for row in hidden if grouped[row])
    grouped[list(left_out)] = False
    rows = np.flatnonzero(grouped)
    labels = group_faces(faces.vectors[rows], faces.strength[rows], photos[rows])
    with_faces = sum(len(files[key]) for key in faces.rows_of if key in files)
    return _Grouping(faces_key, files_version, row_of, rows, labels, grouped, left_out, int(clear.sum()), with_faces)


def _still_good(grouping, faces_key, files_version, hidden) -> bool:
    """Whether the groups made before still do: the same faces and files, no face that was left out is shown again, and
    at most REGROUP_AFTER of the grouped ones are hidden by now (those are dropped when the names are given)."""
    if (grouping is None or files_version is None or grouping.faces_key != faces_key
            or grouping.files_version != files_version):
        return False
    if any(row not in hidden for row in grouping.left_out):
        return False
    return sum(1 for row in hidden if grouping.grouped[row]) <= REGROUP_AFTER


# ---------------------------------------------------------------- stage 2: the names

def _overlap(a, b) -> float:
    """Intersection over union of two boxes (x, y, w, h)."""
    width = min(a[0] + a[2], b[0] + b[2]) - max(a[0], b[0])
    height = min(a[1] + a[3], b[1] + b[3]) - max(a[1], b[1])
    if width <= 0 or height <= 0:
        return 0.0
    both = width * height
    return both / (a[2] * a[3] + b[2] * b[3] - both)


def _rows_of_decisions(row_of, faces, people) -> dict:
    """{face id of a decision: the row of that face}, of everything the user decided: confirmed, refused, hidden. A
    decision whose face the snapshot does not have goes to a face of the same file that nothing was decided about and
    whose box overlaps its box enough (a new scan can find a face a few pixels elsewhere, which gives it another id):
    the best overlap first, one face for one decision."""
    rows, stale = {}, {}

    def note(face_id, entry):
        row = row_of.get(face_id)
        if row is not None:
            rows[face_id] = row
        elif face_id not in stale or entry.at > stale[face_id].at:
            stale[face_id] = entry

    for face_id, decision in people.confirmed.items():
        note(face_id, decision)
    for face_id, decisions in people.refused.items():
        for decision in decisions:
            note(face_id, decision)
    for face_id, entry in people.hidden.items():
        note(face_id, entry)
    pairs = []
    for face_id, entry in stale.items():
        for row in faces.rows_of.get(entry.file_key, ()):
            new = faces.ids[row]
            if new in people.confirmed or new in people.refused or new in people.hidden:
                continue
            overlap = _overlap(entry.box, faces.boxes[row].tolist())
            if overlap >= SAME_BOX:
                pairs.append((-overlap, -entry.at, face_id, row))
    taken = set()
    for _, _, face_id, row in sorted(pairs):
        if face_id not in rows and row not in taken:
            rows[face_id] = row
            taken.add(row)
    return rows


def _confirmed_elsewhere(faces, confirmed) -> dict:
    """{row: the people the user confirmed for another face of that row's photo}: a person is in a photo once. Another
    detection of the confirmed face is not another face. `confirmed`: [(face id, row or None, decision)]."""
    own = {row: decision.person_id for _, row, decision in confirmed if row is not None}
    elsewhere = {}
    for _, row, decision in confirmed:
        others = faces.rows_of.get(decision.file_key, ())
        if not others:
            continue
        box = decision.box if row is None else faces.boxes[row].tolist()
        for other in others:
            if other == row or own.get(other) == decision.person_id:
                continue
            if _overlap(box, faces.boxes[other].tolist()) < SAME_FACE:
                elsewhere.setdefault(other, set()).add(decision.person_id)
    return elsewhere


def _add(sums, key, vector):
    total = sums.get(key)
    if total is None:
        sums[key] = np.array(vector, dtype=np.float64)
    else:
        total += vector


def _unit_rows(sums) -> np.ndarray:
    """float32 rows of length 1 of a list of vectors (or a matrix); one without a direction stays all zero."""
    matrix = np.asarray(sums, dtype=np.float64).reshape(-1, VECTOR_DIM)
    length = np.linalg.norm(matrix, axis=1, keepdims=True)
    return np.divide(matrix, length, out=np.zeros_like(matrix), where=length > TINY).astype(np.float32)


class _Names:
    """What the user's decisions say, ready for comparing."""

    def __init__(self, faces, people, files, matched):
        self.confirmed = []        # of files of the collection: (face id of the decision, its row or None, decision)
        self.row_person = {}       # row -> the person the user confirmed it for
        clear_sums, other_sums = {}, {}
        for face_id, decision in people.confirmed.items():
            if decision.person_id not in people.people:
                continue
            row = matched.get(face_id)
            if decision.file_key in files:
                self.confirmed.append((face_id, row, decision))
                if row is not None:
                    self.row_person[row] = decision.person_id
            if row is None:  # whether it was clear is not known; it counts
                _add(clear_sums, decision.person_id, decision.vector)
            else:
                _add(clear_sums if faces.clear[row] else other_sums, decision.person_id, faces.vectors[row])

        # A person is one average: of the clear confirmed faces, of the others only when there is no clear one
        sums = {person: clear_sums.get(person, other_sums.get(person)) for person in people.people}
        averages = _unit_rows([total for total in sums.values() if total is not None])
        known = [person for person, total in sums.items() if total is not None]
        usable = averages.any(axis=1)
        self.people = [person for person, ok in zip(known, usable.tolist()) if ok]  # the column of each average
        self.averages = averages[usable]
        self.column = {person: number for number, person in enumerate(self.people)}

        self.refused_rows = {}     # row -> {person the user said it is not}
        batches = {}               # (person, batch) -> vector sum
        for face_id, decisions in people.refused.items():
            row = matched.get(face_id)
            for decision in decisions:
                if row is not None:
                    self.refused_rows.setdefault(row, set()).add(decision.person_id)
                _add(batches, (decision.person_id, decision.batch),
                     decision.vector if row is None else faces.vectors[row])
        per_person = {}
        for (person, _), total in batches.items():
            if person in self.column:
                per_person.setdefault(self.column[person], []).append(total)
        self.refusal_rivals = {column: _unit_rows(totals) for column, totals in per_person.items()}

        hidden = {}                # batch -> vector sum
        for face_id, entry in people.hidden.items():
            row = matched.get(face_id)
            _add(hidden, entry.batch, entry.vector if row is None else faces.vectors[row])
        self.hidden_rivals = _unit_rows(list(hidden.values()))

        self.blocked_rows = _confirmed_elsewhere(faces, self.confirmed)  # row -> {person in its photo already}
        # row -> the people it cannot be: refused, or in the photo already. They still count as rivals
        self.excluded_rows = dict(self.blocked_rows)
        for row, persons in self.refused_rows.items():
            self.excluded_rows[row] = persons | self.excluded_rows.get(row, set())


def _name(grouping, faces, people, files, matched, hidden_rows) -> PeopleView:
    """The rules of docs/plan-v0110-contracts.md section 6, on the groups made before."""
    names = _Names(faces, people, files, matched)
    count = len(faces.ids)
    hidden = np.zeros(count, dtype=bool)
    hidden[list(hidden_rows)] = True
    keep = ~hidden[grouping.rows]
    rows, labels = grouping.rows[keep], grouping.labels[keep]
    listed_rows, listed_group, single_rows, named_rows, named_columns, excluded_groups = _sort_out(
        names, rows, labels, count)

    # The faces of a group that has a name: each one that is like the person gets it too
    named_vectors = faces.vectors[named_rows]
    likeness = np.einsum("ij,ij->i", named_vectors, names.averages[named_columns])
    free = np.fromiter((names.people[column] not in names.blocked_rows.get(row, ())
                        for row, column in zip(named_rows.tolist(), named_columns.tolist())),
                       dtype=bool, count=len(named_rows))
    like = (likeness >= NAME_LIKE) & free
    auto = list(zip(named_rows[like].tolist(), named_columns[like].tolist(), likeness[like].tolist()))
    single_rows = np.sort(np.concatenate([single_rows, named_rows[~like]]))

    groups, questions, rivals, question_rivals, question_columns = _listed_groups(
        names, faces, listed_rows, listed_group, excluded_groups)
    general = np.concatenate([names.hidden_rivals, rivals])
    more, maybe = _singles(names, faces, single_rows, general, question_rivals, question_columns)
    auto, lost = _one_per_photo(faces, auto + more)
    maybe.extend(_instead(names, faces, lost))
    return _view(grouping, faces, people, files, names, matched, hidden_rows, auto, maybe, groups, questions)


def _one_per_photo(faces, auto) -> tuple:
    """([(row, column)] of the faces that keep their name, [(row, column)] of those that lose it) of [(row, column,
    likeness)]: when two faces of one photo would be the same person, only the likelier one is."""
    kept, lost, taken = [], [], set()
    for row, column, _ in sorted(auto, key=lambda item: (-item[2], item[0])):
        place = (faces.keys[row], column)
        if place in taken:
            lost.append((row, column))
        else:
            taken.add(place)
            kept.append((row, column))
    return kept, lost


def _instead(names, faces, lost) -> list:
    """[(row, (column, ...))]: who else to suggest for the faces that lost their name to another face of the photo."""
    maybe = []
    for row, taken in lost:
        likeness = names.averages @ faces.vectors[row]
        likeness[[taken] + [names.column[p] for p in names.excluded_rows.get(row, ()) if p in names.column]] = -np.inf
        best = np.argsort(-likeness, kind="stable")[:2].tolist()
        suggested = tuple(column for column in best if likeness[column] >= MAYBE_LIKE)
        if suggested:
            maybe.append((row, suggested))
    return maybe


def _sort_out(names, rows, labels, count) -> tuple:
    """What becomes of the grouped faces the user has not decided: (rows of the groups to list as a question or without
    a name, the group number of each, rows that count as single faces, rows of groups that have a name, the column of
    that person, {group number: the people the group cannot be asked for})."""
    empty = np.zeros(0, dtype=np.int64)
    if not len(rows):
        return empty, empty, empty, empty, empty, {}
    _, group = np.unique(labels, return_inverse=True)
    group = group.reshape(-1)
    groups = int(group.max()) + 1
    decided = np.zeros(count, dtype=bool)
    decided[list(names.row_person)] = True
    open_faces = ~decided[rows]
    size = np.bincount(group, minlength=groups)
    single, listed, named = 0, 1, 2
    kind = np.where(np.bincount(group[open_faces], minlength=groups) >= 2, listed, single)

    group_of = np.full(count, -1, dtype=np.int64)
    group_of[rows] = group
    confirmed, refused, excluded = {}, {}, {}  # per group: {person: confirmed faces}, {refused}, {impossible}
    for row, person in names.row_person.items():
        number = int(group_of[row])
        if number >= 0:
            per_person = confirmed.setdefault(number, {})
            per_person[person] = per_person.get(person, 0) + 1
    for found, of_rows in ((refused, names.refused_rows), (excluded, names.excluded_rows)):
        for row, persons in of_rows.items():
            number = int(group_of[row])
            if number >= 0:
                found.setdefault(number, set()).update(persons)
    column = np.zeros(groups, dtype=np.int64)
    for number, per_person in confirmed.items():
        if len(per_person) >= 2:  # two people in one group: it says nothing, every face stands for itself
            kind[number] = single
            continue
        (person, faces_of_them), = per_person.items()
        if 2 * faces_of_them >= size[number] and person not in refused.get(number, ()):
            if person in names.column:
                kind[number] = named
                column[number] = names.column[person]
            else:
                kind[number] = single

    kinds = kind[group]
    listed_faces = open_faces & (kinds == listed)
    named_faces = open_faces & (kinds == named)
    return (rows[listed_faces], group[listed_faces], rows[open_faces & (kinds == single)], rows[named_faces],
            column[group[named_faces]], excluded)


def _listed_groups(names, faces, rows, group, excluded) -> tuple:
    """(groups without a name, questions, the middles of the former, the middles of the question groups, the column of
    the person each of those asks about) of the groups in `rows`."""
    none = np.zeros((0, VECTOR_DIM), dtype=np.float32)
    if not len(rows):
        return [], [], none, none, np.zeros(0, dtype=np.int64)
    order = np.argsort(group, kind="stable")
    rows, group = rows[order], group[order]
    starts = np.flatnonzero(np.concatenate(([True], group[1:] != group[:-1])))
    sizes = np.diff(np.append(starts, len(rows)))
    number = np.repeat(np.arange(len(starts)), sizes)
    vectors = faces.vectors[rows]
    middles = _unit_rows(np.add.reduceat(vectors, starts, axis=0, dtype=np.float64))
    likeness = np.einsum("ij,ij->i", vectors, middles[number])
    order = np.lexsort((rows, -likeness, number))
    ordered = rows[order].tolist()
    sure = (likeness[order] >= GROUP_SURE).tolist()

    best, value = np.zeros(len(starts), dtype=np.int64), np.full(len(starts), -np.inf, dtype=np.float32)
    if names.people:
        table = middles @ names.averages.T
        if excluded:  # what any face of the group cannot be, the group cannot: a decided face of it counts too
            for index, original in enumerate(group[starts].tolist()):
                for person in excluded.get(original, ()):
                    if person in names.column:
                        table[index, names.column[person]] = -np.inf
        best = table.argmax(1)
        value = table[np.arange(len(table)), best]
    asked = value >= ASK_LIKE

    groups, questions = [], []
    for index, (start, size) in enumerate(zip(starts.tolist(), sizes.tolist())):
        ids = tuple(faces.ids[row] for row in ordered[start:start + size])
        made = Group(hashlib.sha256(ids[0].encode("ascii")).hexdigest()[:24], ids, tuple(sure[start:start + size]))
        if asked[index]:
            questions.append(Question(made, names.people[best[index]], float(value[index])))
        else:
            groups.append(made)
    groups.sort(key=lambda g: (-len(g.faces), g.id))
    questions.sort(key=lambda q: (-q.likeness, q.group.id))
    return groups, questions, middles[~asked], middles[asked], best[asked]


def _singles(names, faces, rows, general, question_rivals, question_columns) -> tuple:
    """([(row, column, likeness)] of the single faces that are named, [(row, (column, ...))] of those a name is only
    suggested for). `general`: the rivals of everybody; a question group is a rival of everybody but the person it
    asks about."""
    auto, maybe = [], []
    if not names.people or not len(rows):
        return auto, maybe
    not_at, not_column = [], []  # (position in `rows`, column) of the people a face cannot be
    if names.excluded_rows:
        position = dict(zip(rows.tolist(), range(len(rows))))
        for row, persons in names.excluded_rows.items():
            at = position.get(row)
            if at is None:
                continue
            for person in persons:
                if person in names.column:
                    not_at.append(at)
                    not_column.append(names.column[person])
    not_at = np.array(not_at, dtype=np.int64)
    not_column = np.array(not_column, dtype=np.int64)

    for start in range(0, len(rows), NAME_BLOCK):
        block = rows[start:start + NAME_BLOCK]
        vectors = faces.vectors[block]
        table = vectors @ names.averages.T
        allowed = table.copy()
        here = (not_at >= start) & (not_at < start + len(block))
        allowed[not_at[here] - start, not_column[here]] = -np.inf
        best = allowed.argmax(1)
        value = allowed[np.arange(len(block)), best]

        # Only a face that is like somebody can be named, so only those are held against the rivals
        near = np.flatnonzero(value >= NAME_LIKE)
        named = near[:0]
        if len(near):
            candidates, person = vectors[near], best[near]
            others = table[near]  # every other person, those it cannot be too
            others[np.arange(len(near)), person] = -np.inf
            rival = others.max(1)
            if len(general):
                rival = np.maximum(rival, (candidates @ general.T).max(1))
            if len(question_rivals):
                asked = candidates @ question_rivals.T
                asked[question_columns[None, :] == person[:, None]] = -np.inf
                rival = np.maximum(rival, asked.max(1))
            for column in np.unique(person).tolist():
                refusals = names.refusal_rivals.get(column)
                if refusals is not None:
                    theirs = person == column
                    rival[theirs] = np.maximum(rival[theirs], (candidates[theirs] @ refusals.T).max(1))
            ahead = value[near] - rival >= NAME_LEAD
            named = near[ahead]
            auto.extend(zip(block[named].tolist(), person[ahead].tolist(), value[named].tolist()))

        suggest = value >= MAYBE_LIKE
        suggest[named] = False
        at = np.flatnonzero(suggest)
        if not len(at):
            continue
        rest = allowed[at]
        rest[np.arange(len(at)), best[at]] = -np.inf
        second = rest.argmax(1)
        second_value = rest[np.arange(len(at)), second]
        for row, first, next_one, like in zip(block[at].tolist(), best[at].tolist(), second.tolist(),
                                              second_value.tolist()):
            maybe.append((row, (first, next_one) if like >= MAYBE_LIKE else (first,)))
    return auto, maybe


def _view(grouping, faces, people, files, names, matched, hidden_rows, auto, maybe, groups, questions) -> PeopleView:
    person_of, on_file, confirmed_count, auto_count, maybe_count = {}, {}, {}, {}, {}
    for face_id, row, decision in names.confirmed:
        person = decision.person_id
        person_of[face_id] = (person, "you")
        if row is not None:  # a new scan may have given the face another id
            person_of[faces.ids[row]] = (person, "you")
        confirmed_count[person] = confirmed_count.get(person, 0) + 1
        for registry_key in files[decision.file_key]:
            on_file.setdefault(registry_key, {})[person] = "you"
    for row, column in auto:
        person = names.people[column]
        person_of[faces.ids[row]] = (person, "auto")
        auto_count[person] = auto_count.get(person, 0) + 1
        for registry_key in files[faces.keys[row]]:
            on_file.setdefault(registry_key, {}).setdefault(person, "auto")
    maybe_of = {}
    for row, columns in maybe:
        suggested = tuple(names.people[column] for column in columns)
        maybe_of[faces.ids[row]] = suggested
        for person in suggested:
            maybe_count[person] = maybe_count.get(person, 0) + 1

    order = {person: number for number, person in enumerate(people.people)}
    files_of, people_of = {}, {}
    for registry_key, found in on_file.items():
        people_of[registry_key] = tuple(sorted(found.items(), key=lambda item: (item[1] != "you", order[item[0]])))
        for person in found:
            files_of.setdefault(person, set()).add(registry_key)
    counts = {person: Counts(len(files_of.get(person, ())), confirmed_count.get(person, 0), auto_count.get(person, 0),
                             maybe_count.get(person, 0)) for person in people.people}
    return PeopleView(
        MappingProxyType(person_of),
        MappingProxyType(maybe_of),
        tuple(groups),
        tuple(questions),
        MappingProxyType({person: frozenset(found) for person, found in files_of.items()}),
        MappingProxyType(people_of),
        MappingProxyType(counts),
        grouping.clear_faces,
        grouping.photos_with_faces,
        frozenset(faces.ids[row] for row in hidden_rows),
        MappingProxyType({faces.ids[row]: stored for stored, row in matched.items() if faces.ids[row] != stored}),
    )
