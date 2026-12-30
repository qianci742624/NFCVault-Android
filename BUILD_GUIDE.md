# NFCVault X 构建与 HyperOS / ColorOS 使用说明

## 功能特性
1. **HCE 内容模拟（免 Root）：** 完整实现 NFC Forum Type 4 标签（AID `D2760000850101` / `D2760000850100`），支持克隆实体贴纸的原始 NDEF 数据，或手动创建网址、文本、Wi-Fi 配网贴纸，其他手机贴近即可直接识别。
2. **Root 静态 UID 模拟（适配红米 / 小米 HyperOS NXP 芯片）：**
   - 自动扫描 `/odm/etc`、`/vendor/etc` 中的 `libnfc*.conf` 并定位包含 `NXP_CORE_CONF` 的活动配置文件。
   - 使用非破坏性 `mount --bind` + SELinux 上下文同步（`chcon --reference`），绝不改写系统只读分区，点「还原系统默认 UID」或重启手机即可彻底恢复。
   - 支持可选同步写入 `LA_SEL_INFO`（SAK）。

## 编译 APK
- **命令行构建与测试：** 在仓库根目录运行 `node --test tests/stability_refactor.test.mjs` 与 `./gradlew testDebugUnitTest assembleDebug assembleRelease --no-daemon`。
- **GitHub Actions：** 将源码目录内的全部文件（含 `.github`）推送到仓库根目录，Actions 自动执行单元测试并产出 APK（配置 4 个签名 Secrets 后自动产出正式签名的 Release APK）。
- **Android Studio：** 打开项目根目录，等待 Gradle 同步完成后点击 **Build → Build APK(s)**。
