# dsh-camera

给 DeepSeek Harness 装上「眼睛」：插上 USB 摄像头，Agent 就能自己拍一张照片，并且**真的看见**照片里的内容。

三个工具：

| 工具 | 作用 |
|---|---|
| `camera_list` | 列出本机摄像头（Windows DirectShow / macOS AVFoundation / Linux v4l2） |
| `camera_snapshot` | 拍一张照片，把 JPEG 作为原生图片块交给模型，同时落盘一份 |
| `camera_record` | 录一段不超过 10 秒的视频，封面帧作为图片块，MP4 落盘 |

## 工作原理

```
camera_snapshot
   └─ ffmpeg -f dshow|avfoundation|v4l2 -i <摄像头> -frames:v 1 -q:v 2 frame.jpg
        └─ 丢弃 700ms 启动画面等自动曝光收敛（按时间，不按帧数，见下文实测）
             └─ ctx.attachments.saveImage(jpeg)  →  图片块 { type: 'image', attachment }
                  └─ 同一份字节也写到磁盘，路径回给模型
```

`camera_record` 走同一条 ffmpeg 路径，只是换成 `-t <秒>` + `libx264`（`ultrafast` / `crf 26`）：录完从片子里抽中点那一帧当封面，
**只有封面帧会进上下文**，MP4 只落盘并把路径回给模型。

采集不碰任何原生采集 API，全部交给 ffmpeg，所以三套操作系统走同一份代码；插件只负责选设备、拼参数、超时/取消、把失败翻译成动作化建议。

## 安装

插件就是一个普通的 Harness bundle（`cordis.patch.yml` + `src/index.js`）。装进某个 profile：

```sh
dsh plugin --profile desktop add D:/path/to/dsh-camera
```

手工安装等价于三步（本仓库当前就是这么装的）：

1. profile 的 `package.json` 加依赖：`"dsh-camera": "link:D:/.../dsh-camera"`
2. 同一个文件的 `dsh.profile.bundles` 末尾加 `"dsh-camera"`
3. profile 的 `node_modules/dsh-camera` 指向插件目录（`link:` 依赖由包管理器负责）

改完重启 Harness（Electron 应用不会热加载 bundle 列表），新 Session 的工具集里就有这三个工具。

### 前置条件

- **ffmpeg 在 PATH 上**（Windows：`winget install Gyan.FFmpeg`；macOS：`brew install ffmpeg`；Debian：`apt install ffmpeg`）。不在 PATH 就用 `DSH_CAMERA_FFMPEG` 指绝对路径。
- **当前模型要能看图**（`inputModalities` 含 `image`，例如 DeepSeek-V4.1-Flash）。纯文本模型会在拍照前被明确拒绝，并提示换模型，而不是白拍一张、白占上下文。

## 用法

模型侧：

```text
camera_list                 → platform: win32 / default_camera: UGREEN Camera 4K / cameras: - UGREEN Camera 4K
camera_snapshot             → 清单里第一台可用摄像头拍一张（本机是 3840x2160）
camera_snapshot camera=4k   → 按名字子串选
camera_snapshot width=1920 height=1080
camera_snapshot path=./shot.jpg
camera_record                    → 默认录 5 秒
camera_record seconds=3          → 录 3 秒（上限 10）
camera_record seconds=8 width=1920 height=1080
```

默认只认物理外置摄像头：**内置摄像头（`Integrated Camera`）和虚拟摄像头（`OBS Virtual Camera`）在枚举阶段就被剔除**，
既不出现在 `camera_list` 里，也不能被 `camera` 参数点名。剔除结果会作为 `note: ignored unavailable cameras: ...` 回给模型，
免得看起来像枚举失败。名单可用 `DSH_CAMERA_EXCLUDE` 覆盖。

`camera_snapshot` 返回：

```text
<camera_snapshot>
camera: UGREEN Camera 4K
image: 3840x2160 px, 622 KB jpeg
captured_at: 2026-11-05T08:40:11.902Z
file: C:\Users\Administrator\.dsh\cache\camera\camera-20261105-164011.jpg
</camera_snapshot>
```

图片本身紧跟在这段文本后面，是真正能看的图片块。

### 参数

| 参数 | 说明 |
|---|---|
| `camera` | 摄像头名或名字里的一段（大小写不敏感）。省略即用清单里的第一台（内置/虚拟摄像头已被剔除） |
| `width` / `height` | 请求的采集尺寸，必须成对出现；省略则用设备默认模式 |
| `path` | JPEG / MP4 落盘位置，绝对路径或相对当前会话目录；指向已存在目录时自动补文件名。省略则写到默认目录 |

`camera_record` 的 `camera` / `width` / `height` / `path` 含义与上面完全相同，另有一个 `seconds`（1–10，默认 5）。

### 环境变量

