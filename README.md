# NFCVault

一款 Android NFC 卡片管理工具：把 NFC 贴纸读进手机卡包，随时用 HCE 模拟刷出、写入其他实体贴纸，或在本机直接触发卡片内容。

当前版本：**v3.4.0**（全栈 NFC 专业工具正式版）（`NFCVault X`）

下载：[Releases](https://github.com/qianci742624/NFCVault-Android/releases)

## 功能

- **读取贴纸**：读取 UID 与 NDEF 内容（网址、文本、Wi-Fi、碰一碰链接等）存入卡包；前台空闲时贴卡进入预览。未打开应用时可由系统将匹配的标签转给本应用。系统默认处理程序和厂商设置会影响候选列表
- **钱包式卡包**：标准卡片比例叠卡界面（支持堆叠 / 列表 / 网格三种视图），13 种预设纯色卡面与自定义取色器，支持纹理与自定义背景图，可一键隐藏卡片信息；长按弹出浮动菜单或拖动排序
- **HCE 模拟**：以 NFC Forum Type 4 NDEF（AID `D2760000850101` / `D2760000850100`）模拟卡片内容，另一台手机贴上即可读取；模拟时关闭本机轮询（纯被读模式）避免双机射频冲突，界面显示 APDU 握手状态
- **写入实体贴纸**：把内容写进 NTAG213/215/216 等可写贴纸，支持容量校验和可选的连续写入。格式化和清空分别确认，均只操作一张贴纸
- **本机触发**：不贴卡，在自己手机上按卡片内容打开链接/应用（含支付宝碰一碰等深链）、拉起系统 Wi-Fi 连接确认、复制文本，模拟系统读到这张卡的反应
- **手动建卡**：网址、文本、Wi-Fi、纯 UID 等内容可手动创建
- **Root 修改静态 UID**（可选，需 Root）：扫描 `libnfc*.conf` 并通过 bind 挂载覆盖配置修改静态 UID（可选同步 SAK），重启 NFC 服务生效；不改写系统只读分区，点「还原」或重启手机即恢复

## 权限与隐私

- 申请权限：`NFC`、`CAMERA`（离线扫码）、`VIBRATE`、`INTERNET`（仅用于用户主动配置的 WebDAV 加密同步与音乐封面抓取）、`USE_BIOMETRIC`（应用锁）、`FOREGROUND_SERVICE` / `FOREGROUND_SERVICE_SPECIAL_USE` / `POST_NOTIFICATIONS`（可选后台 HCE 保活通知）
- 卡片数据默认通过 Android Keystore（AES-256-GCM）加密落盘为 `cards_v1.enc`（新写入 fail-closed；仅旧版明文 `cards_v1.json` 首次迁移失败时保留原明文回退不丢卡）；自定义卡面背景图、当前活跃 HCE 缓存（`active_hce_ndef`）及 WebView `localStorage`（UID 自动化规则、贴纸记录、扫描历史）保存在 App 私有沙盒目录；应用锁覆盖主界面、快捷方式、桌面小组件（锁定时遮蔽卡名）、快捷磁贴（含系统锁屏 `isLocked` 检查）与后台模拟通知（锁定时原地遮蔽卡名），关闭活跃 HCE 免验证；银行卡/交通卡数据不写入读取历史、不落盘；WebDAV 凭据由 Android Keystore 加密，云端同步（NFV2 600,000 次 PBKDF2）与 `.nfcv` 备份在本地 AES-256-GCM 加密后保存/上传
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
- **长按卡片**：震动浮起后松手弹出浮动操作菜单（编辑卡片、本机触发、写入实体贴纸、二维码分享、删除等）；按住不放上下拖动调整顺序
- **编辑抽屉**：修改名称、链接/文本/Wi-Fi/名片/蓝牙/复合卡内容、UID、卡面颜色、纹理与背景图，顶部小眼睛按钮可全局一键隐藏卡片信息
- **读取页**：点「开始读取」后贴卡，预览后保存到卡包，也可直接转入写入
- **写入页**：选定来源，点开始写入，再贴近目标。纯 UID 卡不能作为写入来源。清空会用空 NDEF 记录覆盖已有内容，格式化仅用于未初始化的空白贴纸。离开应用时取消等待写入。
- **「设置」（宽屏位于右上角）**：外观与动效、卡叠间距、隐私默认值、进入读取页自动读取、全屏常亮、触感震动、应用锁、加密备份与 WebDAV 云同步、二维码分享导入，以及「NFC 工具 → 底层与 Root → Root 与射频状态」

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
├── assets/web/          # WebView 前端（35 个 JS/MJS 模块 + 4 份 CSS + HTML）
└── java/com/nfcvault/app/     # 38 个 Kotlin 原生模块（核心代表如下）
    ├── MainActivity.kt / VaultWebBridge.kt / WebDavBridgeDelegate.kt # 主界面、安全宿主与 JS 桥接
    ├── NfcSessionController.kt / NdefCodec.kt / HexUtils.kt # NFC 会话调度、NDEF 编解码与公共十六进制工具
    ├── NdefHceService.kt / HceKeepAliveService.kt # Type 4 HCE 与后台保活服务
    ├── LocalTriggerEngine.kt / NdefDirectTriggerActivity.kt / AutomationEngine.kt # 本机触发、电话短信直达与组合自动化
    ├── NtagHardwareEngine.kt / MifareClassicEngine.kt / TransitCardReader.kt / RawApduEngine.kt
    ├── RootUidEngine.kt / TagDiagnosticsEngine.kt # 可选 Root 射频与贴纸体检
    ├── CardImageStore.kt / PinnedHttpsClient.kt / MediaLinkResolver.kt # 卡背图片、SSRF 安全网络与影音解析
    └── VaultStore.kt / VaultArchive.kt / WebDavSyncManager.kt / CryptoPrimitives.kt / AppLockManager.kt
```

## 说明

- HCE 模拟的是 NDEF 内容，不能替代门禁卡、交通卡、银行卡等加密卡片
- Root 修改 UID 的效果取决于机型与 NFC 芯片配置，不保证所有设备可用
- 请仅对自己有权使用的卡片与贴纸进行读写操作

## 反馈与交流

- QQ 反馈群：**1139798892**（NFCvaultX反馈群），Bug 反馈、功能建议与使用问题欢迎进群交流
- 也可以在 GitHub Issues 提交问题

## 许可证

[GNU GPL v3.0](LICENSE)

## 第三方开源组件

- **ZXing Core 3.5.3**（Maven Central：`com.google.zxing:core:3.5.3`，官方 JAR SHA-256：`8d8064c1636fdaef7189dd9055c7d59950a8940a12f2293956446ec3c109fd82`）：用于完全离线的二维码生成与识别，采用 Apache 2.0 协议，许可文件见 `app/libs/LICENSE-ZXING`。
