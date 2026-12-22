# VBLIS: local AI image and video search for Windows

**English** | [简体中文](README.zh-CN.md)

[![Latest release](https://img.shields.io/github/v/release/opoeci6/VBLIS-vlm-based-local-image-search)](https://github.com/opoeci6/VBLIS-vlm-based-local-image-search/releases/latest)
[![License: MIT](https://img.shields.io/github/license/opoeci6/VBLIS-vlm-based-local-image-search)](LICENSE)
![Platform: Windows 10 and 11](https://img.shields.io/badge/platform-Windows%2010%20%7C%2011-blue)

**Find your own photos and videos by describing them.** Type "a cat sleeping on a sofa" or "sunset at the beach", drop in a similar picture, or pick a person, a place or an anime character. VBLIS (VLM-based local image search) runs vision-language models, SigLIP 2 and CLIP, on your own computer. You don't have to tag anything, there is no account to create, and your pictures are never uploaded.

**[Download for Windows](https://github.com/opoeci6/VBLIS-vlm-based-local-image-search/releases/latest)** · [Guide](GUIDE.md) · [Use it from your phone, or on Linux and Docker](SERVER.md)

![Searching a photo library in VBLIS with a sentence](demo-pic-main-ui.png)

> [!WARNING]
> A large portion of the code for this software is AI-generated, guided and supervised by human input, and manually tested.

## Features

**Search**
- **By description:** semantic search for images and videos in plain words, without tags or file names.
- **By picture:** reverse image search in your own library. Drag a picture in, or use **Find similar** on any result.
- **Inside videos:** videos are searched by their frames, and each result shows the moments that match.
- **By person** (optional): give a face a name once, and VBLIS finds that person in your other photos.
- **By anime character** (optional): about 24,500 characters by English or Chinese name, and you can teach it more.
- **By place:** photos and videos with GPS data show their city and country, looked up offline.

**Organize**
- **Filters** for folders, dates, places, orientation, file format, resolution and media type.
- **Duplicate finder** for exact copies and for pictures that look alike.
- **Browse** the whole library by date without typing anything.

**Private and fast**
- **Everything runs on your computer.** VBLIS only reads your pictures and videos; it never changes, moves or uploads them.
- **GPU acceleration** on NVIDIA (CUDA), AMD and Intel (DirectML) graphics. It also runs on the CPU alone.
- **Quick re-sync:** only new and changed files are processed again.

**Beyond one PC**
- **Share on your network:** open your library in a browser on a phone, tablet or another computer, with accounts and permissions.
- **Run it as a server** on Linux, in Docker or on a Mac, or index on the PC and serve a read-only copy from a small machine. See [SERVER.md](SERVER.md).

The interface supports both English and Simplified Chinese.

## Get started

1. **Install:** download `VBLIS-Setup-<version>.exe` from the [latest release](https://github.com/opoeci6/VBLIS-vlm-based-local-image-search/releases/latest) (about 120 MB) and run it. There is also a portable version, `VBLIS-<version>-win.7z`.
2. **Set up the AI engine:** on first start VBLIS recommends the engine that fits your graphics card and downloads it once.
3. **Pick a model:** SigLIP 2 is recommended; the [table below](#models) helps you choose.
4. **Add folders and search.** You can search while VBLIS is still indexing.

> [!NOTE]
> The installer isn't code-signed, so Windows SmartScreen may show "Windows protected your PC". Click **More info**, then **Run anyway**. To check a download, compare the output of `Get-FileHash <file>` in PowerShell with its line in the release's `SHA256SUMS.txt`.

The [guide](GUIDE.md) explains everything else: characters, people, filters, updates, proxies and PCs without internet.

## Requirements

- Windows 10 or 11, 64-bit. The server also runs on 64-bit Linux and on Apple Silicon Macs.
- A graphics card is optional:

| AI engine | For | Download | On disk |
|---|---|---|---|
| PyTorch CUDA (fastest) | NVIDIA GTX 16, RTX 20 or newer, driver 580 or newer | 1.9 GB | 3.4 GB |
| DirectML | AMD, Intel (Iris Xe, Arc) and older NVIDIA cards; Windows 10 version 1903 or newer | 0.15 GB | 0.7 GB |
| PyTorch (CPU only) | any PC; indexing is slower | 0.2 GB | 1.0 GB |

- About 0.5 GB for the app, 0.6 to 4.6 GB for each model, and room for the index and thumbnails.
- **Images:** JPEG, PNG, WebP, BMP, HEIC/HEIF, AVIF. **Videos:** MP4, M4V, MOV, MKV, AVI, WebM.

## Models

| Model | Size | Good for |
|---|---|---|
| `google/siglip2-so400m-patch16-naflex` | 4.3 GB | The best results; recommended with an NVIDIA GPU |
| `google/siglip2-so400m-patch14-384` | 4.3 GB | The same size, with a fixed square input |
| `google/siglip2-base-patch16-naflex` | 1.5 GB | CPU or smaller GPUs |
| `google/siglip2-base-patch16-224` | 1.5 GB | CPU or smaller GPUs, with a fixed square input |
| `openai/clip-vit-base-patch32` | 0.6 GB | The lightest option. Use English for best search results |

The `naflex` models look at each image in its own aspect ratio; the others resize it to a square first. Each model keeps its own index, so after switching to another model, index your folders again for it.

The DirectML engine runs a converted copy of each model (ONNX, about the same size, from [these repositories](https://huggingface.co/opoeci6)), with the same search results. It shares the index with the other engines, so switching engines needs no re-indexing.

## Questions and answers

**Are my photos uploaded anywhere?**
No. Indexing, searching, faces and characters all run on your computer. VBLIS uses the internet only to download its AI engine and models, and to look for updates if you allow it.

**Does it work offline?**
Yes, once the engine and a model are downloaded. For a PC without internet you can bring those files over from another one; see the [guide](GUIDE.md#a-pc-without-internet-or-with-github-blocked).

**Do I need a powerful graphics card?**
No. Any card that supports DirectX 12 helps, and it also works on the CPU. The card matters most while indexing.

**Can I search in Chinese or other languages?**
SigLIP 2 understands many languages. English gives the best results; in Chinese, common words work best.

**Can I use it on my phone?**
Yes. Turn on **Share on my network** and open the address it shows in the phone's browser.

**Does it replace my photo folders or my gallery app?**
No. Your files stay where they are. VBLIS keeps its own index in a separate folder, and you can delete that index at any time.

## Credits

- Search models: [SigLIP 2](https://huggingface.co/collections/google/siglip2) by Google (Apache-2.0) and [CLIP](https://github.com/openai/CLIP) by OpenAI (MIT).
- Place names: [GeoNames](https://www.geonames.org/), licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The Chinese names were converted to Simplified Chinese with OpenCC.
- Anime characters: [WD ViT Tagger v3](https://huggingface.co/SmilingWolf/wd-vit-tagger-v3) by SmilingWolf (Apache-2.0). The names and series come from Danbooru, Wikidata and the tag list of [PixAI Tagger](https://huggingface.co/pixai-labs/pixai-tagger-v0.9) (Apache-2.0). The characters added in v0.10.0 and the estimate of how many people a picture shows were trained by VBLIS on pictures of the [danbooru2026](https://huggingface.co/datasets/nyanko-devs/danbooru2026) dataset (MIT).
- People in photos: [YuNet](https://huggingface.co/opencv/face_detection_yunet) (MIT) finds the faces and [SFace](https://huggingface.co/opencv/face_recognition_sface) (Apache-2.0) compares them, both from OpenCV.
- The photos in the screenshots are public-domain (CC0) pictures from [Wikimedia Commons](https://commons.wikimedia.org/).

VBLIS is released under the [MIT License](LICENSE).
