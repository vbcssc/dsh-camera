# Changelog

## 0.2.0 — 2026-11-11

- 新增第三个工具 `camera_record`：录一段 1–10 秒的 MP4（默认 5 秒）。
  - 时长上限在 schema（`seconds` 参数）与执行（`Math.min` 夹紧 + 校验）两处都挡，11 秒以上的请求直接报 `invalid arguments`，不会真的去录。
  - 编码用 `libx264` + `ultrafast` + `crf 26`，并给 Windows dshow 采集端加 `-rtbufsize 100M`——实测不设缓冲时 4K 会报 `real-time buffer ... too full` 并丢帧。缺 `libx264` 的 ffmpeg 自动退回 `mpeg4`。
  - **模型看不见视频**，所以录制完从片子中点抽一帧当封面（`extractPoster`），只把这一帧作为图片块交给模型，MP4 落盘并把路径回给模型。抽帧失败不算录像失败。
  - 产物 `clip-YYYYMMDD-HHMMSS.mp4` + 同名 `-poster.jpg`，都走原有的重名避让。
  - `isConcurrencySafe: false`、`timeoutMs: 60000`：同一台摄像头不能被拍照与录像同时打开。
- `storage.js`：`resolveSavePath` 支持自定义文件名生成器（`fileName`），`uniquePath` 不再只认 `.jpg` 扩展名；新增 `clipFileName`。
- 实测（UGREEN Camera 4K，5 秒片段，各两遍）：4K ≈6.9s / 14.8–15.2 MB / 30fps；1080p ≈6.3s / 5.5 MB / 60fps；720p ≈6.2s / 1.9 MB / 60fps。
- 测试从 37 个增至 57 个，新增 `test/video.test.js`（参数拼装、时长上限、元数据解析、错误翻译）与真实录像集成用例。

## 0.1.1 — 2026-11-06（2026-11-11 增补）

- 新增不可用摄像头名单（`DEFAULT_UNAVAILABLE_CAMERAS`）：内置摄像头 `Integrated Camera` 与虚拟摄像头 `OBS Virtual Camera` 在枚举阶段被剔除，
  避免默认拍到内置摄像头或别的软件合成的画面。剔除结果以 note 形式回给模型。
- 新增 `DSH_CAMERA_EXCLUDE`（逗号分隔的名字子串，不区分大小写；`none` 表示全部保留）。
- 两个工具的描述与 `camera` 参数描述里写明这条规则；点名被剔除的设备时错误直接说明原因，而不是「was not found」。
- `pickCamera` 新增可选第三个参数 `excluded`（向后兼容）。
- 修 `camera_snapshot` 这条路径没有把 `DSH_CAMERA_EXCLUDE` / `excluded` 传给 `listCameras` 与 `pickCamera`：此前默认拍照仍可能落到被剔除的设备上，点名黑名单设备也只报 `was not found`。
- 用 UGREEN Camera 4K 实测补齐 README 的收敛数据：该机型无可观测收敛爬坡（50 帧灰度均值 131.4 恒定），12MP 4000x3000 模式是插值放大（对原生 1080p 仅 14.5 dB）。

## 0.1.0 — 2026-11-05

首个可用版本。

- `camera_list`：枚举 Windows DirectShow / macOS AVFoundation / Linux v4l2 摄像头。
- `camera_snapshot`：拍一张照片，作为原生图片块返回，同时落盘到 `$DSH_CAMERA_DIR`（默认 `$DSH_HOME/cache/camera`）。
- 采集前丢弃 `settleMs`（默认 700ms）的启动画面等自动曝光/白平衡收敛 —— 按时间而非帧数，因为实测同一台设备帧率在 11-30fps 之间浮动；设备没跑到该时间点时自动退回单帧采集。
- 实测数据（`signalstats` 逐帧亮度/色度、`edgedetect` 边缘能量、帧间 PSNR）：暗场首帧即收敛（Y 17.2→17.6），亮场首帧偏暗偏软（Y 117→129、边缘能量 1.32→2.09，典型 0.3s 收敛），冷启动时白平衡漂到 0.67s（V 132.6→127.6）。默认值按最坏情况取 700ms。
- 采集失败给出动作化建议：设备被占用、尺寸不支持、找不到 ffmpeg、模型不能看图。
- 三平台参数拼装、JPEG 尺寸解析均为纯函数，配套 32 个用例，含真实摄像头集成测试。
