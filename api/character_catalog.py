"""The catalogue of listed anime characters: names, series and search suggestions.

Loads characters.json (built by tools/anime/build_names.py). Standard library only: it is imported by the app on every
platform, with or without the anime feature turned on.
"""
import json
import re
import unicodedata
from typing import Iterable, Mapping, NamedTuple, Optional

FORMAT = 1
LISTED_ID_PATTERN = re.compile(r"^d:\d{1,9}$")

# What normalize() drops: separators between name parts and the brackets around a series (after NFKC, so full-width
# forms are already ASCII)
_DROPPED = dict.fromkeys(map(ord, " \t\r\n_\u00b7\u30fb\u2027\u2022-()[]"), None)

# Tiers of a match; lower is better
EXACT, PREFIX, CONTAINS = 0, 1, 2

DEFAULT_LIMIT = 8

# Names that are everyday words, normalised. In the search box they stay suggestions, but Enter searches for the word:
# in a library of photos and drawings "mountain" is a landscape far more often than the Arknights character. Only for
# listed characters; names the user chose are always taken at their word. Very short names count too (_is_everyday).
# New characters (trained by VBLIS) bring their own list: the catalogue file's "everyday" key.
_EVERYDAY_WORDS = frozenset("""
    admiral adventurer africanwilddog alpacasuri amber america anchovy angel aqua archer assam assassin atlanta aurora
    bagpipe baltimore basil belfast blade blaze brownbear captain caracal carmine carpaccio cheshire cleveland colorado
    commander crystal cutlass darjeeling darkness dawn dhole diamond doctor dusk emperorpenguin employee enterprise
    eve ezoredfox fairy fennec fern ferry fighter formidable ghost goldensnubnosedmonkey gravel gray green greywolf
    guts honolulu hop hornet humboldtpenguin hunter index iris islandfox jaguar japan japanesecrestedibis javelin
    justice lance leaf link lion littleredridinghood mallow may mercy moose mountain neptune pearl penny pepperoni
    perth pit platelet platinum pod power priest producer ram razor red redpikmin robin roll roma rosehip sage sandcat
    saratoga sensei serval shampoo sheffield shining shiver shoebill siege silence silver silverfox slime
    smallclawedotter soap soldier sorceress specter springfield stark stocking sunny tails texas titan tracer
    trailblazer trainer trunks twilight unicorn valkyrie victor vodka wanderer whitemage whiterabbit wraith zero
    老师 博士 提督 队长 魔王 巨人 幽灵 恶灵 贤者 企业 天使 春风 海风 凉风 春雨 白雪 初雪 深雪 朝云 风云 白露 极光 光辉
    翡翠 琥珀 闪光 铃兰 馒头 飞鸟 砂糖 童谣 无名 无限 叶子 白金 梦幻 水月 罗马 大黄蜂 小红帽 纯洁 恶毒 重炮 耳廓狐 牡丹 小林
""".split())


def normalize(text, t2s: Optional[Mapping[str, str]] = None) -> str:
    """The form names are compared in: NFKC, case folded, traditional characters turned simplified (t2s maps single
    characters), and spaces, underscores, middle dots, hyphens and parentheses removed."""
    text = unicodedata.normalize("NFKC", str(text or "")).casefold().translate(_DROPPED)
    if t2s:
        text = "".join(t2s.get(c, c) for c in text)
    return text


def _is_cjk(text: str) -> bool:
    """True when text holds a Han, kana or Hangul character."""
    for c in text:
        o = ord(c)
        if (0x3040 <= o <= 0x30FF or 0x3400 <= o <= 0x4DBF or 0x4E00 <= o <= 0x9FFF or 0xAC00 <= o <= 0xD7AF
                or 0xF900 <= o <= 0xFAFF or 0x20000 <= o <= 0x2FA1F):
            return True
    return False


def _is_everyday(q: str) -> bool:
    """True when the normalised text is more likely a word to search for than a name (see _EVERYDAY_WORDS): also one
    Han character (雷, 光) and one or two Latin letters (N, Vi)."""
    return len(q) <= (1 if _is_cjk(q) else 2) or q in _EVERYDAY_WORDS


