# VBLIS：Windows 本地 AI 图片和视频搜索

[English](README.md) | **简体中文**

[![最新版本](https://img.shields.io/github/v/release/opoeci6/VBLIS-vlm-based-local-image-search?label=%E6%9C%80%E6%96%B0%E7%89%88%E6%9C%AC)](https://github.com/opoeci6/VBLIS-vlm-based-local-image-search/releases/latest)
[![许可证：MIT](https://img.shields.io/github/license/opoeci6/VBLIS-vlm-based-local-image-search?label=%E8%AE%B8%E5%8F%AF%E8%AF%81)](LICENSE)
![平台：Windows 10 和 11](https://img.shields.io/badge/%E5%B9%B3%E5%8F%B0-Windows%2010%20%7C%2011-blue)

**用一句话找到自己电脑里的照片和视频。** 输入“沙发上睡觉的猫”或“海边日落”，拖进一张相似的图片以图搜图，或者直接选人物、地点、动漫角色。VBLIS 在你自己的电脑上运行视觉语言模型（SigLIP 2 和 CLIP）：不用打标签，不用注册账号，图片不会上传到任何地方。

**[下载 Windows 版](https://github.com/opoeci6/VBLIS-vlm-based-local-image-search/releases/latest)** · [使用指南（英文）](GUIDE.md) · [在手机、Linux 或 Docker 上使用（英文）](SERVER.md)

![在 VBLIS 里用一句话搜索照片](demo-pic-main-ui-zh.png)

> [!WARNING]
> 本软件的大部分代码由 AI 生成，由人指导、监督，并经过人工测试。

## 功能

**搜索**
- **文字搜图：** 用日常语言对图片和视频做语义搜索，不依赖标签和文件名。
- **以图搜图：** 在自己的图库里找相似图片。把图片拖进窗口，或在任意结果上点**查找相似图片**。
- **搜索视频内容：** 视频按画面搜索，每个结果都会列出匹配的时刻。
- **按人物搜索**（可选）：给一张人脸起一次名字，VBLIS 就会在其他照片里找到这个人。
- **按动漫角色搜索**（可选）：约 24,500 个角色，中文名和英文名都可以，也可以教它认识新角色。
- **按地点搜索：** 带 GPS 信息的照片和视频会显示拍摄的城市和国家，地名在本机离线查询。

**整理**
- **筛选：** 按文件夹、日期、地点、方向、文件格式、分辨率、图片或视频筛选。
- **查找重复图片：** 找出完全相同的副本和看起来相似的图片。
- **浏览：** 不输入任何文字，按日期浏览整个图库。

**私密、快速**
- **全部在本机运行。** VBLIS 只读取你的图片和视频，不会修改、移动或上传它们。
- **GPU 加速：** 支持 NVIDIA（CUDA）、AMD 和 Intel（DirectML）显卡，没有独立显卡也能用 CPU 运行。
- **快速重新同步：** 只处理新增和改动过的文件。

**不止一台电脑**
- **在局域网里共享：** 在手机、平板或其他电脑的浏览器里打开你的图库，支持多个账户和权限。
- **作为服务器运行：** 可以运行在 Linux、Docker 或 Mac 上，也可以在电脑上建立索引，再由小型设备提供只读访问。详见 [SERVER.md](SERVER.md)（英文）。

界面支持简体中文和英文。

## 快速开始

1. **安装：** 从[最新版本](https://github.com/opoeci6/VBLIS-vlm-based-local-image-search/releases/latest)下载 `VBLIS-Setup-<版本号>.exe`（约 120 MB）并运行。也有便携版 `VBLIS-<版本号>-win.7z`，解压后运行 `VBLIS.exe`。
2. **设置 AI 引擎：** 首次启动时，VBLIS 会推荐适合你显卡的引擎，只需下载一次。
3. **选择模型：** 推荐 SigLIP 2，可以参考[下面的表格](#模型)。
4. **添加文件夹，开始搜索。** 索引未完成时也可以搜索。

> [!NOTE]
> 安装程序没有代码签名，Windows SmartScreen 可能会提示“Windows 已保护你的电脑”。点**更多信息**，再点**仍要运行**。想核对下载的文件，可以在 PowerShell 里运行 `Get-FileHash <文件>`，与该版本 `SHA256SUMS.txt` 中对应的一行比较。

> [!TIP]
> **GitHub 或 Hugging Face 访问速度慢？** 首次启动的设置界面和**设置 → 下载**里都可以填写镜像地址或 HTTP 代理，模型可以改从 hf-mirror.com 下载。

## 系统要求

- 64 位 Windows 10 或 11。服务器还可以运行在 64 位 Linux 和 Apple 芯片的 Mac 上。
- 显卡不是必需的：

| AI 引擎 | 适用 | 下载 | 占用空间 |
|---|---|---|---|
| PyTorch CUDA（最快） | NVIDIA GTX 16、RTX 20 系列或更新的显卡，驱动 580 或更高 | 1.9 GB | 3.4 GB |
| DirectML | AMD、Intel（Iris Xe、Arc）和较旧的 NVIDIA 显卡；需要 Windows 10 1903 或更高版本 | 0.15 GB | 0.7 GB |
| PyTorch（仅 CPU） | 任何电脑，建立索引较慢 | 0.2 GB | 1.0 GB |

- 应用本身约 0.5 GB，每个模型 0.6 到 4.6 GB，另外需要存放索引和缩略图的空间。
- **图片：** JPEG、PNG、WebP、BMP、HEIC/HEIF、AVIF。**视频：** MP4、M4V、MOV、MKV、AVI、WebM。

## 模型

| 模型 | 大小 | 适合 |
|---|---|---|
| `google/siglip2-so400m-patch16-naflex` | 4.3 GB | 效果最好，推荐有 NVIDIA 显卡时使用 |
| `google/siglip2-so400m-patch14-384` | 4.3 GB | 大小相同，输入固定为正方形 |
| `google/siglip2-base-patch16-naflex` | 1.5 GB | CPU 或较小的显卡 |
| `google/siglip2-base-patch16-224` | 1.5 GB | CPU 或较小的显卡，输入固定为正方形 |
| `openai/clip-vit-base-patch32` | 0.6 GB | 最轻量，建议用英文搜索 |

`naflex` 模型按图片原本的宽高比处理，其他模型会先把图片缩放成正方形。每个模型有各自的索引，换模型后需要重新索引文件夹；只换 AI 引擎则不需要。

## 常见问题

**照片会上传到网上吗？**
不会。索引、搜索、人脸和角色识别都在你的电脑上完成。VBLIS 只在下载 AI 引擎和模型时联网，以及在你允许时检查更新。

**可以离线使用吗？**
可以。引擎和模型下载好之后就不需要网络了。电脑无法联网时，也可以从另一台电脑把这些文件拷过来，见[指南](GUIDE.md#a-pc-without-internet-or-with-github-blocked)（英文）。

**需要很好的显卡吗？**
不需要。支持 DirectX 12 的显卡都能加速，只用 CPU 也能运行。显卡主要影响建立索引的速度。

**能用中文搜索吗？**
可以。SigLIP 2 支持多种语言。英文的效果最好，用中文时建议使用常见的词。

**能在手机上用吗？**
可以。打开**在我的网络上共享**，然后在手机浏览器里打开显示的地址。

**会动我的文件夹吗？**
不会。你的文件都留在原处，VBLIS 把自己的索引存在单独的文件夹里，随时可以删除。

## 致谢

- 搜索模型：Google 的 [SigLIP 2](https://huggingface.co/collections/google/siglip2)（Apache-2.0）和 OpenAI 的 [CLIP](https://github.com/openai/CLIP)（MIT）。
- 地名：[GeoNames](https://www.geonames.org/)（[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)），中文地名用 OpenCC 转换为简体。
- 动漫角色：SmilingWolf 的 [WD ViT Tagger v3](https://huggingface.co/SmilingWolf/wd-vit-tagger-v3)（Apache-2.0）。名称和作品来自 Danbooru、Wikidata 和 [PixAI Tagger](https://huggingface.co/pixai-labs/pixai-tagger-v0.9)（Apache-2.0）的标签表。v0.10.0 新增的角色和图中人数的估计由 VBLIS 用 [danbooru2026](https://huggingface.co/datasets/nyanko-devs/danbooru2026) 数据集（MIT）的图片训练。
- 照片中的人物：OpenCV 的 [YuNet](https://huggingface.co/opencv/face_detection_yunet)（MIT）负责找到人脸，[SFace](https://huggingface.co/opencv/face_recognition_sface)（Apache-2.0）负责比较人脸。
- 截图中的照片是 [Wikimedia Commons](https://commons.wikimedia.org/) 上的公有领域（CC0）图片。

VBLIS 以 [MIT 许可证](LICENSE)发布。