| 变量 | 默认 | 作用 |
|---|---|---|
| `DSH_CAMERA_FFMPEG` | `ffmpeg` | ffmpeg 可执行文件（名字或绝对路径） |
| `DSH_CAMERA_DIR` | `$DSH_HOME/cache/camera` | 默认落盘目录 |
| `DSH_CAMERA_EXCLUDE` | `integrated camera,obs virtual camera` | 摄像头名字子串黑名单（逗号分隔，不区分大小写）。命中的设备不出现在清单里，也不能被 `camera` 参数选中；设成 `none` 表示不排除任何设备 |
| `DSH_CAMERA_SETTLE_MS` | `700` | 打开设备后丢弃的启动画面时长（毫秒），等自动曝光/白平衡收敛；`0` 表示直接取第一帧 |
| `DSH_CAMERA_TIMEOUT_MS` | `15000` | 单次采集超时 |
| `DSH_CAMERA_DEBUG` | 未设置 | 设为 1 时把加载期异常抛出去（否则插件加载失败是安静的） |
| `DSH_TOOLS_PATH` | 未设置 | 在 dsh 之外跑本地开发时才需要，指向 `@deepseek-ai/dsh-tools` 的 `lib/index.js` |

## 本机实测：UGREEN Camera 4K（2026-11-11）

这台设备是本插件的主力摄像头，实测结论直接决定默认值该不该动。

| 项目 | 实测 |
|---|---|
| 枚举名 | `UGREEN Camera 4K`（内置 `Integrated Camera` 被剔除，`camera_list` 只剩它） |
| 默认模式 | 3840x2160 @30fps，一次拍照 ~1.3s，JPEG ~620 KB |
| 1920x1080 | ~1.0s，~240 KB —— 视野与 4K 完全一致，只是分辨率减半 |
| 1280x720 | ~0.9s，~127 KB |
| 4000x3000（12MP） | ~1.6s，815 KB，**细节比 4K 更差**：缩到 720p 后边缘能量 3.65 vs 4K 的 4.37，与原生 1080p 的 PSNR 只有 14.5 dB（4K 是 29.8 dB）——它内部是插值放大，不是真分辨率。别请它拍这个模式 |

**这台摄像头没有可观测的收敛爬坡**：单次开机连续抓 50 帧（0–1.63s），灰度均值从第 0 帧起就是 131.4，全程只在小数第 1 位抖 ±0.1；冷启动（空闲 45s 后）`settle=0` 与 `settle=700` 的首帧亮度差 1–2 个 Y 单位、边缘能量都是 5.8，属于曝光漂移而非「未收敛」。

所以：在它上面 700ms 等待换不到更清楚的画面，只是多花 0.65s。想更快就用 `DSH_CAMERA_SETTLE_MS=0`；默认值仍按老 1080P 那台的最坏情况取 700ms，因为插拔设备不可控，宁可慢一点也不拍偏色。

### 录像实测（同一台 UGREEN Camera 4K）

5 秒片段（默认时长）实测，各跑两遍：

| 模式 | 耗时 | 片段大小 | fps | 封面帧 |
|---|---|---|---|---|
| 3840x2160（默认） | ~6.9s | 14.8–15.2 MB | 30 | ~730 KB |
| 1920x1080 | ~6.3s | 5.5 MB | 60 | ~260 KB |
| 1280x720 | ~6.2s | 1.9 MB | 60 | ~140 KB |

（耗时 ≈ 录制时长 + 1.2s 的设备初始化与封装；3 秒片段同理，4K 下约 4.4s / 6.8 MB。）

这几个取值来自实测，不是猜的：

- **`ultrafast` + `crf 26`**：4K 下 `veryfast` 跟不上采集，ffmpeg 会报 `real-time buffer ... too full` 并丢帧——丢的正是最想看的那个瞬间。
- **`-rtbufsize 100M`**：同一条丢帧报错在不设缓冲时出现率很高；100M 足够吸住 4K 30fps 的突发。
- **默认 5 秒**：够看清一个动作（舵机转到底、灯闪两下），又不至于让 4K 片段过 MB 级地膨胀。10 秒是硬上限，schema 与执行两处都挡。
- **封面帧取中点**：首帧往往还是设备刚启动的那一瞬，中点更接近「事情正在发生」。抽不到封面时录像仍然算成功，只是模型看不到画面。

## 关于「等多久才能拍到稳定画面」

实测过，不靠猜：ffmpeg `signalstats` 逐帧取 YAVG/UAVG/VAVG，`edgedetect` 量边缘能量当清晰度，再用 PSNR 比帧间差异。

**结论先说：收敛时间取决于场景，暗场景是骗人的。**

同一个 UGREEN USB 摄像头（实测 ~30fps）：

| 场景 | 首帧 | 稳定后 | 收敛时间 |
|---|---|---|---|
| 暗房、静止、几乎无色 | Y=17.2 | Y=17.6 | 第 0 帧（帧间 PSNR 38.5dB，噪声级） |
| 开灯、木桌面、彩色物体 | Y=117.2，边缘能量 1.32 | Y=129.0，边缘能量 2.09 | 0.27–0.33s（典型） |
| 同上，但设备刚从空闲状态冷启动 | V=132.6（偏绿） | V=127.6 | **0.67s**（白平衡继续漂） |

