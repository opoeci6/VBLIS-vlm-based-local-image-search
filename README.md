# VBLIS-vlm-based-local-image-search

> [!WARNING]
> A large portion of the code for this software is AI-generated, guided and supervised by human input, and manually tested.

VBLIS is a powerful, privacy-focused local image search application that uses advanced Vision-Language Models (VLMs) like SigLIP-2 and CLIP to index and search your local image and video library semantically.

![VBLIS main UI screenshot](demo-pic-main-ui.png)

## Features

- **Semantic Search**: Search your images and videos using natural language (e.g., "sunset at the beach" or "a cat sitting on a laptop").
- **Image-to-Image Search**: Find similar images by dragging an image into the window, or with **Find similar** on any picture you have open.
- **Video Search**: Videos are searched by their frames. Each video counts as one result and brings its best-matching frames; **Find more frames** shows the rest. Videos recorded in portrait on a phone are shown and searched upright.
- **Browse the Library**: Press Search with an empty box to see everything you've indexed, sorted by the date taken, newest or oldest first.
- **Search Filters**: Narrow any search, or the library view, to images or videos, chosen folders, a date range, a place, orientation, file format, a minimum resolution, or duplicates.
- **Place Names**: Photos and videos with GPS data show where they were taken (the city, its region, and the country or region), and the Place filter finds them by that. The lookup is built in and works offline.
- **Anime Characters by Name** (optional): VBLIS recognizes about 24,500 anime characters, so typing a name (English or Chinese) finds their pictures. Show it a few pictures of any other character and it finds more of them. Everything runs on your computer.
- **People in Photos** (optional, off by default): Give a face a name once, and VBLIS finds that person in your other photos. Search for one person or several together, and see who is who in the full-size view. Faces and names stay on your computer, and one button deletes them all.
- **Duplicate Detection**: Results show badges for exact copies and for images that look alike, counted across the whole library. The Duplicates filter lists only those.
- **Meaningful Scores**: With SigLIP models, a text search shows how sure the model is that a result fits your words; an image search shows how visually close each result is.
- **Local Indexing**: Rapidly index large folders of images and videos locally. All data stays on your machine.
- **Fast Re-sync**: Re-syncing a folder only processes new or changed files, so an unchanged folder is checked in a fraction of a second.
- **Index Caching**: The index is cached on disk and can be refreshed or removed in the settings. Thumbnails are also cached for faster loading.
- **Multiple Model Support**: Choose between SigLIP 2 and CLIP models (see [Models](#models)).
- **GPU Acceleration**: NVIDIA graphics cards through CUDA, and AMD, Intel and older NVIDIA cards through DirectML. Without a usable graphics card, VBLIS runs on the CPU. A server on an Apple Silicon Mac uses the Mac's GPU.
- **Small Download**: The app itself is about 120 MB. On first start it downloads its AI engine once, the one that fits your PC: about 1.9 GB for NVIDIA cards, 0.15 GB for DirectML, 0.2 GB for the CPU only. You can switch engines later in the settings.
- **HEIC/HEIF and AVIF Support**: Full support for modern image formats commonly used on high-end cameras, iPhones and the web.
- **Two Interface Styles**: A modern style and a terminal style, each in dark and light mode.
- **English and Simplified Chinese**: The interface follows the Windows language, or the language you choose in the settings.
- **Server Mode**: Use your library from browsers on other devices, phones included, with an account for each person and per-account permissions. Turn on **Share on my network** in the Windows app's Settings, or run VBLIS as a server on Linux (also in Docker) or Windows. See [SERVER.md](SERVER.md).
- **Replica Mode**: Index on your PC, export the index into one file, and import it on a small machine (an Orange Pi, a NAS, a server) that then serves the library read-only without indexing anything itself. See [SERVER.md](SERVER.md).
- **Updates**: VBLIS can check GitHub for a new version (never, at every start, daily or weekly; it asks you once) and shows its release notes. In the installed version, **Update** downloads it and it installs when you restart; nothing downloads until you choose to, and VBLIS installs only files that match the release's signed list of fingerprints. The portable version and servers tell you about it.

## System Requirements

- Windows 10 or 11, 64-bit. The DirectML engine needs Windows 10 version 1903 or newer.
- Server mode also runs on a 64-bit Linux (x86-64 or ARM64) with Python 3.11 to 3.13, in Docker, or on an Apple Silicon Mac. See [SERVER.md](SERVER.md).
- A graphics card is optional. On first start VBLIS recommends one of three AI engines; you can always pick another:
  - **PyTorch CUDA**, the fastest: a GeForce GTX 16 or RTX 20-series card or newer, with NVIDIA driver 580 or newer.
  - **DirectML**: AMD and Intel (Iris Xe, Arc) graphics, and NVIDIA cards that CUDA can't use (the GTX 10 series and older, or a driver older than 580).
  - **PyTorch (CPU only)**: works on any PC; indexing is slower.
- Disk space: about 0.5 GB for the app, plus the AI engine (3.4 GB for NVIDIA, 0.7 GB for DirectML, 1.0 GB for the CPU only), plus 0.6–4.6 GB for each downloaded model, plus the index and the thumbnail cache.
- An internet connection on first start, to download the AI engine (or the files copied from another PC; see [How to Use](#how-to-use)).

## Supported Formats

- **Images:** JPEG, PNG, WebP, BMP, HEIC/HEIF, AVIF
- **Videos:** MP4, M4V, MOV, MKV, AVI, WebM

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

## How to Use

1. **Download & Install**: From the [Releases](https://github.com/opoeci6/VBLIS-vlm-based-local-image-search/releases) page, download the latest `VBLIS-Setup-<version>.exe` and run it.
Or use the portable version `VBLIS-<version>-win.7z`: extract it with [7-Zip](https://www.7-zip.org/) (or the extraction built into Windows 11) into a folder you can write to, not Program Files, and launch `VBLIS.exe`.
For a server on Linux or in Docker, follow [SERVER.md](SERVER.md) instead. The release's `VBLIS-web-<version>.zip` holds the web interface, so the server needs no Node.js.
> [!NOTE]
> The installer isn't code-signed, so Windows SmartScreen may show "Windows protected your PC". Click **More info**, then **Run anyway**. To check a download, compare the output of `Get-FileHash <file>` in PowerShell with its line in the release's `SHA256SUMS.txt`.
2. **Set Up the AI Engine**: On first start, VBLIS shows the three engines with the one that fits your PC marked as recommended, and downloads the one you pick (once; updates keep it).
> [!TIP]
> **No internet on that PC, or GitHub is slow or blocked?** Under **Download source** you can enter a mirror address. Or, on another computer, open the release's `runtime-manifest.json`, download the files it lists from the [runtime-packs](https://github.com/opoeci6/VBLIS-vlm-based-local-image-search/releases/tag/runtime-packs) release (**Copy download links** in the setup screen gives the list), bring them over and choose **Use files I already have**. Every file is checked against its fingerprint (SHA-256), whatever its source.
3. **Select a Model**: Choose a model and download it (a SigLIP 2 model is highly recommended; see [Models](#models)). Models come from Hugging Face; in the settings (**Downloads** → **Download models from**) you can switch to the hf-mirror.com mirror or another address. Every model file is checked against its fingerprint (SHA-256) there too.
4. **Add Folders**: Click **Add Folder(s)** or drag and drop folders into the app to start indexing your library. VBLIS indexes all the subfolders of each folder.
5. **Search**: Once indexing is complete, type a query in the search bar or drag an image into the search area to find what you're looking for.
> [!TIP]
> VBLIS partially supports search while indexing. You can search while the app is indexing your folders, but the results will be limited to the images that have been indexed so far.
6. **GPU and AI Engine**: In the settings (**Models and GPU**), keep GPU acceleration on for the best speed; the section names the graphics card in use and says why when one can't be used. **AI engine** in the same place switches between the PyTorch CUDA, DirectML and PyTorch (CPU only) engines (the new one is downloaded first; your index stays, the model files download again for the new engine) and removes the files of engines you no longer use. With DirectML, keep the batch size at 8 or **Auto** on integrated graphics.
7. **Result Filtering**: In the settings you can adjust how many results to display (a video counts as one result and brings its best frames; open it and use **Find more frames** to see all of its matching frames) and two minimums: a **match score** for text searches (with SigLIP models, how sure the model is that a result fits your words) and a **similarity** for image searches (how visually close a result is to the dropped image). VBLIS remembers these three settings; **Reset to defaults** restores them. The library view always shows everything.
8. **Search Filters**: The **Filters** button next to the search bar narrows any search to images or videos, chosen folders, a date range (the date a photo or video was taken, or the file's modified date when it has none), a place (a country or region, or a region or city inside it, from the GPS data of the file), orientation, file format, a minimum resolution, and duplicates (exact copies or images that look alike). Changing a filter updates the current results right away. Date, place, orientation and resolution come from media details that VBLIS reads while indexing; for folders indexed with an older version, use **Read details now** in the Filters panel. Places are matched to the nearest known town or city without boundary data, so a photo taken close to a border or in a suburb can be named after the neighbouring place.
9. **Anime Characters**: Turn on **Find pictures by character** in the settings (**Search** → **Anime characters**). VBLIS downloads about 208 MB once and looks through your pictures in the background; new pictures follow by themselves.
   - **Find a character:** type a name and pick the suggestion (or press Enter on the full name). Pick a second character to see both together, and add words to rank those pictures ("playing games"). **Choose characters** in the Filters panel shows every character found, with pictures, by series.
   - **Correct a picture:** open it full size and use the × next to a name, or **Add character**.
   - **Group pictures:** VBLIS may name some of the characters and miss others. **Choose characters** → **May show more characters** lists the named pictures that seem to show more people than they have names, with "Maybe also" suggestions to add in one click, or **No one else** to take a picture off the list. The same suggestions appear in the full-size view, where the × next to one says that character isn't there. **See marked pictures** at the bottom of the page lists what you marked, each with **Undo**.
   - **Teach it a character that isn't on the list:** open **Choose characters** → **Unrecognized**. VBLIS has put pictures that look alike into groups; tick the right ones and type a name. Or open any picture → **Add character** → **Create**. After 5 pictures, VBLIS looks for more by itself; removing a wrong one teaches it too.
   - **Nicknames and series:** in the same window, open a character's details and choose **Edit**.
10. **People in Photos**: Turn it on in the settings (**Search** → **People in photos**). VBLIS downloads two small models (39 MB) once and looks for faces in your photos in the background; new photos follow by themselves. Then choose **Open People**, or **Choose people** in the Filters panel:
    - **Who is this?** shows groups of the same face. Take out faces that don't belong, then type a name, or hide strangers.
    - **Is this also …?** asks about groups that may be somebody you named already. A **No** counts too: it teaches VBLIS to tell look-alikes such as brothers and sisters apart, so it helps to name them both.
    - **People** lists everybody you named. A person's page shows what you confirmed, what VBLIS found by itself and what it isn't sure about; there you can correct faces, rename, merge or delete.
    - **Find photos:** choose one person, or several to see them together, and add words to rank those photos ("at the beach"). In the full-size view, **Show faces** draws a frame around each face; click one to name or correct it.
    - **What to expect:** VBLIS uses only clear faces that are large enough, so a blurry, very small or turned-away face stays without a name. Identical twins need your help. How well it follows a child growing up over many years has not been measured. Videos are not included.
    - **Privacy:** nothing about faces leaves your computer, and exports of the index don't contain them. On a shared server only owners see people, unless an owner allows it for an account. When you remove a folder, the faces found in it go too, except the ones you named or corrected: those are kept for when you add it again. **Delete all face data** removes names, faces and the small face pictures; your photos aren't touched.
11. **Model Management**: You can download, switch, and delete models in the settings.
12. **Index and Cache Management**: You can clear the index and cache in the settings (**Library**).
13. **Language**: Choose English or Simplified Chinese in the settings, or let VBLIS follow Windows. Searching works best with English queries; in Chinese, use common words.
14. **Share on Your Network**: Turn on **Share on my network** in the settings, add an account for each person with **Manage accounts**, and open one of the addresses it shows in a browser on a phone or another computer. Sharing uses HTTPS with a certificate the app makes itself, so each browser shows a warning on the first visit; the app explains how to continue. Sharing lasts while the app is open. See [SERVER.md](SERVER.md) for HTTPS, permissions and running VBLIS as a server.
15. **Copy the Index to Another Device**: In the settings, **Library** → **Export for another device** writes the index into one file. Import it on the other machine with `import-index`, which maps your PC's folders to where the pictures are there; see [SERVER.md](SERVER.md).
16. **Updates**: **Settings** → **About and updates** shows your version, **Check now** and how often VBLIS checks (never, at every start, daily or weekly). A check asks GitHub for the list of VBLIS releases; nothing about your pictures or folders is sent. **What's new** shows the release notes of a new version. In the installed version, **Update** downloads it (you can cancel, and continue later); then choose **Restart to update**, or it installs when you close VBLIS.
17. **Proxy** (Windows app): VBLIS uses the proxy set in Windows for everything it downloads: updates, the AI engine and models. **Settings** → **Downloads** → **Proxy** changes that to no proxy or to your own HTTP proxy, for example `127.0.0.1:7890`; the next download uses it, without a restart. The same setting is on the first-start setup screen. Your PC itself and your home network never go through the proxy. SOCKS proxies and proxies that ask for a password are not supported.

## Upgrading

- **From v0.10.0 or older:** install the newest version by hand once (these versions can't update themselves). From then on VBLIS can download and install new versions for you.
- **From v0.10.1:** VBLIS downloads v0.10.2 by itself when it finds it. From v0.10.2 on, it asks first.
- **To v0.11.0:** nothing needs re-indexing. **People in photos** is off until you turn it on.
- **From v0.7.x to v0.8.0:** the download is small now. The first start downloads the AI engine once (see [How to Use](#how-to-use)); updates after that keep it. Your index, models, settings and accounts are kept and nothing needs re-indexing. If you choose the DirectML engine, it downloads its own copy of the model you use (the ONNX version) the first time; the index stays. When you turn on **Share on my network**, Windows asks again whether to let VBLIS through the firewall, because the search engine now runs as `python.exe` from the app's folder: allow it on private networks.
- **Uninstalling** removes the downloaded AI engine (`%LOCALAPPDATA%\VBLIS\runtime`) and keeps your index, models and settings. An installation for all users leaves the AI engine in place and says where it is.
- Your index, downloaded models and settings are kept. The installer keeps them in `%LOCALAPPDATA%\VBLIS`, and the portable version in the `VBLIS-data` folder next to `VBLIS.exe`. When you install over an older version, its data is moved there automatically.
- After upgrading from v0.2.0 or older, re-sync your folders once (the **Re-sync** button of each folder in the Indexed Folders panel). That picks up AVIF files, and turns portrait videos and photos that older versions indexed sideways upright. Only those files are embedded again.
- If some HEIC photos showed up turned in v0.4.0 or older, re-sync their folder once and use **Clear Image Cache** in the settings. Only those photos are embedded again.
- Upgrading from v0.5.0 or newer needs no re-indexing: the new PyTorch in v0.7.0 gives the same search results. Sharing stays off until you turn on **Share on my network**.
- After updating to v0.7.1 or newer, reload VBLIS in any browser that had it open: signing in works differently (the password no longer leaves the browser). Sharing set up with plain HTTP stays on HTTP, and the app offers to switch to HTTPS.
- Since v0.7.0 the GPU needs NVIDIA driver 580 or newer. With an older driver VBLIS uses the CPU, and the settings (**Models and GPU**) say so; update the driver to use the GPU again.
- The date, place, orientation and resolution filters need media details that older versions didn't read. VBLIS reads them in the background the first time you open the Filters panel; no re-indexing is needed.

## TODO / Roadmap

- [x] Support for more Vision-Language Models.
- [x] Enhanced GPU acceleration settings (quantization, memory management).
- [x] Support for non-NVIDIA GPUs (DirectML for AMD and Intel on Windows, the Apple GPU for a server on a Mac).
- [x] A small download: the AI engine is downloaded on first start.
- [x] Interface translations (i18n): English and Simplified Chinese.
- [x] Browse the library without a search query.
- [x] Place names and a location filter, from the GPS data in photos and videos.
- [x] Advanced filtering (by date, folder, or image properties).
- [x] Image-to-Video searching.
- [x] Server mode: use the library from a browser on other devices, phones included, and run it on Linux or in Docker.
- [x] Replica mode: index on a PC and search a copy of the index on a small machine.
- [x] NVIDIA RTX 50-series GPUs.
- [x] Anime characters by name.
- [x] People in photos, by face.
- [x] Update notifications with release notes, and download and install for the installed version.
- [x] Proxy settings for downloads.

## Credits

- Place names: [GeoNames](https://www.geonames.org/), licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The Chinese names were converted to Simplified Chinese with OpenCC.
- Anime characters: [WD ViT Tagger v3](https://huggingface.co/SmilingWolf/wd-vit-tagger-v3) by SmilingWolf (Apache-2.0). The names and series come from Danbooru, Wikidata and the tag list of [PixAI Tagger](https://huggingface.co/pixai-labs/pixai-tagger-v0.9) (Apache-2.0). The characters added in v0.10.0 and the estimate of how many people a picture shows were trained by VBLIS on pictures of the [danbooru2026](https://huggingface.co/datasets/nyanko-devs/danbooru2026) dataset (MIT).
- People in photos: [YuNet](https://huggingface.co/opencv/face_detection_yunet) (MIT) finds the faces and [SFace](https://huggingface.co/opencv/face_recognition_sface) (Apache-2.0) compares them, both from OpenCV.
