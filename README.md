# NFCVault

一款 Android NFC 卡片管理工具：把 NFC 卡片读进手机卡包，随时用 HCE 模拟、写入实体贴纸，或在本机直接触发卡片内容。

当前正式版：**v1.0.0**（正式签名）

下载：[Releases](https://github.com/qianci742624/NFCVault-Android/releases)

## 功能

- **读卡录入**：贴卡自动读取 UID 与 NDEF 内容（网址、文本、Wi-Fi 等），存入卡包
- **钱包式卡包**：叠卡界面，点卡直接模拟，长按编辑
- **HCE 模拟**：以 NFC Forum Type 4 NDEF 方式模拟卡片内容，另一台手机贴上即可读取；模拟时关闭本机轮询（纯被读模式），首页显示 APDU 握手状态
- **写入实体贴纸**：把卡片内容写进 NTAG213/215/216 等可写 NFC 贴纸，空白贴纸可自动格式化
- **本机触发**：不贴卡，在自己手机上按卡片内容打开链接/应用、拉起 Wi-Fi 连接确认、复制文本，模拟系统读到这张卡的反应
- **卡面背景图**：从相册选图，自动按卡片比例裁剪存为卡面
- **手动建卡**：网址、文本、Wi-Fi 等内容可手动创建
- **Root 修改静态 UID**（可选，需 Root）：通过 bind 挂载覆盖 `libnfc` 配置修改静态 UID（可选同步 SAK），重启 NFC 服务生效，可还原；不直接改写只读分区

## 权限与隐私

- 仅申请两个权限：`NFC`、`VIBRATE`
- **无联网权限**，不上传任何数据
- 卡片数据与卡面图片只存在 App 私有目录
- Root 功能仅在用户主动使用时调用，只处理 `libnfc*.conf` 配置的挂载与还原

## 安装

- 系统要求：Android 8.0（API 26）及以上，手机需支持 NFC
- 从 [Releases](https://github.com/qianci742624/NFCVault-Android/releases) 下载正式签名 APK 安装
- 从 Debug 版换到正式版时包名与签名不同，需先卸载 Debug 版（会清除卡包数据，请先备份）

## 使用说明

1. **录入**：进入「录入」页自动开启扫卡，把卡片/贴纸贴到手机 NFC 区域即可保存
2. **模拟**：在卡包里点一张卡进入模拟，保持 App 在前台、手机亮屏解锁，另一台手机贴上读取
3. **写贴纸**：选择要写入的内容进入写入模式，贴紧可写贴纸保持约 1 秒
4. **本机触发**：在卡片上选择本机触发，按内容打开对应应用或连接 Wi-Fi
5. **Root UID**：在设置中按提示操作，修改后重启 NFC 服务；不需要时可还原配置

## 从源码构建

环境：JDK 17、Gradle 8.7、Android SDK 35

```bash
gradle assembleDebug assembleRelease --no-daemon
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
