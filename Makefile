# SPDX-License-Identifier: MIT
# luci-app-zwrt-wizard —— ZWRT 首次配置与 90 秒安全回滚向导
#
# 全架构自包含包（PKGARCH:=all，纯 ucode + LuCI JS，零常驻进程）：
# 采用 baseclass 全局浮窗架构（不清空 #view），双轨安全提交：
# 轨道 B（系统/密码/5G/LED/风扇）先走 rpcd 落盘，轨道 A（LAN/WAN/Wi-Fi/DHCP）
# 走 LuCI 原生 90 秒确认自动回滚，改错管理地址或无线密码绝不失联。

include $(TOPDIR)/rules.mk

PKG_NAME:=luci-app-zwrt-wizard
PKG_VERSION:=1.1.0
PKG_RELEASE:=1

PKG_LICENSE:=MIT
PKG_LICENSE_FILES:=LICENSE
PKG_MAINTAINER:=AA9skillz-BN

include $(INCLUDE_DIR)/package.mk

define Package/$(PKG_NAME)
  SECTION:=luci
  CATEGORY:=LuCI
  SUBMENU:=3. Applications
  TITLE:=ZWRT 首次配置与安全回滚向导
  DEPENDS:=+luci-base +rpcd-mod-ucode
  PKGARCH:=all
endef

define Package/$(PKG_NAME)/description
  ZWRT 全架构首次配置向导：基于 baseclass 模态弹窗（不破坏当前视图），
  支持 6 步快速向导与双轨安全提交（轨道 B 安全项先提交、轨道 A 网络/无线走 LuCI 90 秒自动回滚）。
endef

define Build/Prepare
	mkdir -p $(PKG_BUILD_DIR)
endef

define Build/Compile
endef

define Package/$(PKG_NAME)/conffiles
/etc/config/zwrt_wizard
endef

define Package/$(PKG_NAME)/install
	$(INSTALL_DIR) $(1)/www/luci-static/resources/zwrt-wizard
	$(INSTALL_DATA) ./htdocs/luci-static/resources/zwrt-wizard/modal.js \
		$(1)/www/luci-static/resources/zwrt-wizard/modal.js
	$(INSTALL_DATA) ./htdocs/luci-static/resources/zwrt-wizard/wizard.css \
		$(1)/www/luci-static/resources/zwrt-wizard/wizard.css

	$(INSTALL_DIR) $(1)/www/luci-static/resources/view/zwrt-wizard
	$(INSTALL_DATA) ./htdocs/luci-static/resources/view/zwrt-wizard/launcher.js \
		$(1)/www/luci-static/resources/view/zwrt-wizard/launcher.js

	$(INSTALL_DIR) $(1)/usr/share/luci/menu.d
	$(INSTALL_DATA) ./root/usr/share/luci/menu.d/luci-app-zwrt-wizard.json \
		$(1)/usr/share/luci/menu.d/luci-app-zwrt-wizard.json

	$(INSTALL_DIR) $(1)/usr/share/rpcd/acl.d
	$(INSTALL_DATA) ./root/usr/share/rpcd/acl.d/luci-app-zwrt-wizard.json \
		$(1)/usr/share/rpcd/acl.d/luci-app-zwrt-wizard.json

	$(INSTALL_DIR) $(1)/usr/share/rpcd/ucode
	$(INSTALL_DATA) ./root/usr/share/rpcd/ucode/zwrt-wizard.uc \
		$(1)/usr/share/rpcd/ucode/zwrt-wizard.uc

	$(INSTALL_DIR) $(1)/etc/config
	$(INSTALL_CONF) ./root/etc/config/zwrt_wizard \
		$(1)/etc/config/zwrt_wizard

	$(INSTALL_DIR) $(1)/lib/upgrade/keep.d
	$(INSTALL_DATA) ./root/lib/upgrade/keep.d/luci-app-zwrt-wizard \
		$(1)/lib/upgrade/keep.d/luci-app-zwrt-wizard
endef

define Package/$(PKG_NAME)/postinst
#!/bin/sh
[ -n "$${IPKG_INSTROOT}" ] && exit 0
rm -f /tmp/luci-indexcache* 2>/dev/null
rm -rf /tmp/luci-modulecache/* 2>/dev/null
/etc/init.d/rpcd reload >/dev/null 2>&1 || true
exit 0
endef

$(eval $(call BuildPackage,$(PKG_NAME)))
