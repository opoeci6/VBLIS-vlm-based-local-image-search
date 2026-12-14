"""Builds characters.json: the catalogue of the characters the anime head knows (names, series, search names).

    python -I api/tools/anime/build_names.py --opencc .cache/anime/opencc [--offline]
        [--extra-tags new.csv --extra-ips ips.json --extra-coverage coverage.json]

Inputs (all local; the network is touched only for the Chinese names of the series, Wikidata's API, one request per
second, cached under .cache/anime/names/series/):
    .cache/anime/wd-v3-tags/vit_selected_tags.csv   the characters (category 4), in the order of the head's columns
    .cache/anime/pixai-tags/selected_tags.csv       column ips: the series of a character (Apache-2.0)
    .cache/anime/names/coverage.json                per character tag: Danbooru other names, Wikidata labels
                                                    (the Bangumi values in it are never used: its terms forbid it)
    api/tools/anime/name_overrides.tsv              hand-written corrections
Extra characters (the ones VBLIS trained itself, after WD's 2,751; all three are optional):
    --extra-tags      CSV tag_id,name,category,count of the new characters, in the order of the head's columns
                      (every category must be 4); they come after WD's rows
    --extra-ips       JSON {tag: [series tags]} for the new characters PixAI's list lacks (PixAI wins when it has one)
    --extra-coverage  JSON in the format of coverage.json, merged over it (a tag in both takes the extra entry); a new
                      character without an entry gets no Chinese name and no search names

Outputs: .cache/anime/assets/characters.json and .cache/anime/names/catalog-check.md (80 characters to skim, some of
them new ones). With extra characters the file also has "everyday": the English names of the new characters that are
one word AND a whole general tag of WD v3's or PixAI's lists (Cream, Angel, Witch: a word people search pictures for,
while Kei or Columbina are not), as written; the app normalises them and keeps them from searching on Enter.

The rules for the Chinese name of a character, in order: the override file; the Wikidata label (only from the item
found by the character's first name, and only when two items do not disagree); a Danbooru other name that is
Chinese. A name is Chinese when it holds Han characters only and either has a character that Japanese does not use
(simplified or traditional only) or a middle dot, or is a plain kanji name that is not a nickname of another name.
When unsure the name stays empty: a wrong name is worse than none. A costume variant of a listed character (its base
tag is on the list) gets the base's Chinese name plus the variant in parentheses.
"""
import argparse
import csv
import hashlib
import json
import random
import re
import sys
import time
import unicodedata
import urllib.parse
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from character_catalog import normalize  # noqa: E402  (the one definition of how names are compared)

ROOT = Path(__file__).resolve().parents[3]
CHARACTER_CATEGORY = "4"
MAX_NAMES = 12
MAX_PRINTED = 200  # names listed one by one in the summary
WIKIDATA_API = "https://www.wikidata.org/w/api.php"
USER_AGENT = "vblis-anime-build/0.1"
MIN_SECONDS_BETWEEN_REQUESTS = 2.0  # the limit is 1 per second; the server answers 429 after a burst at 1 per second
MAX_RETRY_WAIT = 120
MAX_CONSECUTIVE_ERRORS = 3

HAN = re.compile(r"[㐀-䶿一-鿿豈-﫿\U00020000-\U0002fa1f]")
KANA = re.compile(r"[぀-ヿㇰ-ㇿｦ-ﾟ]")
HANGUL = re.compile(r"[가-힯ᄀ-ᇿ㄰-㆏]")
DOTS = dict.fromkeys(map(ord, "・･‧•∙"), "·")
PAREN_TAIL = re.compile(r"^(.*?)\s*\(([^()]*)\)\s*$")
TAG_GROUPS = re.compile(r"^(.*?)((?:_\([^()]+\))+)$")
ONE_GROUP = re.compile(r"_\(([^()]+)\)")
NOISE = re.compile(r"\d{4}|誕生祭|生誕祭|誕生日|イラスト|新衣装|の日$|[ _]Art$|(?<=[a-z])Art$|[ _]art$")

