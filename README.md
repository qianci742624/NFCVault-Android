# NFCVault

一款 Android NFC 卡片管理工具：把 NFC 贴纸读进手机卡包，随时用 HCE 模拟刷出、写入其他实体贴纸，或在本机直接触发卡片内容。

当前正式版：**v1.2.2**（正式签名）

下载：[Releases](https://github.com/qianci742624/NFCVault-Android/releases)

## 功能

- **读取贴纸**：读取 UID 与 NDEF 内容（网址、文本、Wi-Fi、碰一碰链接等）存入卡包；仅在点击「开始读取」后拦截 NFC，其余时候碰贴纸走系统默认跳转
- **钱包式卡包**：标准卡片比例叠卡界面，7 种卡面材质，可上传自定义背景图，可隐藏卡片信息；长按卡片拖动排序
- **HCE 模拟**：以 NFC Forum Type 4 NDEF（AID `D2760000850101` / `D2760000850100`）模拟卡片内容，另一台手机贴上即可读取；模拟时关闭本机轮询（纯被读模式）避免双机射频冲突，界面显示 APDU 握手状态
- **写入实体贴纸**：把内容写进 NTAG213/215/216 等可写贴纸，空白贴纸自动格式化，支持容量校验、连续批量写入与一键清空
- **本机触发**：不贴卡，在自己手机上按卡片内容打开链接/应用（含支付宝碰一碰等深链）、拉起系统 Wi-Fi 连接确认、复制文本，模拟系统读到这张卡的反应
- **手动建卡**：网址、文本、Wi-Fi、纯 UID 等内容可手动创建
- **Root 修改静态 UID**（可选，需 Root）：扫描 `libnfc*.conf` 并通过 bind 挂载覆盖配置修改静态 UID（可选同步 SAK），重启 NFC 服务生效；不改写系统只读分区，点「还原」或重启手机即恢复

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

底栏三个页签：**卡包 / 读取 / 写入**。

- **轻点卡面**：展开沉浸式全屏模拟视图；再点卡片、点空白处或侧滑返回即取消模拟。模拟时保持 App 前台、手机亮屏解锁
- **轻点卡片右上角波纹图标**：不进全屏，直接快捷开启/关闭该卡模拟
- **长按卡片**：震动浮起后松手进入「编辑卡片」抽屉；按住不放上下拖动调整顺序
- **编辑抽屉**：修改名称、链接/文本/Wi-Fi 内容、UID、卡面材质与背景图，切换「隐藏卡片信息」，以及本机触发、写入实体贴纸、Root 模拟卡号、复制信息、删除
- **读取页**：点「开始读取」后贴卡，预览后保存到卡包，也可直接转入写入
- **写入页**：选定写入来源后贴紧可写贴纸保持约 1 秒，支持连续批量写入与清空贴纸
- **右上角「设置」**：外观模式、卡叠间距、隐私默认值、进入读取页自动读取、全屏常亮、触感震动、系统 NFC 设置入口，以及 Root UID 引擎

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

## 许可证

[MIT](LICENSE)
