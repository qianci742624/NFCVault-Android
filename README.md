# NFCVault

一款 Android NFC 卡片管理工具：把 NFC 贴纸读进手机卡包，随时用 HCE 模拟刷出、写入其他实体贴纸，或在本机直接触发卡片内容。

当前版本：**v3.1.0**（全栈 NFC 专业工具版）（`NFCVault X`，融合 `v1.2.3` 性能与交互重构）

下载：[Releases](https://github.com/qianci742624/NFCVault-Android/releases)

## 功能

- **读取贴纸**：读取 UID 与 NDEF 内容（网址、文本、Wi-Fi、碰一碰链接等）存入卡包；前台空闲时贴卡进入预览。未打开应用时可由系统将匹配的标签转给本应用。系统默认处理程序和厂商设置会影响候选列表
- **钱包式卡包**：标准卡片比例叠卡界面，10 种纯色卡面，可上传自定义背景图，可隐藏卡片信息；长按卡片拖动排序
- **HCE 模拟**：以 NFC Forum Type 4 NDEF（AID `D2760000850101` / `D2760000850100`）模拟卡片内容，另一台手机贴上即可读取；模拟时关闭本机轮询（纯被读模式）避免双机射频冲突，界面显示 APDU 握手状态
- **写入实体贴纸**：把内容写进 NTAG213/215/216 等可写贴纸，支持容量校验和可选的连续写入。格式化和清空分别确认，均只操作一张贴纸
- **本机触发**：不贴卡，在自己手机上按卡片内容打开链接/应用（含支付宝碰一碰等深链）、拉起系统 Wi-Fi 连接确认、复制文本，模拟系统读到这张卡的反应
- **手动建卡**：网址、文本、Wi-Fi、纯 UID 等内容可手动创建
- **Root 修改静态 UID**（可选，需 Root）：扫描 `libnfc*.conf` 并通过 bind 挂载覆盖配置修改静态 UID（可选同步 SAK），重启 NFC 服务生效；不改写系统只读分区，点「还原」或重启手机即恢复

## 权限与隐私

- 申请权限：`NFC`、`CAMERA`（离线扫码）、`VIBRATE`、`INTERNET`（仅用于用户主动配置的 WebDAV 加密同步与音乐封面抓取）、`USE_BIOMETRIC`（应用锁）、`FOREGROUND_SERVICE` / `FOREGROUND_SERVICE_SPECIAL_USE` / `POST_NOTIFICATIONS`（可选后台 HCE 保活通知）
- 卡片数据默认通过 Android Keystore（AES-256-GCM）加密落盘为 `cards_v1.enc`（旧版明文 `cards_v1.json` 首次启动自动加密迁移并回读校验，失败则保留明文回退不丢卡）；自定义卡面背景图与当前活跃 HCE 缓存仍存于 App 私有目录；应用锁覆盖主界面、快捷方式、桌面小组件（锁定时遮蔽卡名）、快捷磁贴与后台模拟通知（锁定时隐藏卡名），关闭活跃 HCE 免验证；银行卡/交通卡数据不写入读取历史、不落盘；WebDAV 凭据由 Android Keystore 加密，云端同步（NFV2 600,000 次 PBKDF2）与 `.nfcv` 备份在本地 AES-256-GCM 加密后保存/上传
- Root 功能仅在用户主动使用时调用，只处理 `libnfc*.conf` 配置的挂载与还原
- 完整隐私政策（中英双语）：[PRIVACY.md](./PRIVACY.md)

## 安装

- 系统要求：Android 8.0（API 26）及以上，手机需支持 NFC
- 从 [Releases](https://github.com/qianci742624/NFCVault-Android/releases) 下载正式签名 APK 安装
- 从 Debug 版换到正式版时包名与签名不同，需先卸载 Debug 版（会清除卡包数据，请先备份）

## 使用说明

竖屏底栏有四个页签，分别为 **卡包 / 读取 / 写入 / 设置**。轻点或拖动底栏并松手切换，拖动经过读写页不会启动硬件。横屏宽布局保留双栏。

- **轻点 NDEF 卡面**：展开沉浸式全屏模拟视图；再点卡片、点空白处或侧滑返回即取消模拟。模拟时保持 App 前台、手机亮屏解锁
- **轻点卡片右上角波纹图标**：不进全屏，直接快捷开启/关闭该卡模拟
- **长按卡片**：震动浮起后松手进入「编辑卡片」抽屉；按住不放上下拖动调整顺序
- **编辑抽屉**：修改名称、链接/文本/Wi-Fi 内容、UID、卡面颜色与背景图，切换「隐藏卡片信息」，以及本机触发、写入实体贴纸、Root 模拟卡号、复制信息、删除
- **读取页**：点「开始读取」后贴卡，预览后保存到卡包，也可直接转入写入
- **写入页**：选定来源，点开始写入，再贴近目标。纯 UID 卡不能作为写入来源。清空会用空 NDEF 记录覆盖已有内容，格式化仅用于未初始化的空白贴纸。离开应用时取消等待写入。
- **「设置」（宽屏位于右上角）**：主题（页面动效和外观）、卡叠间距、隐私默认值、进入读取页自动读取、全屏常亮、触感震动、系统 NFC 设置入口，以及 Root UID 引擎

## 从源码构建

环境：JDK 17、Gradle Wrapper（8.7）、AGP 8.6.1、Android SDK 35

```bash
./gradlew testDebugUnitTest assembleDebug assembleRelease --no-daemon
```

- Debug 包：`app/build/outputs/apk/debug/`（包名带 `.debug` 后缀）
- Release 包：`app/build/outputs/apk/release/`，未配置签名时为未签名包

### 正式签名

在仓库根目录放 `keystore.properties`（格式见 `keystore.properties.example`），或通过环境变量传入：

| 环境变量 | 说明 |
| --- | --- |
| `KEYSTORE_FILE` | 密钥库文件路径 |
| `KEYSTORE_PASSWORD` | 密钥库密码 |
| `KEY_ALIAS` | 密钥别名 |
| `KEY_PASSWORD` | 密钥密码 |

GitHub Actions 已内置构建流程（`.github/workflows/build-apk.yml`）：push 到 `main` 自动构建。在仓库 Secrets 中配置 `ANDROID_KEYSTORE_BASE64`、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS`、`ANDROID_KEY_PASSWORD` 后，Actions 会直接产出正式签名包。

## 项目结构

```
app/src/main/
├── assets/web/          # 界面（HTML/CSS/JS，WebView 承载）
└── java/com/nfcvault/app/
    ├── MainActivity.kt        # 主界面与 NFC 调度
    ├── NdefCodec.kt           # NDEF 编解码、写贴纸
    ├── NdefHceService.kt      # HCE 模拟服务
    ├── LocalTriggerEngine.kt  # 本机触发
    ├── CardImageStore.kt      # 卡面背景图
    ├── RootUidEngine.kt       # Root 修改静态 UID
    └── VaultStore.kt          # 卡包数据存储
```

## 说明

- HCE 模拟的是 NDEF 内容，不能替代门禁卡、交通卡、银行卡等加密卡片
- Root 修改 UID 的效果取决于机型与 NFC 芯片配置，不保证所有设备可用
- 请仅对自己有权使用的卡片与贴纸进行读写操作

## 许可证

[MIT](LICENSE)

## 动效测试分支

基于 d2e1c7a，在原有 Android WebView 中独立实现。参考 FlClash v0.9.7 的 prism_ui 动效参数。默认原地交叉淡化 220 ms，可选 300 ms 滑动或关闭。浮动指示器采用采样阻尼弹簧，图标在 350 ms 内放大至 1.1 倍再回落。页面切换不等待动画回调。手机开启减少动态效果时，支持该媒体查询的 WebView 将跳过动画。

## v33 测试包（1.0.9-v33）

新卡按类型独立编号，可在设置 → 卡包与隐私 → 自动命名中关闭。编号计数保存在本机，旧卡不会批量改名。更新重复卡时，自动建议的名称不会覆盖已有名称。返回动画保留选中卡片，直至卡片归位。预览页的 Root 启动操作需确认。测试见 tools/tests/v33_ui.py。

可覆盖安装本项目的 v30、v31 和 v32。卡片从原位展开，下拉时从松手位置返回。自定义卡面在本地取色，隐藏信息时不显示尾号。测试见 tools/tests/wallet32_ui.py。

所有卡面右上角显示 NFC 波纹，UID 卡点按进入预览，NDEF 卡保留快捷操作。新卡自动避开相邻近似色，已有卡片配色不变。界面测试见 tools/tests/waves_ui.py。

基于 v29 的七个网页资源及先前的完整 Android 工程。使用 tools/lab/build.sh 构建独立测试版。旧版签名不同，请保留 v29，在设置的备份与恢复中导出 .nfcv，再从新版预览并恢复。两个版本可共存，系统可能询问用哪一个处理 NFC 标签。

- 修复横滑过程中退出后仍切卡、关闭动画后原卡隐藏、长日志遮挡编辑页的问题。详细结果保留在高级设置的执行日志。
- 主题页移除顶部示意图和液态玻璃选项。保留 v29 卡面与动画样式。
- 设置中的分享卡片导入支持系统相册、离线识码和粘贴。确认后才保存。分享码可包含私密卡片数据，请只向信任的对象分享。
- 识码使用 ZXing Core 3.5.3（`app/libs/zxing-core-3.5.3.jar`，SHA-256：`8d8064c1636fdaef7189dd9055c7d59950a8940a12f2293956446ec3c109fd82`），来源 https://repo.maven.apache.org/maven2/com/google/zxing/core/3.5.3/ ，Apache 2.0 许可文件位于 app/libs/LICENSE-ZXING。无需新增相机权限。
- tools/tests/v30_ui.py 覆盖主题、分享、快速切换和错误提示。extras/v29 是原始附件的原生扩展示例，未编入本次 APK。


- 读取页保存时，若卡号相同，或两张卡都无卡号且 NDEF 数据相同，可查看已有卡片、更新或另存。更新保留原卡片顺序与颜色。
- 轻点卡面或长按编辑后可打开「卡片详情」。容量和可写性表示上次读取时的状态。旧数据缺失的字段不推断。
- 读取历史保留最近 50 条摘要，支持暂停、清空。只在本机记录时间、卡号末四位、类型与数据大小。
- 普通 NDEF 写入和清空操作会回读并比对。无法回读不计入成功，批量模式遇到错误会停止。初始化空白贴纸不做回读验证。
- 设置 → 备份与恢复。文件含卡片内容、照片和排序，不含模拟状态、历史、主题。密码至少 8 位，遗忘无法恢复。单个文件最多 16 MiB、5000 张卡，单图不超过 2 MiB。恢复按备份顺序追加，已存在的 ID 或规范化业务内容指纹（`kind`、UID、射频参数、NDEF、`payloadText`、`wifiPass`、名片/蓝牙/AAR、`multiRecords`、`autoSteps`；仅在全部内容字段为空的占位卡上回退到名称）完全相同的记录会跳过。恢复预览后若本地卡包发生变化，需要重新预览。
- 备份格式为 NFCV1，PBKDF2-HMAC-SHA256（600000 次）和 AES-256-GCM。仅导出的文件加密。请妥善保管含 Wi-Fi 密码等数据的手机和备份。
- 在已安装 Python Playwright 和 Chromium 的环境可运行 `python tools/tests/vault_ui.py`。此测试模拟 Android 桥接，不进行实体 NFC 操作。

写入页显示全部卡片，含 NDEF 内容的卡片排在前面。统计仅计算卡包，临时内容和刚读取的贴纸单独显示。点击「＋ 新建」可生成网址、文本或 Wi-Fi 临时内容。临时内容只留在当前页面会话中，新建会替换上一份，不自动写入。

在设置中打开「主题」可选择明暗模式、纯黑背景、主题色和配色风格、底栏布局、动效、图标、字体及文本缩放。文字可跟随系统或选择 80% 到 140%。悬浮底栏在滚动时保留，进入设置子页或全屏卡片时收起。点按底栏或拖动切换时提供一次触感，可在设置里关闭。

保留自定义背景图。

纯 UID 卡轻点全屏预览，长按编辑。在预览页主动点「开始 Root 模拟」才会发起切换。界面在操作回调和 NFC 就绪后结束等待，20 秒超时只结束界面等待，不取消系统操作。高级操作仍可能重启 NFC。已授权的 Root 操作在脚本异常退出时会尝试恢复开关，系统服务异常或进程被强制终止时无法保证恢复。

本次 APK 使用独立包名 com.nfcvault.labnext.v30，名称为「NFC 卡包 v33」。与 1.0.4 及正式版独立安装，不共享私有数据。请保留旧版，1.0.4 没有 .nfcv 备份导出功能。使用 Kotlin 和 Android SDK 35 从源码构建。常规 Gradle 构建保留 AndroidX。独立测试构建用 Android 平台 API 适配 Activity、系统栏、图片选择和本地资源加载，不依赖 AndroidX。两者共享标签处理与网页资源。

Linux 备用构建需要 JDK 17 或 21、Python 3、Android SDK 35（含 Build Tools 35.0.0）及 Gradle 8.7 完整发行包。设置 ANDROID_HOME 和 GRADLE_HOME 后，在仓库根目录运行 `bash tools/lab/build.sh`。生成未签名测试包，使用自己的测试密钥签名。此源码包不包含任何密钥。不同签名不能覆盖已安装的同包名应用。

建议真机检查连续跨栏点击、按住底栏拖动取消、滚动位置恢复、切换深色模式、横竖屏切换、手动开始读取后返回卡包、卡片展开后系统返回。用可丢弃的空白贴纸验证写入。