# A trailing "(x)" of a character tag that names a series although x is not one of the character's series tags
SERIES_GROUP_ALIASES = {
    "kancolle": "kantai_collection", "sao": "sword_art_online", "sao-alo": "sword_art_online",
    "ff4": "final_fantasy_iv", "ff10": "final_fantasy_x", "ff11": "final_fantasy_xi", "ff14": "final_fantasy_xiv",
    "dq3": "dragon_quest_iii", "dq4": "dragon_quest_iv", "dq5": "dragon_quest_v", "pso2": "phantasy_star_online_2",
    "psg": "panty_&_stocking_with_garterbelt", "ttgl": "tengen_toppa_gurren_lagann", "doa": "dead_or_alive",
    "housamo": "tokyo_afterschool_summoners", "kof": "the_king_of_fighters", "ll": "houseki_no_kuni",
    "danmachi": "dungeon_ni_deai_wo_motomeru_no_wa_machigatteiru_darou_ka", "gochiusa": "gochuumon_wa_usagi_desu_ka?",
    "neptunia": "neptune_(series)", "fate/apocrypha": "fate_(series)", "fate/prototype": "fate_(series)",
    "koha-ace": "fate_(series)", "touhou_bougetsushou": "touhou", "the_legend_of_luoxiaohei": "luo_xiaohei_zhanji",
    "gegege_no_kitarou_6": "gegege_no_kitarou",
    "idolmaster_cinderella_girls_anime": "idolmaster_cinderella_girls",
}
# Series tags the overrides file may always name (new characters of no series are filed under "original")
ALWAYS_SERIES = {"original"}
SMALL_WORDS = {"the", "of", "a", "an", "and", "in", "on", "to", "no", "wa", "ni", "wo", "de", "ga", "for", "und"}
ROMAN = re.compile(r"^(?=[ivx]{2,5}$)x{0,3}(ix|iv|v?i{0,3})$")


# --------------------------------------------------------------------------------------------------- Chinese text
class Chinese:
    """Simplified/traditional/Japanese conversions from the OpenCC package and its dictionaries."""

    def __init__(self, folder):
        sys.path.insert(0, str(Path(folder).resolve()))
        try:
            import opencc
            self.converter = opencc.OpenCC("t2s")
            dictionaries = Path(opencc.__file__).parent / "dictionary"
            ts = self._read_pairs(dictionaries / "TSCharacters.txt")
            st = self._read_pairs(dictionaries / "STCharacters.txt")
            jp = self._read_pairs(dictionaries / "JPVariants.txt")  # traditional -> Japanese
        except Exception as e:
            sys.exit(f"error: cannot use OpenCC from {folder}: {e}")
        self.ts = {k: v for k, v in ts.items() if v != k}
        st = {k: v for k, v in st.items() if v != k}
        japanese = set(jp.values())
        # a character only Japanese uses -> its traditional form (then simplified by t2s)
        self.jp_only = {v: k for k, v in jp.items() if v != k and v not in self.ts and v not in st}
        # characters that say "this is Chinese": simplified forms Japanese does not use, traditional forms Japan changed
        self.evidence = {c for c in st if c not in japanese and c not in self.ts}
        self.evidence |= {k for k in jp if k in self.ts}
        self.ts_table = self.t2s_table()

    @staticmethod
    def _read_pairs(path):
        pairs = {}
        for line in path.read_text(encoding="utf-8").splitlines():
            key, _, values = line.partition("\t")
            value = values.split(" ")[0] if values else ""
            if len(key) == 1 and len(value) == 1:
                pairs[key] = value
        return pairs

    def simplify(self, text):
        """Simplified Chinese: Japanese-only kanji go through their traditional form first."""
        return self.converter.convert("".join(self.jp_only.get(c, c) for c in text))

    def has_evidence(self, text):
        return "·" in text or any(c in self.evidence for c in text)

    def t2s_table(self):
        """{character: simplified character} for matching what the user types (traditional and Japanese forms)."""
        table = dict(self.ts)
        for jp, trad in self.jp_only.items():
            simple = self.ts.get(trad, trad)
            if simple != jp:
                table[jp] = simple
        return dict(sorted(table.items()))


def clean_name(text):
    """NFKC, middle dots unified, trimmed."""
    return unicodedata.normalize("NFKC", text).translate(DOTS).strip()


def is_chinese_text(text):
    """Han characters (and middle dots between them) only: no kana, Hangul, Latin, digits, spaces or brackets."""
    return bool(text) and bool(HAN.search(text)) and all(HAN.match(c) or c == "·" for c in text)


def split_paren(name):
    """(name without a trailing "(...)", the text inside it or None)."""
    m = PAREN_TAIL.match(name)
    if m and m.group(1):
        return m.group(1), m.group(2)
    return name, None


# ------------------------------------------------------------------------------------------------------ tags
def squash(text):
    """Letters and digits only, lower case, accents removed: the form two English names are compared in."""
    text = unicodedata.normalize("NFKD", text.replace("&", " and ")).encode("ascii", "ignore").decode().lower()
    return re.sub(r"[^a-z0-9]", "", text)


def title_case(text, small_words=False):
    """Words capitalised (the rest left alone); tag underscores become spaces."""
    text = re.sub(r"(^|[ /(])([^\W\d_])", lambda m: m.group(1) + m.group(2).upper(), text.replace("_", " ").strip())
    if small_words:
        words = text.split(" ")
        text = " ".join(w.lower() if i and w.lower().strip("!?.,:") in SMALL_WORDS else w for i, w in enumerate(words))
        text = " ".join(w.upper() if ROMAN.match(w.lower()) else w for w in text.split(" "))
    return text


def series_english(tag):
    """The English name of a series tag: words capitalised, "_(series)" dropped (name_overrides.tsv fixes the rest)."""
    return title_case(re.sub(r"_\(series\)$", "", tag), small_words=True)