三条结论：

1. **暗场景测不出爬坡**：没有色度信息时 AWB 无事可做，看起来"第 0 帧就收敛"。必须用明亮、有色彩的场景才能看到真实行为（曝光 +11 个 Y 单位、边缘能量翻倍）。
2. **帧数是个坏单位**：同一台设备实测帧率在 11–30fps 之间浮动（标称 29fps 的 USB 摄像头有时只跑 ~17fps），"跳过 10 帧"在不同机器上是 0.34s 还是 2s 完全不可预期。所以等待一律按秒算：`select=gte(t,0.7)`。
3. **默认 700ms 是按最坏情况取的**：典型收敛 0.3s，但冷启动观察到 0.67s。比 400ms 多花 0.15 秒（实测 1.7s → 1.8s），换掉一次偏色的照片，划算。想更快就设 `DSH_CAMERA_SETTLE_MS=0`（直接取首帧，暗场足够用），想更稳就设 `1200`。

## 平台支持

| 平台 | 采集后端 | 设备标识 |
|---|---|---|
| Windows | DirectShow | 设备名，例如 `UGREEN Camera 4K` |
| macOS | AVFoundation | `<序号>:none`（none = 不采麦克风） |
| Linux | v4l2 | `/dev/videoN`；优先用 `v4l2-ctl --list-devices` 取友好名 |

## 常见问题

- **`did not deliver a frame within 15000ms`** — 摄像头被别的程序占着（视频会议、浏览器、OBS）。关掉那个程序再试，或调大 `DSH_CAMERA_TIMEOUT_MS`。
- **`Could not set video options`** — 设备不支持你指定的 `width`/`height`。省掉这两个参数用默认模式。
- **画面偏暗** — 先分清是「没收敛」还是「真的暗」：同样是这台摄像头，暗场首帧就稳定（Y 17.2→17.6），亮场首帧偏暗（Y 117→129）。用 `settleMs`/`DSH_CAMERA_SETTLE_MS` 排除没收敛之后，剩下的就是环境真的暗，补光才是办法。
- **清单里少了某台摄像头，或者清单是空的** — 内置摄像头和 OBS 虚拟摄像头默认被剔除（见 `DSH_CAMERA_EXCLUDE`）。
  要临时全部放开，设 `DSH_CAMERA_EXCLUDE=none`；只想追加一台进黑名单，设 `DSH_CAMERA_EXCLUDE=integrated camera,my old cam`。
- **`no camera is available on this machine`** — 先插好摄像头，用 `camera_list` 确认系统能枚举到；Windows 上还要确认设备管理器里摄像头没被禁用。
- **工具压根没出现** — 说明 bundle 没被这个 profile 加载。检查 `package.json` 的 `dsh.profile.bundles`、`node_modules` 里有没有链接，然后重启。

## 开发

```sh
node --test                 # 57 个用例：解析、参数校验、渲染、落盘、真实拍一张、真实录一段
node scripts/check-syntax.mjs
```

`plugin.test.js` 用真实的宿主 `defineTool` 和真实摄像头跑通 `apply()`（找不到 `@deepseek-ai/dsh-tools` 或没有摄像头时自动跳过），配置 `DSH_TOOLS_PATH` 即可在 checkout 里跑。

### 目录

| 文件 | 职责 |
|---|---|
| `src/index.js` | 插件入口：注册工具、校验路由能否看图、拍照编排 |
| `src/devices.js` | 三平台设备枚举与输出解析（纯函数可单测） |
| `src/capture.js` | 拼 ffmpeg 参数、抓帧、从 JPEG 读尺寸、失败翻译 |
| `src/video.js` | 录像参数、时长上限、解析元数据、抽封面帧、编码器降级 |
| `src/ffmpeg.js` | 子进程封装：超时、取消、ENOENT 提示 |
| `src/storage.js` | 落盘路径解析、重名避让、会话目录 |
| `src/tool-spec.js` | 工具 schema、参数校验、渲染、选摄像头 |
| `cordis.patch.yml` | bundle 层：往 profile 插入这一行 |
| `dsh.plugin.json` | 插件市场元数据 |

## 已知限制

- **只拍照与最长 10 秒的短片**：没有长录制、没有可变帧率、没有音频（`-i video=<name>` 只取视频流）。要更长的片子请用系统相机或 OBS。
- **一次一张 / 一次一段**：没有连拍与定时任务接口；需要时由模型连续调用。
- **模型看不见视频内容**：视频字节不进上下文，只有封面帧是它真正看到的画面。想知道「中间第 2 秒发生了什么」，只能让它改录更短的片段、或由用户去看那个 MP4。
- **同一台摄像头不能并行采集**：`isConcurrencySafe` 恒为 `false`，避免两个采集抢同一个设备。
- **图片会进上下文**：每张照片都会在后续请求里重发，直到压缩。看一次够用的，就别连拍十张。
