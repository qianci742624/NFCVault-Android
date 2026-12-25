# NFC 卡包（NFCVault）构建与红米 HyperOS 使用说明

## 功能特性
1. **HCE 内容模拟（免 Root）：** 完整实现 NFC Forum Type 4 标签（AID `D2760000850101`），支持克隆实体贴纸的原始 NDEF 数据，或手动创建网址、文本、Wi-Fi 配网贴纸，其他手机贴近即可直接识别。
2. **Root 静态 UID 模拟（适配红米 / 小米 HyperOS NXP 芯片）：**
   - 自动扫描 `/odm/etc`、`/vendor/etc` 中的 `libnfc*.conf` 并定位包含 `NXP_CORE_CONF` 的活动配置文件。
   - 使用非破坏性 `mount --bind` + SELinux 上下文同步（`chcon --reference`），绝不改写系统只读分区，点「还原系统默认 UID」或重启手机即可彻底恢复。
   - 支持可选同步写入 `LA_SEL_INFO`（SAK）。

## 编译 APK
- **GitHub Actions：** 将 `NFCVault-Android` 目录内的全部文件（含 `.github`）推送到仓库根目录，等待约 2 分钟在 **Actions → Artifacts** 下载 `NFCVault-Debug-APK`（配置 4 个 Secrets 后自动产出正式签名的 Release APK）。
- **Android Studio：** 打开 `NFCVault-Android`，等待 Gradle 同步完成后点击 **Build → Build APK(s)**。