def is_series_group(group, ips, known_series):
    """True when the last "(x)" of a character tag names a series (x is a series tag, an alias, or part of one)."""
    if group in ips or group in known_series or group in SERIES_GROUP_ALIASES:
        return True
    key = squash(group)
    return len(key) >= 4 and any(key in squash(i) for i in ips)


def parse_tag(tag, ips, known_series):
    """(core, variant groups, series group or None): aris_(maid)_(blue_archive) gives aris, [maid], blue_archive."""
    m = TAG_GROUPS.match(tag)
    if not m:
        return tag, [], None
    groups = ONE_GROUP.findall(m.group(2))
    if is_series_group(groups[-1], ips, known_series):
        return m.group(1), groups[:-1], groups[-1]
    return m.group(1), groups, None


def english_name(core, variants):
    return " ".join([title_case(core)] + [f"({title_case(v)})" for v in variants])


def find_base(core, variants, series_group, tag_ids):
    """The tag of the character this one is a costume or form of, with the groups that differ: (base tag, groups)."""
    tail = f"_({series_group})" if series_group else ""
    for keep in range(len(variants) - 1, -1, -1):
        base = core + "".join(f"_({v})" for v in variants[:keep]) + tail
        if base in tag_ids:
            return base, variants[keep:]
    return None, []


# --------------------------------------------------------------------------------------------- Chinese names
LABEL_RANK = {k: i for i, k in enumerate(
    ["zh-hans", "zh-cn", "zh-sg", "zh-my", "zh", "zh-hant", "zh-tw", "zh-hk", "zh-mo"])}  # simplified first
COMPOUND = re.compile(r"[、,，/&]")


def wikidata_candidates(entry, ch):
    """([(simplified text, label rank, qid, has evidence)], ambiguous) for the items of the character's first name.

    Only the items found by the name that comes first in Danbooru's list count: one found by a later name is often
    another thing (ミク, フラン, 先生), and so is one found by a short name (size under 4, unless it is the very first
    name). When that name found several items (ノワール, カスミ, アイリス) the answer is ambiguous. A kanji name that
    found an item must agree with its label (長門 finds Naruto's 培因, who is not a ship)."""
    others = entry.get("danbooru_other_names") or []
    firsts = {}  # name -> where it first appears in the list, with or without its "(series)"
    for i, other in enumerate(others):
        firsts.setdefault(other, i)
        firsts.setdefault(split_paren(clean_name(other))[0], i)
    ranked = [(firsts.get(item.get("matched") or "", len(others)), item) for item in entry["wikidata"]["items"]]
    if not ranked:
        return [], False
    index = min(i for i, _ in ranked)
    top = [item for i, item in ranked if i == index]
    out = []
    for item in top:
        if not item.get("labels"):
            continue
        matched = clean_name(item.get("matched") or "")
        size = len(normalize(matched))
        if size < 4 and not (index == 0 and size >= 2):
            continue
        stripped = split_paren(matched)[0]
        reference = ch.simplify(stripped) if is_chinese_text(stripped) else None
        for lang, label in item["labels"].items():
            label = clean_name(label)
            if lang not in LABEL_RANK or not is_chinese_text(label) or COMPOUND.search(label):
                continue
            text = ch.simplify(label)
            if reference and not agreement(text, [reference]):
                continue
            out.append((text, LABEL_RANK[lang], item["qid"], ch.has_evidence(label)))
    return sorted(out, key=lambda c: c[1]), len({item["qid"] for item in top}) > 1


def danbooru_candidates(entry, ch, keep_qualified=False):
    """[(simplified text, index, has evidence, qualifier)] of the other names that are Chinese.

    A trailing "(x)" names the series ("小绿(碧蓝档案)") and is dropped, unless keep_qualified: then only names that
    have one are returned, with the qualifier apart (the Chinese name of a costume: "神里绫华(花时来信)")."""
    out = []
    for index, raw in enumerate(entry.get("danbooru_other_names") or []):
        name = clean_name(raw)
        base, qualifier = split_paren(name)
        if keep_qualified:
            if qualifier is None or not is_chinese_text(qualifier):
                continue
        elif qualifier is not None:
            name = base
        else:
            base = name
        if not is_chinese_text(base):
            continue
        out.append((ch.simplify(base), index, ch.has_evidence(base), ch.simplify(qualifier) if qualifier else None))
    return out


def agreement(text, others):
    """2 when another source has the same name, 1 when one holds the other, else 0 (after conversion)."""
    key = normalize(text)
    best = 0
    for other in others:
        o = normalize(other)
        if o == key:
            return 2
        if len(min(o, key, key=len)) >= 2 and (o in key or key in o):
            best = 1
    return best


