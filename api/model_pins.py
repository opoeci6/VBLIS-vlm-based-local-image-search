"""Pinned downloads: the exact revision and the SHA-256 of every file VBLIS downloads for a model.
Any download source (Hugging Face or a mirror) is checked against these, so a mirror can only serve the
same bytes. Standard library only (the DirectML variant has no torch).

TORCH_MODEL_PINS are the original models for the PyTorch engine (cuda and cpu variants): the revision
and the files model_downloader selects there, hashed from a verified local copy and checked against the
Hugging Face API (lfs.sha256, git blob ids). The ONNX exports for the DirectML engine are in
onnx_model_list.py. Generated once; to change a pin, regenerate and review the diff.
"""
from dataclasses import dataclass


@dataclass(frozen=True)
class PinnedFile:
    path: str      # path inside the repository, "/"-separated
    size: int      # bytes
    sha256: str    # lowercase hex


@dataclass(frozen=True)
class ModelPin:
    repo: str      # the repository the files come from
    revision: str  # the full commit hash
    files: tuple   # PinnedFile, sorted by path

    @property
    def total_bytes(self):
        return sum(f.size for f in self.files)


TORCH_MODEL_PINS = {
    "google/siglip2-base-patch16-224": ModelPin(
        repo="google/siglip2-base-patch16-224",
        revision="75de2d55ec2d0b4efc50b3e9ad70dba96a7b2fa2",
        files=(
            PinnedFile("config.json", 253, "fe8b5fe6d5734360678fd71c11c21e1ea3364bd8598d34295d9206335973ffd7"),
            PinnedFile("model.safetensors", 1500800904, "612923381c76ec5a9bed335d1c48827e3f2e506ac31b044b63b2031fadee6a0b"),
            PinnedFile("preprocessor_config.json", 394, "9b36b57ebaf20f09bf4c22100ccc21877ea6bfe5aead0c00c59f8af8ccefacfc"),
            PinnedFile("special_tokens_map.json", 636, "baec30ea10906f16adb8c18af7a34023002c1746542612b8b41c9f09e1351351"),
            PinnedFile("tokenizer.json", 34363039, "cb9140fae3ac5122c972d37adf83e1248471a38147ad76f8215c8872c6fd8322"),
            PinnedFile("tokenizer.model", 4241003, "61a7b147390c64585d6c3543dd6fc636906c9af3865a5548f27f31aee1d4c8e2"),
            PinnedFile("tokenizer_config.json", 47164, "14afe629fe4959b9e0d51e1852b8d9f7ad074f90a1a7125a4fcdd17f06e78fc8"),
        ),
    ),
    "google/siglip2-base-patch16-naflex": ModelPin(
        repo="google/siglip2-base-patch16-naflex",
        revision="b53b807d3a2d5e2b3911292f2d69e5341cdc064c",
        files=(
            PinnedFile("config.json", 329, "c0b8c2e7f0527b0bea1b1d9abe0381c0f294352df92439c54590b8420e539118"),
            PinnedFile("model.safetensors", 1500985224, "ac5f28bbdf92c0c1696ccbd3ce716426049cd67ad8045b66d0d938b0f9c8bbec"),
            PinnedFile("preprocessor_config.json", 393, "1125703e5446d5b6ff4d5893a33bac128cdd21dc12e3dad2469a648fb0ae3bf7"),
            PinnedFile("special_tokens_map.json", 636, "baec30ea10906f16adb8c18af7a34023002c1746542612b8b41c9f09e1351351"),
            PinnedFile("tokenizer.json", 34356304, "58a1696e79c9d97937389ed116f552a15c84811d7b8023918b86f4bc5775b1b0"),
            PinnedFile("tokenizer.model", 4241003, "61a7b147390c64585d6c3543dd6fc636906c9af3865a5548f27f31aee1d4c8e2"),
            PinnedFile("tokenizer_config.json", 40160, "d2343400f0f86133053325951b696df8fd0f53a007cf6a546e6c2b4361344f47"),
        ),
    ),
    "google/siglip2-so400m-patch14-384": ModelPin(
        repo="google/siglip2-so400m-patch14-384",
        revision="e8e487298228002f3d8a82e0cd5c8ea9c567f57f",
        files=(
            PinnedFile("config.json", 559, "73477b47ae9a395f008f993ebd8fb5c16ce0b5e8419ffdf2f5b2183b260f9cff"),
            PinnedFile("model.safetensors", 4544143072, "9f4f4a49f908ef0c979bce8ff5a5c0e88882dc6c5dc4304387cbbd152558e2c2"),
            PinnedFile("preprocessor_config.json", 394, "fb2817d3523ca3b666c859f15320c7138416bc38ffc515e2963f78c868c51c90"),
            PinnedFile("special_tokens_map.json", 636, "baec30ea10906f16adb8c18af7a34023002c1746542612b8b41c9f09e1351351"),
            PinnedFile("tokenizer.json", 34363039, "cb9140fae3ac5122c972d37adf83e1248471a38147ad76f8215c8872c6fd8322"),
            PinnedFile("tokenizer.model", 4241003, "61a7b147390c64585d6c3543dd6fc636906c9af3865a5548f27f31aee1d4c8e2"),
            PinnedFile("tokenizer_config.json", 47164, "14afe629fe4959b9e0d51e1852b8d9f7ad074f90a1a7125a4fcdd17f06e78fc8"),
        ),
    ),
    "google/siglip2-so400m-patch16-naflex": ModelPin(
        repo="google/siglip2-so400m-patch16-naflex",
        revision="cc24074f717b612951c2dead130904ab9b65a81e",
        files=(
            PinnedFile("config.json", 590, "c633ddede50ec15d5818e04325bc4a5ac47c2762194a02486baee7d2a3a3dbc5"),
            PinnedFile("model.safetensors", 4542792928, "11a61a2068800d5f4f35cb041c1fea25de86ce87725e4c97a9ed046d0b22c076"),
            PinnedFile("preprocessor_config.json", 393, "1125703e5446d5b6ff4d5893a33bac128cdd21dc12e3dad2469a648fb0ae3bf7"),
            PinnedFile("special_tokens_map.json", 636, "baec30ea10906f16adb8c18af7a34023002c1746542612b8b41c9f09e1351351"),
            PinnedFile("tokenizer.json", 34356304, "58a1696e79c9d97937389ed116f552a15c84811d7b8023918b86f4bc5775b1b0"),
            PinnedFile("tokenizer.model", 4241003, "61a7b147390c64585d6c3543dd6fc636906c9af3865a5548f27f31aee1d4c8e2"),
            PinnedFile("tokenizer_config.json", 40160, "d2343400f0f86133053325951b696df8fd0f53a007cf6a546e6c2b4361344f47"),
        ),
    ),
    "openai/clip-vit-base-patch32": ModelPin(
        repo="openai/clip-vit-base-patch32",
        revision="3d74acf9a28c67741b2f4f2ea7635f0aaf6f0268",
        files=(
            PinnedFile("config.json", 4186, "b575ef3c36f2a057fa19e221650105052d61cc9c1a972ec15019c6261ec98770"),
            PinnedFile("merges.txt", 524657, "f526393189112391ce6f9795d4695f704121ce452c3aad1f5335cc41337eba85"),
            PinnedFile("preprocessor_config.json", 316, "910e70b3956ac9879ebc90b22fb3bc8a75b6a0677814500101a4c072bd7857bd"),
            PinnedFile("pytorch_model.bin", 605247071, "a63082132ba4f97a80bea76823f544493bffa8082296d62d71581a4feff1576f"),
            PinnedFile("special_tokens_map.json", 389, "f8c0d6c39aee3f8431078ef6646567b0aba7f2246e9c54b8b99d55c22b707cbf"),
            PinnedFile("tokenizer.json", 2224041, "b556ac8c99757ffb677208af34bc8c6721572114111a6e0aaf5fa69ff0b8d842"),
            PinnedFile("tokenizer_config.json", 592, "34b7336e4bee12e0a9730eaf5189f582ef3c3eea5027f65730e5717256755aad"),
            PinnedFile("vocab.json", 862328, "5047b556ce86ccaf6aa22b3ffccfc52d391ea4accdab9c2f2407da5b742d4363"),
        ),
    ),
}
