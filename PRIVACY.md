# NFCVault X 隐私政策

最后更新：2026 年 12 月 28 日

NFCVault X（以下简称「本应用」）是一款 NFC 卡片管理工具。本政策说明本应用处理哪些数据、为什么处理，以及你拥有的控制权。安装或使用本应用，即表示你已阅读并理解本政策；如不同意，请勿安装或使用。

## 1. 我们不收集你的个人数据

- 本应用**没有账号系统**，不需要注册或登录。
- 本应用**不含广告、统计分析或行为追踪 SDK**，不向开发者或任何第三方上报你的使用行为。
- 开发者无法看到你的卡片、UID、读取记录或任何使用数据。

## 2. 数据只保存在你的设备上

你创建或读取的内容默认只存储在本应用的私有目录中，包括：

- 卡片信息（名称、UID、NDEF 内容、分组、背景图等）
- 读取历史（银行卡、交通卡的读取结果**不会**写入读取历史，也不会落盘保存）
- 应用设置、自动化规则、桌面小组件与快捷方式配置
- 你保存的 MIFARE 密钥字典等工具数据

删除应用或清除应用数据即可删除以上全部本地数据。你主动导出的备份与工具文件（如 `.nfcv`、`.mfd`、`.bin`、`.csv`）由你自行保管，导出后本应用不再控制该文件。

## 3. 联网行为（仅在你主动触发时）

本应用的联网功能全部由你主动配置或触发，不会在后台向开发者服务器发送数据：

- **WebDAV 同步**：仅连接你自己填写的 WebDAV 服务器。上传前数据在本机使用 AES-256-GCM 加密（密钥由你的加密口令经 PBKDF2 派生），服务器上只保存密文。WebDAV 账号、密码与加密口令使用 Android Keystore（AES-256-GCM）加密存储在本机，不会明文落盘。
- **影音链接联网解析与封面抓取**：当你为卡片填写影音链接并开启「自动联网解析与抓封面」时，本应用会访问该链接指向的平台服务（如网易云音乐、QQ 音乐、Spotify、哔哩哔哩、Apple Music、YouTube）以展开短链、提取标题与封面图片。对方服务器会像普通浏览器访问一样看到你的 IP 地址等网络信息，其数据处理适用对方的隐私政策。
- **外部链接**：点击应用内的 GitHub 等链接会打开你的浏览器，适用目标网站的隐私政策。

除上述情形外，本应用不联网。

## 4. 权限说明

| 权限 | 用途 |
| --- | --- |
| NFC | 读取、写入 NFC 标签，以及 HCE 卡模拟 |
| 相机 | 离线扫描二维码/条形码填入卡片内容；画面仅在本机实时识别，不保存、不上传 |
| 生物识别 | 应用锁解锁；验证由系统完成，本应用不获取、不存储你的指纹或面部数据 |
| 通知 | 模拟状态、自动化执行等提醒 |
| 前台服务 | 在后台维持 HCE 模拟运行（开启「允许后台运行」时） |
| 震动 | 操作反馈 |
| 网络 | 上文第 3 节所述的 WebDAV 同步与封面抓取 |

**Root（可选）**：Root UID 模拟功能仅在你主动开启并授予 Root 权限时工作，用于修改系统 NFC 配置以模拟指定 UID；不开启则完全不涉及 Root。本应用不会利用 Root 读取与该功能无关的数据。

## 5. 敏感信息

读取银行卡、交通卡时显示的信息（如卡号、余额）仅用于当次展示，不写入读取历史、不上传。你在卡片中填写的姓名、电话、邮箱、Wi-Fi 密码等信息只保存在本机（或你自己配置的 WebDAV 密文备份中），写入 NFC 标签后，任何能读取该标签的人都可能看到其中的内容，请谨慎填写敏感信息。

## 6. 儿童隐私

本应用不面向 13 岁以下儿童，也不会有意收集儿童的个人信息——事实上本应用不收集任何人的个人信息。

## 7. 安全与威胁模型

- **本地卡库**：卡包数据默认通过 Android Keystore（AES-256-GCM）加密落盘为 `cards_v1.enc`（新写入采用 fail-closed 策略，加密失败拒绝写入；仅从旧版明文 `cards_v1.json` 首次迁移失败时保留原明文回退以防丢卡）。自定义卡面背景图、应用私有 `SharedPreferences` 中的当前活跃 HCE 缓存（`active_hce_ndef` 等，用于系统 HCE 服务响应）以及 WebView `localStorage`（UID 自动化规则、贴纸资产记录、脱敏读取历史）保存在应用私有沙盒目录中。应用锁（生物识别 / 锁屏凭据）同步保护主界面、桌面快捷方式、小组件启动（锁定时遮蔽卡名）、快捷磁贴（含系统锁屏 `isLocked` 保护）与 HCE 后台通知（锁定时原地更新隐藏卡名）；关闭正在运行的 HCE 无需解锁，可在设置中开启「锁屏时停止 HCE」避免锁屏状态下被近场读取。
- **凭据与备份**：WebDAV 账号、密码与加密口令使用 Android Keystore（AES-256-GCM）加密保存；导出的 `.nfcv` 备份与 WebDAV 上传内容在本地经 PBKDF2 + AES-256-GCM 加密。
- **风险边界**：没有任何电子存储方式是 100% 安全的；设备丢失、已 Root 设备被其他特权应用直接读取沙盒文件、或备份文件与密码泄露等风险不在本应用控制范围内。

