# luci-app-zwrt-wizard

ZWRT 首次配置与 90 秒安全回滚向导（全架构 `PKGARCH:=all`，纯 `ucode + LuCI JS`，零常驻进程）。

## 核心特性
- **`baseclass` 全局浮窗架构**：不继承 `view`，通过 `L.require('zwrt-wizard.modal')` 加载不会清空 `#view`，可在任意页面通过 `⌘K` 或入口页安全唤起。
- **双轨安全提交（Track B → Track A）**：
  - **轨道 B（先提交）**：主机名、时区、root 密码、FM350 5G APN、LED 夜间熄灯、风扇温控模式，通过 `rpcd` 原子写入并重载。
  - **轨道 A（后提交）**：LAN IP/DHCP、WAN 上网方式、Wi-Fi SSID/密码，走 LuCI 原生 `ui.changes.apply(true)` **90 秒确认自动回滚机制**，改错不失联。
- **安全脱敏**：只读接口绝不回传 Wi-Fi / PPPoE / root 明文密码，密码栏留空即保持不变。