def pick_zh(entry, ch):
    """(Chinese name or None, source) for a character that is not a costume of another listed one."""
    d_all = danbooru_candidates(entry, ch)
    d_texts = [c[0] for c in d_all]
    w_all, ambiguous = wikidata_candidates(entry, ch)
    if ambiguous:  # several items for the same name: only a value another source agrees with
        w_all = [c for c in w_all if agreement(c[0], d_texts) > 0]
    if w_all:
        qids = {c[2] for c in w_all}
        distinct = {normalize(c[0]) for c in w_all}
        scored = sorted((-agreement(c[0], d_texts), -int(c[3]), c[1], n, c[0]) for n, c in enumerate(w_all))
        # items that disagree (lumine: 荧 or 旅行者) need another source to decide
        if len(qids) == 1 or len(distinct) == 1 or scored[0][0] < 0:
            return scored[0][4], "wikidata"
    # The first name of Danbooru's list is the official one: when it is Chinese-looking (kanji), it is the name. A
    # later kanji name is as often a nickname, a school or a team (二柱子, 大人橙, 乳上, 黑森峰女学园) as a name.
    strong = [c for c in d_all if c[2] and len(c[0]) >= 2]
    first = next((c for c in d_all if c[1] == 0), None)
    if first and len(first[0]) < 2:  # the official name is a single character (陈, 橙): the rest are nicknames
        return None, ""
    chosen = first or (min(strong, key=lambda c: c[1]) if strong else None)
    if chosen is None:
        return None, ""
    text = chosen[0]
    if chosen[2] and len(text) <= 3:  # a family name alone (舞园, 丽塔): the full name, when a later name has it
        longer = [c[0] for c in strong if c[0].startswith(text) and len(text) < len(c[0]) <= 12]
        text = min(longer, key=len) if longer else text
    return text, "danbooru" if chosen[2] else "danbooru (kanji)"


def variant_zh(entry, ch, base_zh, dropped):
    """The Chinese name of a costume or form: its own, or the base's with the variant in parentheses."""
    if not base_zh:
        return None, ""
    for text, _, _, qualifier in danbooru_candidates(entry, ch, keep_qualified=True):
        if normalize(text) == normalize(base_zh):
            return f"{base_zh} ({qualifier})", "danbooru (costume)"
    return base_zh + "".join(f" ({title_case(g)})" for g in dropped), "derived"


def search_names(entry, exclude, ch, limit=MAX_NAMES, keep_qualified=False):
    """Further names to search for: the other names without their series, deduplicated, at most MAX_NAMES."""
    seen = {k for k in (normalize(e, ch.ts_table) for e in exclude) if k}
    out = []
    for raw in entry.get("danbooru_other_names") or []:
        name = unicodedata.normalize("NFKC", raw).replace("_", " ").strip()
        if not keep_qualified:
            name = split_paren(name)[0]
        name = name.strip()
        if not name or NOISE.search(name):
            continue
        if len(name) < 2 and not (HAN.search(name) or KANA.search(name) or HANGUL.search(name)):
            continue
        key = normalize(name, ch.ts_table)
        if not key or key in seen:
            continue
        seen.add(key)
        out.append(name)
        if len(out) >= limit:
            break
    return out


# -------------------------------------------------------------------------------------------------- Wikidata
class NetworkStop(RuntimeError):
    pass


class WikidataCache:
    """Wikidata's API: at most one request every MIN_SECONDS_BETWEEN_REQUESTS, every answer cached on disk (a rerun
    needs no network). "Too many requests" is waited out as the server asks; repeated errors stop the whole run."""

    def __init__(self, folder, offline=False):
        self.folder = Path(folder)
        self.offline = offline
        self.last = 0.0
        self.errors = 0
        self.requests = 0
        self.stopped = None
        self.folder.mkdir(parents=True, exist_ok=True)

    def get(self, name, params):
        """The JSON answer of one query; None when offline and not cached. Raises NetworkStop after repeated errors
        (and for every later query that is not cached)."""
        params = dict(params, format="json")
        key = hashlib.sha1(json.dumps(params, sort_keys=True).encode("utf-8")).hexdigest()[:20]
        path = self.folder / f"{name}-{key}.json"
        if path.exists():
            return json.loads(path.read_text(encoding="utf-8"))
        if self.offline:
            return None
        url = WIKIDATA_API + "?" + urllib.parse.urlencode(params)
        while True:
            if self.stopped:
                raise NetworkStop(self.stopped)
            wait = MIN_SECONDS_BETWEEN_REQUESTS - (time.monotonic() - self.last)
            if wait > 0:
                time.sleep(wait)
            retry_after = 0
            try:
                self.last = time.monotonic()
                self.requests += 1
                with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": USER_AGENT}),
                                            timeout=30) as response:
                    data = json.loads(response.read().decode("utf-8"))
                if "error" in data:
                    raise ValueError(str(data["error"])[:200])
                break
            except Exception as e:
                self.errors += 1
                print(f"[Names] Wikidata request failed ({self.errors} in a row): {e}")
                if self.errors >= MAX_CONSECUTIVE_ERRORS:
                    self.stopped = f"{self.errors} requests failed in a row, last: {e}"
                    raise NetworkStop(self.stopped)
                header = getattr(e, "headers", None) and e.headers.get("Retry-After")
                retry_after = int(header) if header and header.isdigit() else 30
                time.sleep(min(retry_after, MAX_RETRY_WAIT))
        self.errors = 0
        path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        return data