## 8. 政策变更

本政策可能随功能变化更新，更新后会在本页面公布并修改「最后更新」日期。涉及数据处理方式的重大变更，会在应用更新说明中提示。

## 9. 联系方式

开发者：千词（qianci）
反馈与问题：https://github.com/qianci742624/NFCVault-Android/issues

---

# NFCVault X Privacy Policy (English)

Last updated: December 28, 2026

NFCVault X ("the App") is an NFC card management tool. This policy explains what data the App handles, why, and the control you have. By installing or using the App, you acknowledge this policy; if you do not agree, please do not install or use the App.

## 1. We do not collect your personal data

- The App has **no account system** and requires no registration or sign-in.
- The App contains **no advertising, analytics, or tracking SDKs**, and does not report your usage to the developer or any third party.
- The developer cannot see your cards, UIDs, read history, or any usage data.

## 2. Data stays on your device

Content you create or read is stored only in the App's private storage by default, including:

- Card information (names, UIDs, NDEF content, groups, background images, etc.)
- Read history (bank card and transit card reads are **never** written to history or persisted)
- App settings, automation rules, widget and shortcut configuration
- Tool data you save, such as MIFARE key dictionaries

Uninstalling the App or clearing its data deletes all of the above. Backup and exported tool files (such as `.nfcv`, `.mfd`, `.bin`, `.csv`) are under your control; the App no longer controls them after export.

## 3. Network activity (only when you trigger it)

All networking is configured or triggered by you; the App never sends data to developer servers in the background:

- **WebDAV sync**: connects only to the WebDAV server you specify. Data is encrypted on-device with AES-256-GCM (key derived from your passphrase via PBKDF2) before upload; the server stores ciphertext only. WebDAV credentials and your passphrase are stored on-device encrypted with Android Keystore (AES-256-GCM), never in plaintext.
- **Media link resolution & cover fetching**: when you add a media link and enable "Auto resolve link & fetch cover", the App accesses that service (e.g., NetEase Cloud Music, QQ Music, Spotify, Bilibili, Apple Music, YouTube) to expand short links and read the title and cover image. That server will see your IP address as with any browser visit, under its own privacy policy.
- **External links**: tapping links such as GitHub opens your browser, under the destination site's privacy policy.

The App does not access the network in any other situation.

## 4. Permissions

| Permission | Purpose |
| --- | --- |
| NFC | Reading/writing NFC tags and HCE card emulation |
| Camera | Offline QR/barcode scanning to fill card content; frames are processed on-device in real time, never saved or uploaded |
| Biometrics | App-lock unlock; verification is performed by the system, the App never receives or stores fingerprint or face data |
| Notifications | Emulation status and automation reminders |
| Foreground service | Keeping HCE emulation running in the background (when "allow background running" is on) |
| Vibration | Interaction feedback |
| Internet | WebDAV sync and cover fetching as described in Section 3 |

**Root (optional)**: Root UID emulation works only when you enable it and grant root access, modifying the system NFC configuration to emulate a chosen UID. If you never enable it, root is never involved. The App does not use root to access data unrelated to this feature.

## 5. Sensitive information

Information shown when reading bank or transit cards (such as card numbers or balances) is for that display only; it is not written to history or uploaded. Names, phone numbers, emails, Wi-Fi passwords, etc. that you put on cards stay on your device (or in your own encrypted WebDAV backup). Once written to an NFC tag, anyone who can read that tag may see its contents, so be careful with sensitive information.

## 6. Children's privacy

The App is not directed at children under 13 and does not knowingly collect children's personal information — in fact, it collects no one's personal information.

## 7. Security & Threat Model

- **Local card vault**: Card records are encrypted at rest in `cards_v1.enc` via Android Keystore (AES-256-GCM) with fail-closed writes (only first-time migration from legacy plaintext `cards_v1.json` preserves the legacy file on error to prevent card loss). Custom card background images, active HCE service cache (`active_hce_ndef` in app-private `SharedPreferences`), and WebView `localStorage` (UID automation rules, sticker asset tracking, masked read history) remain inside the App's private sandbox directory. App Lock (biometrics / device credential) guards the main screen, pinned shortcuts, widget start/trigger actions (masking card names while locked), Quick Settings tile (including system lockscreen `isLocked` protection), and HCE background notification (updated in-place to hide card names while locked); stopping active HCE requires no unlock, and you can enable "Stop HCE on lock" in Settings to prevent lockscreen contactless reads.
- **Credentials & backups**: WebDAV account credentials and passphrase are encrypted at rest with Android Keystore (AES-256-GCM). Exported `.nfcv` archives and WebDAV sync payloads are encrypted on-device with PBKDF2 + AES-256-GCM.
- **Risk boundaries**: No electronic storage is 100% secure; risks such as device loss, other privileged apps reading sandbox files on a rooted device, or leaked backup files/passwords are outside the App's control.

## 8. Changes

This policy may be updated as features change; updates will be posted here with a revised "Last updated" date. Material changes to data handling will be noted in release notes.

## 9. Contact

Developer: qianci
Feedback: https://github.com/qianci742624/NFCVault-Android/issues