def _tier(keys, q, allow_contains):
    """EXACT, PREFIX or CONTAINS: the best way one of the normalised keys matches q; None when none does."""
    tier = None
    for key in keys:
        if key == q:
            return EXACT
        if key.startswith(q):
            tier = PREFIX
        elif tier is None and allow_contains and q in key:
            tier = CONTAINS
    return tier


class CatalogCharacter(NamedTuple):
    id: str
    tag: str
    en: str
    zh: Optional[str]
    names: tuple
    series: tuple


class Catalog:
    """characters.json in memory. Immutable after load; safe to share between threads."""

    model_sha: str
    characters: Mapping[str, CatalogCharacter]
    series: Mapping[str, dict]
    t2s: Mapping[str, str]

    def __init__(self, model_sha, characters, series, t2s, everyday: Iterable = ()):
        self.model_sha = model_sha
        self.characters = characters
        self.series = series
        self.t2s = t2s
        # The file's own list of everyday names (new characters that are single common words), normalised like the
        # names are, so a traditional or full-width spelling in the file still matches what is typed
        self._everyday = frozenset(k for k in (self.normalize(n) for n in everyday) if k)
        # Prepared once: every searchable form of every character, normalised. A row is (character, its keys, the keys
        # joined (one substring test tells whether the character can match at all), its name to sort by)
        self._rows = [(c, keys, "\n".join(keys), (c.zh or c.en).casefold())
                      for c, keys in ((c, self._keys(c)) for c in characters.values())]

    @classmethod
    def load(cls, path) -> "Catalog":
        """Reads characters.json. Raises ValueError when the file is not a catalogue this code understands."""
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)  # bad JSON and bad UTF-8 are ValueErrors; a missing file is an OSError
        return cls.from_dict(data)

    @classmethod
    def from_dict(cls, data) -> "Catalog":
        if not isinstance(data, dict) or data.get("format") != FORMAT:
            raise ValueError("not a catalogue of format 1")
        sha = data.get("model_sha")
        if not isinstance(sha, str) or not sha:
            raise ValueError("model_sha is missing")
        raw_series = data.get("series")
        raw_characters = data.get("characters")
        raw_t2s = data.get("t2s", {})
        raw_everyday = data.get("everyday", [])
        if not isinstance(raw_series, dict) or not isinstance(raw_characters, list) or not isinstance(raw_t2s, dict):
            raise ValueError("series, characters or t2s have the wrong type")
        if not isinstance(raw_everyday, list) or not all(isinstance(n, str) for n in raw_everyday):
            raise ValueError("everyday must be a list of names")

        series = {}
        for tag, entry in raw_series.items():
            if not isinstance(entry, dict) or not isinstance(entry.get("en"), str):
                raise ValueError(f"bad series {tag!r}")
            zh = entry.get("zh")
            if zh is not None and not isinstance(zh, str):
                raise ValueError(f"bad series {tag!r}")
            series[tag] = {"en": entry["en"], "zh": zh or None}

        t2s = {}
        for key, value in raw_t2s.items():
            if not isinstance(key, str) or not isinstance(value, str) or len(key) != 1 or len(value) != 1:
                raise ValueError("t2s must map single characters to single characters")
            t2s[key] = value

        characters = {}
        for raw in raw_characters:
            if not isinstance(raw, dict):
                raise ValueError("a character is not an object")
            cid, tag, en, zh = raw.get("id"), raw.get("tag"), raw.get("en"), raw.get("zh")
            names, in_series = raw.get("names"), raw.get("series")
            if not isinstance(cid, str) or not LISTED_ID_PATTERN.match(cid):
                raise ValueError(f"bad character id {cid!r}")
            if cid in characters:
                raise ValueError(f"duplicate character id {cid}")
            if not isinstance(tag, str) or not isinstance(en, str) or not en:
                raise ValueError(f"bad character {cid}")
            if zh is not None and (not isinstance(zh, str) or not zh):
                raise ValueError(f"bad character {cid}")
            if (not isinstance(names, list) or not all(isinstance(n, str) for n in names)
                    or not isinstance(in_series, list) or not all(isinstance(s, str) for s in in_series)):
                raise ValueError(f"bad character {cid}")
            for s in in_series:
                if s not in series:
                    raise ValueError(f"character {cid} has an unknown series {s!r}")
            characters[cid] = CatalogCharacter(cid, tag, en, zh, tuple(names), tuple(in_series))
        return cls(sha, characters, series, t2s, raw_everyday)

    def normalize(self, text) -> str:
        return normalize(text, self.t2s)

    def _keys(self, c: CatalogCharacter) -> tuple:
        keys = [self.normalize(c.en), self.normalize(c.tag)]
        if c.zh:
            keys.append(self.normalize(c.zh))
        keys.extend(self.normalize(n) for n in c.names)
        return tuple(dict.fromkeys(k for k in keys if k))

    def _series_list(self, tags) -> list:
        return [{"id": s, "en": self.series[s]["en"], "zh": self.series[s]["zh"]} for s in tags]

    def describe(self, character_id) -> Optional[dict]:
        """{"id", "en", "zh", "series": [{"id", "en", "zh"}]} of a listed character, None when it is not listed."""
        c = self.characters.get(character_id)
        if c is None:
            return None
        return {"id": c.id, "en": c.en, "zh": c.zh, "series": self._series_list(c.series)}

    def suggest(self, query, counts: Mapping[str, int], own: Iterable = (), user_names: Optional[Mapping] = None,
                limit: int = DEFAULT_LIMIT, include_unused: bool = False) -> list:
        """Characters whose name matches what the user typed, best first.

        counts: {character id: number of files}. A character without files is left out unless include_unused.
        own: the user's own characters (objects with id, name and series); user_names: {character id: names the user
        added}. Order: exact match, then prefix, then contains (only for queries of 2 or more characters, or with a
        CJK character in them); within each, more files first, then by name. Each result is
        {"id", "en", "zh", "name", "own", "series", "count", "exact"}: name is an own character's name, else the
        user's first own name for a listed character, else None. An own character has only its name; its series
        is a free text: [{"id": None, "en": text, "zh": None}]. exact: the text is one of its names; without
        include_unused (the search box, where Enter takes an exact name) not for a listed character whose name is
        an everyday word, unless the user gave it that name.
        """
        q = self.normalize(query)
        if not q or limit <= 0:
            return []
        allow_contains = len(q) >= 2 or _is_cjk(q)
        user_names = user_names or {}
        everyday = not include_unused and (_is_everyday(q) or q in self._everyday)
        found = []  # (tier, -count, sort name, id, make): sorted first, only the first `limit` become results

        for c, keys, blob, sort_name in self._rows:
            count = counts.get(c.id) or 0
            if count <= 0 and not include_unused:
                continue
            extra = user_names.get(c.id)
            if extra:
                keys = keys + tuple(k for k in (self.normalize(n) for n in extra) if k)
            elif q not in blob:  # one fast test rules out nearly every character
                continue
            tier = _tier(keys, q, allow_contains)
            if tier is not None:
                found.append((tier, -count, extra[0].casefold() if extra else sort_name, c.id, c, extra))

        for o in own:
            count = counts.get(o.id) or 0
            if count <= 0 and not include_unused:
                continue
            keys = [self.normalize(o.name)]
            keys.extend(self.normalize(n) for n in user_names.get(o.id) or ())
            tier = _tier([k for k in keys if k], q, allow_contains)
            if tier is not None:
                found.append((tier, -count, o.name.casefold(), o.id, o, None))

        found.sort(key=lambda row: row[:4])
        results = []
        for tier, negative_count, _, cid, item, extra in found[:limit]:
            if cid in self.characters:
                exact = tier == EXACT and (not everyday or any(self.normalize(n) == q for n in extra or ()))
                results.append({"id": cid, "en": item.en, "zh": item.zh, "name": extra[0] if extra else None,
                                "own": False, "series": self._series_list(item.series), "count": int(-negative_count),
                                "exact": exact})
            else:
                text = (item.series or "").strip()
                results.append({"id": cid, "en": None, "zh": None, "name": item.name, "own": True,
                                "series": [{"id": None, "en": text, "zh": None}] if text else [],
                                "count": int(-negative_count), "exact": tier == EXACT})
        return results