WORK = re.compile(r"anime|manga|video game|videogame|game series|franchise|series|film|novel|virtual youtuber|youtuber|"
                  r"vtuber|television|animated|webtoon|manhwa|manhua|role-playing|visual|mobile game|game", re.I)
NOT_WORK = re.compile(r"character|person|given name|family name|surname|disambiguation|album|song|company|"
                      r"manufacturer|episode|season|chapter|volume|soundtrack|list of|species|fictional|studio|"
                      r"publisher|actor|singer", re.I)


def is_work(description):
    return bool(description) and bool(WORK.search(description)) and not NOT_WORK.search(description)


def find_series_qid(wiki, english):
    """The Wikidata item of a series (a work, found by its English name), or None."""
    data = wiki.get("search", {"action": "wbsearchentities", "search": english, "language": "en", "uselang": "en",
                                "type": "item", "limit": "7"})
    if not data:
        return None
    for hit in data.get("search", []):
        label = (hit.get("match") or {}).get("text") or hit.get("label") or ""
        if squash(label) == squash(english) and is_work(hit.get("description")):
            return hit["id"]
    return None


def fetch_series_labels(wiki, qids, ch):
    """{qid: simplified Chinese label or None}; the labels are cached one item at a time."""
    labels = {}
    missing = []
    for qid in sorted(qids):
        cached = wiki.folder / f"entity-{qid}.json"
        if cached.exists():
            labels[qid] = json.loads(cached.read_text(encoding="utf-8"))
        else:
            missing.append(qid)
    for start in range(0, len(missing), 40):
        batch = missing[start:start + 40]
        if wiki.offline:
            break
        data = wiki.get("labels", {"action": "wbgetentities", "ids": "|".join(batch), "props": "labels",
                                   "languages": "|".join(LABEL_RANK)})
        for qid in batch:
            entity = ((data or {}).get("entities") or {}).get(qid)
            if entity is None:
                continue
            found = {lang: v["value"] for lang, v in (entity.get("labels") or {}).items()}
            labels[qid] = found
            (wiki.folder / f"entity-{qid}.json").write_text(json.dumps(found, ensure_ascii=False), encoding="utf-8")
    out = {}
    for qid, found in labels.items():
        best = None
        for lang in sorted(found, key=lambda k: LABEL_RANK.get(k, 99)):
            label = found[lang].strip()  # not NFKC: a title keeps its full-width punctuation (孤独摇滚！)
            if lang in LABEL_RANK and HAN.search(label) and not KANA.search(label) and not HANGUL.search(label):
                best = ch.simplify(label)
                break
        out[qid] = best
    return out


# ---------------------------------------------------------------------------------------------------- inputs
def read_tags(path):
    with open(path, encoding="utf-8", newline="") as f:
        return [r for r in csv.DictReader(f) if r["category"] == CHARACTER_CATEGORY]


def read_extra_tags(path, base_rows):
    """The new characters from their CSV (tag_id,name,category,count), in file order. All must be category 4, and
    neither a tag nor a tag id may repeat or belong to WD's rows."""
    with open(path, encoding="utf-8", newline="") as f:
        rows = list(csv.DictReader(f))
    names = {r["name"] for r in base_rows}
    ids = {r["tag_id"] for r in base_rows}
    for number, r in enumerate(rows, 2):
        if r.get("category") != CHARACTER_CATEGORY:
            sys.exit(f"error: {path}:{number}: {r.get('name')} has category {r.get('category')!r}, not 4")
        if r["name"] in names or r["tag_id"] in ids:
            sys.exit(f"error: {path}:{number}: {r['name']} ({r['tag_id']}) is listed twice or is one of WD's rows")
        names.add(r["name"])
        ids.add(r["tag_id"])
    return rows


def read_ips(path):
    with open(path, encoding="utf-8", newline="") as f:
        return {r["name"]: json.loads(r["ips"]) for r in csv.DictReader(f)}


def read_general_words(*paths):
    """The general tags (category 0) of tag lists, normalised: the things people search pictures for."""
    words = set()
    for path in paths:
        with open(path, encoding="utf-8", newline="") as f:
            words.update(normalize(r["name"]) for r in csv.DictReader(f) if r.get("category") == "0")
    words.discard("")
    return words


