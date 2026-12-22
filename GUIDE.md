# VBLIS guide

How to install, set up and use VBLIS on Windows. For browsers on other devices, Linux, Docker and Macs, see [SERVER.md](SERVER.md); for an overview, the [README](README.md).

- [Install](#install)
- [Set up the AI engine](#set-up-the-ai-engine)
- [A PC without internet, or with GitHub blocked](#a-pc-without-internet-or-with-github-blocked)
- [Choose a model](#choose-a-model)
- [Add folders](#add-folders)
- [Search](#search)
- [Filters](#filters)
- [Anime characters](#anime-characters)
- [People in photos](#people-in-photos)
- [GPU and AI engine settings](#gpu-and-ai-engine-settings)
- [Language](#language)
- [Share on your network](#share-on-your-network)
- [Copy the index to another device](#copy-the-index-to-another-device)
- [Updates](#updates)
- [Downloads and proxy](#downloads-and-proxy)
- [Where VBLIS keeps its data](#where-vblis-keeps-its-data)
- [Upgrading from older versions](#upgrading-from-older-versions)

## Install

From the [Releases](https://github.com/opoeci6/VBLIS-vlm-based-local-image-search/releases) page, download one of these:

- **Installer:** `VBLIS-Setup-<version>.exe`. Run it.
- **Portable version:** `VBLIS-<version>-win.7z`. Extract it with [7-Zip](https://www.7-zip.org/) (or the extraction built into Windows 11) and start `VBLIS.exe`. It keeps its data in a `VBLIS-data` folder next to `VBLIS.exe`, so choose a folder you can write to. In a folder where it can't write, such as Program Files, VBLIS asks once and then keeps its data in `%LOCALAPPDATA%\VBLIS-portable`.

> [!NOTE]
> The installer isn't code-signed, so Windows SmartScreen may show "Windows protected your PC". Click **More info**, then **Run anyway**. To check a download, compare the output of `Get-FileHash <file>` in PowerShell with its line in the release's `SHA256SUMS.txt`.

The release's `VBLIS-web-<version>.zip` holds only the web interface, for a [server](SERVER.md) without Node.js.

## Set up the AI engine

On first start, VBLIS shows three engines with the one that fits your PC marked as recommended, and downloads the one you pick (once; updates keep it):

- **PyTorch CUDA**, the fastest: a GeForce GTX 16 or RTX 20-series card or newer, with NVIDIA driver 580 or newer.
- **DirectML**: AMD and Intel (Iris Xe, Arc) graphics, and NVIDIA cards that CUDA can't use (the GTX 10 series and older, or a driver older than 580).
- **PyTorch (CPU only)**: works on any PC; indexing is slower.

You can switch engines later in the settings.

## A PC without internet, or with GitHub blocked

- **GitHub is slow or blocked:** under **Download source** in the setup screen you can enter a mirror address.
- **No internet on that PC:** on another computer, open the release's `runtime-manifest.json` and download the files it lists from the [runtime-packs](https://github.com/opoeci6/VBLIS-vlm-based-local-image-search/releases/tag/runtime-packs) release (**Copy download links** in the setup screen gives the list). Bring them over and choose **Use files I already have**.

Every file is checked against its fingerprint (SHA-256), whatever its source.

## Choose a model

Choose a model and download it. A SigLIP 2 model is highly recommended; the [README](README.md#models) compares them. Models come from Hugging Face; in the settings (**Downloads** → **Download models from**) you can switch to the hf-mirror.com mirror or another address. Every model file is checked against its fingerprint (SHA-256) there too.

You can download, switch and delete models in the settings (**Models and GPU**). Each model keeps its own index.

## Add folders

Click **Add Folder(s)** or drag folders into the app. VBLIS indexes all the subfolders of each folder. **Re-sync** on a folder picks up new, changed and deleted files; unchanged files are skipped, so a folder without changes is checked in a fraction of a second.

You can search while VBLIS is indexing; the results are limited to what has been indexed so far.

VBLIS only reads your pictures and videos. It never changes, moves or deletes them.

## Search

- **With words:** type what the picture shows, such as "a cat sleeping on a sofa". Searching works best in English; in Chinese, use common words.
- **With a picture:** drag an image into the search area, or use **Find similar** on any picture you have open.
- **Browse:** press **Search** with an empty box to see everything you've indexed, sorted by the date taken, newest or oldest first.
- **Videos** are searched by their frames. A video counts as one result and brings its best-matching frames; open it and use **Find more frames** to see all of them.
- **Duplicates:** badges mark exact copies and images that look alike, counted across the whole library.

In the settings (**Search**) you can adjust how many results to show, and two minimums: a **match score** for text searches (with SigLIP models, how sure the model is that a result fits your words) and a **similarity** for image searches (how visually close a result is to the picture). VBLIS remembers them; **Reset to defaults** restores them. The library view always shows everything.

## Filters

The **Filters** button next to the search bar narrows any search, or the library view, to:

- images or videos, chosen folders, or a file format;
- a date range: the date a photo or video was taken, or the file's modified date when it has none;
- a place: a country or region, or a region or city inside it, from the GPS data of the file;
- orientation, or a minimum resolution;
- duplicates: exact copies or images that look alike;
- anime characters and people, when you turned them on.

Changing a filter updates the current results right away. Date, place, orientation and resolution come from media details that VBLIS reads while indexing; for folders indexed with an older version, use **Read details now** in the Filters panel.

Places are looked up offline and matched to the nearest known town or city without boundary data, so a photo taken close to a border or in a suburb can be named after the neighbouring place.

## Anime characters

Turn on **Find pictures by character** in the settings (**Search** → **Anime characters**). VBLIS downloads about 208 MB once and looks through your pictures in the background; new pictures follow by themselves.

- **Find a character:** type a name and pick the suggestion (or press Enter on the full name). Pick a second character to see both together, and add words to rank those pictures ("playing games"). **Choose characters** in the Filters panel shows every character found, with pictures, by series.
- **Correct a picture:** open it full size and use the × next to a name, or **Add character**.
- **Group pictures:** VBLIS may name some of the characters and miss others. **Choose characters** → **May show more characters** lists the named pictures that seem to show more people than they have names, with "Maybe also" suggestions to add in one click, or **No one else** to take a picture off the list. The same suggestions appear in the full-size view, where the × next to one says that character isn't there. **See marked pictures** at the bottom of the page lists what you marked, each with **Undo**.
- **Teach it a character that isn't on the list:** open **Choose characters** → **Unrecognized**. VBLIS has put pictures that look alike into groups; tick the right ones and type a name. Or open any picture → **Add character** → **Create**. After 5 pictures, VBLIS looks for more by itself; removing a wrong one teaches it too.
- **Nicknames and series:** in the same window, open a character's details and choose **Edit**.

## People in photos

Turn it on in the settings (**Search** → **People in photos**). VBLIS downloads two small models (39 MB) once and looks for faces in your photos in the background; new photos follow by themselves. Then choose **Open People**, or **Choose people** in the Filters panel:

- **Who is this?** shows groups of the same face. Take out faces that don't belong, then type a name, or hide strangers.
- **Is this also …?** asks about groups that may be somebody you named already. A **No** counts too: it teaches VBLIS to tell look-alikes such as brothers and sisters apart, so it helps to name them both.
- **People** lists everybody you named. A person's page shows what you confirmed, what VBLIS found by itself and what it isn't sure about; there you can correct faces, rename, merge or delete.
- **Find photos:** choose one person, or several to see them together, and add words to rank those photos ("at the beach"). In the full-size view, **Show faces** draws a frame around each face; click one to name or correct it.
- **What to expect:** VBLIS uses only clear faces that are large enough, so a blurry, very small or turned-away face stays without a name. Identical twins need your help. How well it follows a child growing up over many years has not been measured. Videos are not included.
- **Privacy:** nothing about faces leaves your computer, and exports of the index don't contain them. On a shared server only owners see people, unless an owner allows it for an account. When you remove a folder, the faces found in it go too, except the ones you named or corrected: those are kept for when you add it again. **Delete all face data** removes names, faces and the small face pictures; your photos aren't touched.

## GPU and AI engine settings

In the settings (**Models and GPU**), keep GPU acceleration on for the best speed. The section names the graphics card in use and says why when one can't be used.

**AI engine** in the same place switches between the PyTorch CUDA, DirectML and PyTorch (CPU only) engines, and removes the files of engines you no longer use. The new engine is downloaded first; your index stays, and the model files download again for the new engine. With DirectML, keep the batch size at 8 or **Auto** on integrated graphics.

## Language

Choose English or Simplified Chinese in the settings, or let VBLIS follow Windows.

## Share on your network

Turn on **Share on my network** in the settings, add an account for each person with **Manage accounts**, and open one of the addresses it shows in a browser on a phone or another computer. Sharing uses HTTPS with a certificate the app makes itself, so each browser shows a warning on the first visit; the app explains how to continue. Sharing lasts while the app is open. See [SERVER.md](SERVER.md) for HTTPS, permissions and running VBLIS as a server.

## Copy the index to another device

In the settings, **Library** → **Export for another device** writes the index into one file. Import it on the other machine (an Orange Pi, a NAS, a server) with `import-index`, which maps your PC's folders to where the pictures are there. That machine then serves the library read-only, without indexing anything itself. See [SERVER.md](SERVER.md).

## Updates

**Settings** → **About and updates** shows your version, **Check now** and how often VBLIS checks (never, at every start, daily or weekly). A check asks GitHub for the list of VBLIS releases; nothing about your pictures or folders is sent.

**What's new** shows the release notes of a new version. In the installed version, **Update** downloads it (you can cancel, and continue later); then choose **Restart to update**, or it installs when you close VBLIS. Nothing downloads until you choose to, and VBLIS installs only files that match the release's signed list of fingerprints. The portable version and servers only tell you about a new version.

## Downloads and proxy

VBLIS uses the proxy set in Windows for everything it downloads: updates, the AI engine and models. **Settings** → **Downloads** → **Proxy** changes that to no proxy or to your own HTTP proxy, for example `127.0.0.1:7890`; the next download uses it, without a restart. The same setting is on the first-start setup screen. Your PC itself and your home network never go through the proxy. SOCKS proxies and proxies that ask for a password are not supported.

The same page has the download sources for models and for the AI engine.

## Where VBLIS keeps its data

- **Installed version:** `%LOCALAPPDATA%\VBLIS`.
- **Portable version:** the `VBLIS-data` folder next to `VBLIS.exe`, or `%LOCALAPPDATA%\VBLIS-portable` when VBLIS can't write there (see [Install](#install)). To bring that data back next to a copy you moved: close VBLIS, move the `VBLIS-portable` folder next to `VBLIS.exe` and rename it to `VBLIS-data`.

You can clear the index and the thumbnail cache in the settings (**Library**).

**Uninstalling** removes the downloaded AI engine (`%LOCALAPPDATA%\VBLIS\runtime`) and keeps your index, models and settings. An installation for all users leaves the AI engine in place and says where it is.

## Upgrading from older versions

Your index, downloaded models and settings are kept. When you install over an older version, its data is moved to the current place automatically.

- **To v0.11.1:** nothing needs re-indexing. VBLIS reads the details of your videos once more in the background, to find mirrored ones; only those are indexed again, at a later re-sync.
- **To v0.11.0:** nothing needs re-indexing. **People in photos** is off until you turn it on.
- **From v0.10.1:** VBLIS downloads the next version by itself when it finds it. From v0.10.2 on, it asks first.
- **From v0.10.0 or older:** install the newest version by hand once (these versions can't update themselves). From then on VBLIS can download and install new versions for you.
- **From v0.7.x or older:** the download is small now. The first start downloads the AI engine once (see [Set up the AI engine](#set-up-the-ai-engine)); updates after that keep it. If you choose the DirectML engine, it downloads its own copy of the model you use (the ONNX version) the first time; the index stays. When you turn on **Share on my network**, Windows asks again whether to let VBLIS through the firewall, because the search engine now runs as `python.exe` from the app's folder: allow it on private networks.
- **From v0.7.0 or older, with sharing:** reload VBLIS in any browser that had it open: signing in works differently (the password no longer leaves the browser). Sharing set up with plain HTTP stays on HTTP, and the app offers to switch to HTTPS.
- **Since v0.7.0** the PyTorch CUDA engine needs NVIDIA driver 580 or newer. With an older driver, update it or use the DirectML engine.
- **From v0.4.0 or older:** if some HEIC photos showed up turned, re-sync their folder once and use **Clear Image Cache** in the settings. Only those photos are embedded again.
- **From v0.2.0 or older:** re-sync your folders once (the **Re-sync** button of each folder in the Indexed Folders panel). That picks up AVIF files, and turns portrait videos and photos that older versions indexed sideways upright. Only those files are embedded again.
- The date, place, orientation and resolution filters need media details that versions before v0.3.0 didn't read. VBLIS reads them in the background the first time you open the Filters panel; no re-indexing is needed.