def read_overrides(path, tags, series, strict=True, log=print):
    """{kind: {key: value}} from the overrides file; a malformed line or an unknown key is an error.

    kinds: zh (a character's Chinese name, "-" for none), en, names (extra search names, "|" between them), series
    (a character's series tags, "," between them, "-" for none), series_en, series_zh.
    strict=False (a build of WD's characters only, without the new ones the file also corrects): a line about a
    character or series outside this build is skipped and counted instead; a malformed line is still an error."""
    kinds = {"zh": tags, "en": tags, "names": tags, "series": tags, "series_en": None, "series_zh": None}
    series = set(series) | ALWAYS_SERIES
    out = {k: {} for k in kinds}
    skipped = 0
    with open(path, encoding="utf-8") as f:
        for number, line in enumerate(f, 1):
            line = line.rstrip("\r\n")
            if not line.strip() or line.lstrip().startswith("#"):
                continue
            parts = line.split("\t")
            if len(parts) < 3 or parts[0] not in kinds or not parts[1] or not parts[2]:
                sys.exit(f"error: {path}:{number}: expected kind<TAB>key<TAB>value<TAB>note")
            kind, key, value = parts[0], parts[1], parts[2]
            unknown = None
            if key not in (kinds[kind] if kinds[kind] is not None else series):
                unknown = f"unknown tag {key!r}"
            elif kind == "series":
                unknown = next((f"unknown series tag {s!r}" for s in value.split(",") if s != "-" and s not in series),
                               None)
            if unknown and strict:
                sys.exit(f"error: {path}:{number}: {unknown}")
            if unknown:
                skipped += 1
                continue
            out[kind][key] = value
    if skipped:
        log(f"[Names] {skipped} overrides are about characters or series outside this build (skipped)")
    return out


def file_sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


# ----------------------------------------------------------------------------------------------------- build
def build(rows, ips_by_tag, coverage, overrides, ch, wiki, model_sha, log=print, first_extra=None, extra_ips=None,
          general_words=None):
    """(catalogue dict, report dict). rows: the category-4 rows of the tags csv.

    first_extra: the number of WD's own rows; the rows from there on are the characters VBLIS trained. They get
    their series from ips_by_tag (PixAI) or, when PixAI has none, from extra_ips, and the catalogue gets "everyday"
    (the English names of the extra characters that are one word and, when general_words is given, one of those
    normalised words). Without it every row is one of WD's."""
    tags = [r["name"] for r in rows]
    tag_ids = set(tags)
    if first_extra is not None:
        ips_by_tag = dict(ips_by_tag)
        for tag in tags[first_extra:]:
            if not ips_by_tag.get(tag) and (extra_ips or {}).get(tag):
                ips_by_tag[tag] = list(extra_ips[tag])
    known_series = {s for t in tags for s in ips_by_tag.get(t, [])}

    plans = {}
    for tag in tags:
        ips = ips_by_tag.get(tag) or []
        core, variants, series_group = parse_tag(tag, ips, known_series)
        if ips:
            series = list(ips)
        else:
            target = SERIES_GROUP_ALIASES.get(series_group, series_group)
            series = [target] if series_group and target in known_series else []
        if tag in overrides["series"]:
            value = overrides["series"][tag]
            series = [] if value == "-" else value.split(",")
        base, dropped = find_base(core, variants, series_group, tag_ids) if variants else (None, [])
        if base and not series:  # a costume belongs where its character does
            series = list(ips_by_tag.get(base) or [])
        plans[tag] = {"core": core, "variants": variants, "series": series, "base": base, "dropped": dropped}

    series_used = []
    for tag in tags:
        for s in plans[tag]["series"]:
            if s not in series_used:
                series_used.append(s)
    series = series_names(series_used, overrides, ch, wiki, log)

    # The Chinese names: characters first, then their costumes (the one with the fewest differing groups first)
    zh = {}
    source = {}
    order = sorted(tags, key=lambda t: len(plans[t]["variants"]) if plans[t]["base"] else 0)
    for tag in order:
        plan = plans[tag]
        entry = coverage[tag]
        if tag in overrides["zh"]:
            value = overrides["zh"][tag]
            zh[tag], source[tag] = (None if value == "-" else value), "override"
        elif plan["base"]:
            zh[tag], source[tag] = variant_zh(entry, ch, zh.get(plan["base"]), plan["dropped"])
        else:
            zh[tag], source[tag] = pick_zh(entry, ch)
            series_zh = {normalize(series[s]["zh"]) for s in plan["series"] if series[s]["zh"]}
            if zh[tag] and normalize(zh[tag]) in series_zh:  # the name of the work, not of a character (普罗米亚)
                zh[tag], source[tag] = None, ""

    characters = []
    for row in rows:
        tag = row["name"]
        plan = plans[tag]
        entry = coverage[tag]
        en = overrides["en"].get(tag) or english_name(plan["core"], plan["variants"])
        extra = overrides["names"].get(tag, "")
        names = [n for n in extra.split("|") if n]
        names += search_names(entry, [en, tag, zh[tag] or ""] + names, ch, MAX_NAMES - len(names),
                              keep_qualified=bool(plan["base"]))
        characters.append({"id": f"d:{row['tag_id']}", "tag": tag, "en": en, "zh": zh[tag], "names": names,
                           "series": plan["series"]})
    catalog = {"format": 1, "model_sha": model_sha, "series": series, "characters": characters,
               "t2s": ch.t2s_table()}
    if first_extra is not None:
        everyday, seen = [], set()
        for c in characters[first_extra:]:
            word = c["en"] and " " not in c["en"] and (general_words is None or normalize(c["en"]) in general_words)
            if word and c["en"] not in seen:
                seen.add(c["en"])
                everyday.append(c["en"])
        catalog["everyday"] = everyday
    return catalog, {"source": source, "plans": plans, "first_extra": first_extra}


def series_names(series_used, overrides, ch, wiki, log):
    """{series tag: {"en", "zh"}}; the Chinese names from the overrides, else Wikidata."""
    english = {s: overrides["series_en"].get(s) or series_english(s) for s in series_used}
    found = {}
    for number, s in enumerate(series_used, 1):
        if s in overrides["series_zh"]:
            continue
        try:
            qid = find_series_qid(wiki, english[s])
        except NetworkStop as e:
            log(f"[Names] stopped after {number - 1} of {len(series_used)} series: {e}")
            break
        if qid:
            found[s] = qid
        if number % 50 == 0:
            log(f"[Names] series {number}/{len(series_used)}, {wiki.requests} requests")
    labels = {}
    try:
        labels = fetch_series_labels(wiki, set(found.values()), ch)
    except NetworkStop as e:
        log(f"[Names] label fetch stopped: {e}")
    out = {}
    for s in series_used:
        zh = overrides["series_zh"].get(s)
        if zh is None:
            zh = labels.get(found.get(s))
        out[s] = {"en": english[s], "zh": None if zh in (None, "-") else zh}
    return out


# ----------------------------------------------------------------------------------------------------- report
def coverage_numbers(catalog):
    chars = catalog["characters"]
    n = len(chars)
    return {
        "characters": n,
        "zh": sum(1 for c in chars if c["zh"]),
        "names": sum(1 for c in chars if c["names"]),
        "series": sum(1 for c in chars if c["series"]),
        "zh_series": sum(1 for c in chars if c["series"] and all(catalog["series"][s]["zh"] for s in c["series"][:1])),
        "series_total": len(catalog["series"]),
        "series_with_zh": sum(1 for s in catalog["series"].values() if s["zh"]),
    }


def write_check(path, catalog, report, counts):
    """80 characters to skim: the 40 with the highest count and 40 random ones (seed 1).

    With extra characters: the top 40 and 30 random ones of WD's rows, then the 5 most pictured new characters and 5
    random new ones (seed 2)."""
    chars = catalog["characters"]
    first_extra = report.get("first_extra")
    if first_extra is None or first_extra >= len(chars):
        first_extra = len(chars)
    index = list(range(first_extra))
    top = sorted(index, key=lambda i: (-counts[i], i))[:40]
    in_top = set(top)
    rest = [i for i in index if i not in in_top]
    extra = list(range(first_extra, len(chars)))
    if extra:
        extra_top = sorted(extra, key=lambda i: (-counts[i], i))[:5]
        in_extra_top = set(extra_top)
        extra_rest = [i for i in extra if i not in in_extra_top]
        extra_random = random.Random(2).sample(extra_rest, min(5, len(extra_rest)))
        picked = top + random.Random(1).sample(rest, min(30, len(rest))) + extra_top + extra_random
        text = ("The 40 characters with the most pictures on Danbooru, 30 random ones (seed 1), then the 5 most "
                "pictured new characters and 5 random new ones (seed 2). `how` is where the Chinese name came from.")
    else:
        picked = top + random.Random(1).sample(rest, 40)
        text = ("The 40 characters with the most pictures on Danbooru, then 40 random ones (seed 1). `how` is where "
                "the Chinese name came from.")
    lines = ["# Catalogue check", "", text, "",
             "| # | id | tag | count | en | zh | how | series (tag: en / zh) | names |",
             "|---|---|---|---|---|---|---|---|---|"]
    for number, i in enumerate(picked, 1):
        c = chars[i]
        series = "; ".join(f"{s}: {catalog['series'][s]['en']} / {catalog['series'][s]['zh'] or '-'}"
                           for s in c["series"])
        names = ", ".join(c["names"]) or "-"
        lines.append(f"| {number} | {c['id']} | {c['tag']} | {counts[i]} | {c['en']} | {c['zh'] or '-'} | "
                     f"{report['source'][c['tag']] or '-'} | {series or '-'} | {names.replace('|', '/')} |")
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    Path(path).write_text("\n".join(lines) + "\n", encoding="utf-8")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--opencc", required=True, help="folder with the opencc package (pip --target)")
    parser.add_argument("--tags", default=str(ROOT / ".cache/anime/wd-v3-tags/vit_selected_tags.csv"))
    parser.add_argument("--pixai", default=str(ROOT / ".cache/anime/pixai-tags/selected_tags.csv"))
    parser.add_argument("--coverage", default=str(ROOT / ".cache/anime/names/coverage.json"))
    parser.add_argument("--overrides", default=str(Path(__file__).with_name("name_overrides.tsv")))
    parser.add_argument("--series-cache", default=str(ROOT / ".cache/anime/names/series"))
    parser.add_argument("--model", default=str(ROOT / ".cache/anime/models/SmilingWolf__wd-vit-tagger-v3/"
                                               "model.safetensors"), help="the official model.safetensors (SHA-256)")
    parser.add_argument("--model-sha", default=None, help="use this SHA-256 instead of hashing --model")
    parser.add_argument("--out", default=str(ROOT / ".cache/anime/assets/characters.json"))
    parser.add_argument("--check", default=str(ROOT / ".cache/anime/names/catalog-check.md"))
    parser.add_argument("--offline", action="store_true", help="no network: series names not cached stay empty")
    parser.add_argument("--extra-tags", default=None, help="CSV tag_id,name,category,count of the new characters")
    parser.add_argument("--extra-ips", default=None, help="JSON {tag: [series tags]} for new characters PixAI lacks")
    parser.add_argument("--extra-coverage", default=None, help="JSON like coverage.json, merged over --coverage")
    args = parser.parse_args(argv)
    if (args.extra_ips or args.extra_coverage) and not args.extra_tags:
        sys.exit("error: --extra-ips and --extra-coverage need --extra-tags")

    ch = Chinese(args.opencc)
    rows = read_tags(args.tags)
    ips = read_ips(args.pixai)
    with open(args.coverage, encoding="utf-8") as f:
        coverage = json.load(f)
    for row in rows:
        if row["name"] not in coverage:
            sys.exit(f"error: {row['name']} is not in {args.coverage}")
    first_extra = None
    extra_ips = {}
    if args.extra_tags:
        first_extra = len(rows)
        rows = rows + read_extra_tags(args.extra_tags, rows)
        if args.extra_coverage:
            with open(args.extra_coverage, encoding="utf-8") as f:
                coverage = {**coverage, **json.load(f)}
        if args.extra_ips:
            with open(args.extra_ips, encoding="utf-8") as f:
                extra_ips = json.load(f)
        empty = 0
        for row in rows[first_extra:]:
            if row["name"] not in coverage:
                coverage[row["name"]] = {"danbooru_other_names": [], "wikidata": {"items": []}}
                empty += 1
        if empty:
            print(f"[Names] {empty} new characters have no coverage entry: no Chinese name, no search names")
    # the series of every character (what the overrides file may name): PixAI's, and the extra ones for new rows
    series_known = {s for r in rows for s in ips.get(r["name"]) or extra_ips.get(r["name"], [])}
    # The overrides file corrects the new characters too: a build of WD's characters alone skips those lines
    overrides = read_overrides(args.overrides, {r["name"] for r in rows},
                               series_known | set(SERIES_GROUP_ALIASES.values()), strict=first_extra is not None)
    sha = args.model_sha or file_sha256(args.model)

    wiki = WikidataCache(args.series_cache, offline=args.offline)
    general_words = read_general_words(args.tags, args.pixai) if first_extra is not None else None
    catalog, report = build(rows, ips, coverage, overrides, ch, wiki, sha, first_extra=first_extra, extra_ips=extra_ips,
                            general_words=general_words)

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(catalog, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    write_check(args.check, catalog, report, [int(r.get("count") or 0) for r in rows])

    n = coverage_numbers(catalog)
    print(f"[Names] {n['characters']} characters -> {out} ({out.stat().st_size // 1024} KiB), {wiki.requests} requests")
    print(f"[Names] zh name {n['zh']}, search names {n['names']}, series {n['series']}, zh series {n['zh_series']}")
    print(f"[Names] series {n['series_total']}, with a Chinese name {n['series_with_zh']}")
    if first_extra is not None:
        print(f"[Names] {len(rows) - first_extra} new characters, {len(catalog['everyday'])} one-word English names "
              f"(everyday)")
    if n["series_with_zh"] * 2 < n["series_total"]:
        print("[Names] WARNING: fewer than half of the series have a Chinese name")
    base_rows = rows[:first_extra] if first_extra is not None else rows
    no_pixai = [r["name"] for r in base_rows if not ips.get(r["name"])]
    print(f"[Names] {len(no_pixai)} characters have no series in PixAI; what they got (tag: series):")
    for tag in no_pixai:
        print(f"[Names]   {tag}: {', '.join(report['plans'][tag]['series']) or '-'}")
    without = [c["tag"] for c in catalog["characters"] if not c["series"]]
    shown = ", ".join(without[:MAX_PRINTED])
    print(f"[Names] {len(without)} characters without a series: {shown}" + (" ..." if len(without) > MAX_PRINTED else ""))
    by_source = {}
    for tag, how in report["source"].items():
        by_source[how or "none"] = by_source.get(how or "none", 0) + 1
    print(f"[Names] Chinese names by source: {by_source}")
    print(f"[Names] check file: {args.check}")


if __name__ == "__main__":
    main()
