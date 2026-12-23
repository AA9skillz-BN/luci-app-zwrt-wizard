'use strict';
'require baseclass';
'require uci';
'require rpc';
'require ui';

/*
 * ZWRT Quick Setup Wizard (baseclass modal — never clears #view)
 * Dual-track commit:
 *   Track B -> rpcd luci.zwrt_wizard.apply_safe (hostname/timezone/password/5G/LED/fan)
 *   Track A -> uci.set + ui.changes.apply(true) (network/wireless/dhcp, 90s auto-rollback)
 * SPDX-License-Identifier: MIT
 */

var callStatus = rpc.declare({
	object: 'luci.zwrt_wizard',
	method: 'status',
	expect: {}
});

var callApplySafe = rpc.declare({
	object: 'luci.zwrt_wizard',
	method: 'apply_safe',
	params: [ 'payload' ],
	expect: {}
});

var callMarkDone = rpc.declare({
	object: 'luci.zwrt_wizard',
	method: 'mark_done',
	params: [ 'completed', 'auto_prompt' ],
	expect: {}
});

var STEPS = [
	{ id: 'welcome', title: '欢迎使用 ZWRT', nav: '欢迎' },
	{ id: 'system',  title: '系统与密码',    nav: '系统' },
	{ id: 'uplink',  title: '上网与 5G 蜂窝', nav: '上网' },
	{ id: 'wifi',    title: '无线网络设置',  nav: '无线' },
	{ id: 'lan',     title: '局域网与硬件',  nav: '局域网' },
	{ id: 'confirm', title: '确认并安全应用', nav: '确认' }
];

var TIMEZONES = [
	{ zonename: 'Asia/Shanghai', timezone: 'CST-8', label: '中国标准时间 (Asia/Shanghai, CST-8)' },
	{ zonename: 'Asia/Hong_Kong', timezone: 'HKT-8', label: '香港时间 (Asia/Hong_Kong, HKT-8)' },
	{ zonename: 'Asia/Tokyo', timezone: 'JST-9', label: '东京时间 (Asia/Tokyo, JST-9)' },
	{ zonename: 'Asia/Singapore', timezone: 'SGT-8', label: '新加坡时间 (Asia/Singapore, SGT-8)' },
	{ zonename: 'UTC', timezone: 'UTC', label: '协调世界时 (UTC)' }
];

function validIpv4(ip) {
	var parts = String(ip || '').trim().split('.');
	if (parts.length !== 4) return false;
	for (var i = 0; i < 4; i++) {
		if (!/^\d+$/.test(parts[i])) return false;
		var n = Number(parts[i]);
		if (n < 0 || n > 255) return false;
	}
	return true;
}

function escHtml(s) {
	return String(s == null ? '' : s)
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

function clipText(str, maxUnits) {
	var s = String(str == null ? '' : str);
	var units = 0;
	var out = '';
	for (var i = 0; i < s.length; i++) {
		var w = s.charCodeAt(i) > 0x7f ? 1.85 : 1;
		if (units + w > maxUnits) return out + '…';
		units += w;
		out += s.charAt(i);
	}
	return out;
}

function buildStepRailSvg(stepIdx, totalSteps) {
	var total = Math.max(2, Number(totalSteps || 6) || 6);
	var cur = Math.max(0, Math.min(total - 1, Number(stepIdx || 0) || 0));
	var W = 660;
	var cellW = W / total;
	var y = 14;
	var r = 9.5;
	var lines = '';
	var nodes = '';
	for (var i = 0; i < total; i++) {
		var cx = cellW * (i + 0.5);
		if (i < total - 1) {
			var nx = cellW * (i + 1.5);
			var lCls = i < cur ? 'zwz-rail-line is-done' : 'zwz-rail-line';
			lines += '<line x1="' + (cx + r + 2).toFixed(1) + '" y1="' + y + '" x2="' + (nx - r - 2).toFixed(1) + '" y2="' + y + '" class="' + lCls + '"/>';
		}
		var nCls = i < cur ? 'is-done' : (i === cur ? 'is-cur' : 'is-todo');
		var halo = i === cur ? '<circle cx="' + cx.toFixed(1) + '" cy="' + y + '" r="' + (r + 3.5).toFixed(1) + '" class="zwz-rail-halo"/>' : '';
		var glyph = i < cur ? '✓' : String(i + 1);
		nodes += '<g class="zwz-rail-node ' + nCls + '">' + halo +
			'<circle cx="' + cx.toFixed(1) + '" cy="' + y + '" r="' + r + '" class="zwz-rail-dot"/>' +
			'<text x="' + cx.toFixed(1) + '" y="' + (y + 3.5) + '" text-anchor="middle" class="zwz-rail-glyph">' + escHtml(glyph) + '</text>' +
			'</g>';
	}
	return '<svg class="zwz-rail-svg" viewBox="0 0 660 28" aria-hidden="true">' + lines + nodes + '</svg>';
}

function computeTopologyModel(orig, draft) {
	var o = (orig && typeof orig === 'object') ? orig : {};
	var sysO = o.system || {};
	var lanO = o.lan || {};
	var wanO = o.wan || {};
	var cap = o.capabilities || {};
	var modO = o.modem || {};
	var ledO = o.led || {};
	var fanO = o.fan || {};
	var wifiO = Array.isArray(o.wifi) ? o.wifi : [];
	var d = (draft && typeof draft === 'object') ? draft : null;

	var wanProto = String((d ? d.wan_proto : wanO.proto) || 'dhcp').toLowerCase();
	var wanUser = d ? String(d.wan_user || '') : String(wanO.username || '');
	var wanIp = d ? String(d.wan_ip || '') : String(wanO.ipaddr || '');
	var wanChanged = !!(d && (
		d.wan_proto !== wanO.proto ||
		(d.wan_proto === 'pppoe' && (d.wan_user !== wanO.username || !!d.wan_pass)) ||
		(d.wan_proto === 'static' && (d.wan_ip !== wanO.ipaddr || d.wan_mask !== wanO.netmask || d.wan_gw !== wanO.gateway))
	));
	var wanSub = wanProto === 'static'
		? (wanIp || '待填静态 IP')
		: (wanProto === 'pppoe' ? (wanUser ? ('账号 ' + clipText(wanUser, 12)) : 'PPPoE 拨号') : '自动获取 IP');

	var uplinks = [
		{ id: 'wan', label: '有线 WAN · ' + wanProto.toUpperCase(), sub: wanSub, changed: wanChanged }
	];

	if (cap.modem) {
		var autoApn = d ? !!d.modem_auto_apn : (modO.auto_apn !== false);
		var apn = d ? String(d.modem_apn || '') : String(modO.apn || '');
		var modChanged = !!(d && (autoApn !== !!modO.auto_apn || apn !== String(modO.apn || '')));
		uplinks.push({
			id: 'modem',
			label: '5G FM350 蜂窝',
			sub: autoApn ? '自动识别 APN' : ('APN: ' + (apn || '默认')),
			changed: modChanged
		});
	}

	var hostname = String((d ? d.hostname : sysO.hostname) || 'ZWRT');
	var lanIp = (d && d.lan_ip != null) ? String(d.lan_ip) : String(lanO.ipaddr || '192.168.1.1');
	var lanMask = (d && d.lan_mask != null) ? String(d.lan_mask) : String(lanO.netmask || '255.255.255.0');
	var lanIpValid = validIpv4(lanIp);
	var dhcpEnabled = d ? !!d.lan_dhcp : (lanO.dhcp_enabled !== false);
	var lanChanged = !!(d && (lanIp !== lanO.ipaddr || lanMask !== lanO.netmask || dhcpEnabled !== (lanO.dhcp_enabled !== false)));

	var fanMode = d ? String(d.fan_mode || 'auto') : String(fanO.mode || 'auto');
	var ledEn = d ? !!d.led_enabled : !!ledO.enabled;
	var ledSt = d ? String(d.led_start || '23:00') : String(ledO.start_time || '23:00');
	var ledEd = d ? String(d.led_end || '07:00') : String(ledO.end_time || '07:00');

	var hwTags = [];
	if (cap.fan) hwTags.push('风扇 ' + fanMode);
	if (cap.led) hwTags.push(ledEn ? ('熄灯 ' + ledSt + '-' + ledEd) : 'LED 常亮');

	var routerChanged = !!(d && (
		hostname !== (sysO.hostname || 'ZWRT') ||
		d.zonename !== sysO.zonename ||
		d.timezone !== sysO.timezone ||
		!!d.password ||
		lanChanged ||
		(cap.fan && fanMode !== (fanO.mode || 'auto')) ||
		(cap.led && (ledEn !== !!ledO.enabled || ledSt !== (ledO.start_time || '23:00') || ledEd !== (ledO.end_time || '07:00')))
	));

	var downlinks = [
		{
			id: 'lan',
			kind: 'lan',
			label: '有线 LAN 子网',
			sub: (lanIpValid ? lanIp : '⚠ IP 格式待完善') + (dhcpEnabled ? ' · DHCP 开' : ' · DHCP 关'),
			disabled: false,
			hidden: false,
			keyChanged: false,
			invalid: !lanIpValid,
			changed: lanChanged
		}
	];

	var wifiSrc = d && Array.isArray(d.wifi) ? d.wifi : wifiO;
	var shownWifi = Math.min(3, wifiSrc.length);
	for (var i = 0; i < shownWifi; i++) {
		var w = wifiSrc[i] || {};
		var ow = wifiO[i] || {};
		var keyChg = !!(d && w.new_key);
		var wChg = !!(d && (w.ssid !== ow.ssid || keyChg || !!w.hidden !== !!ow.hidden || !!w.disabled !== !!ow.disabled));
		var tags = [];
		if (w.disabled) tags.push('已停用');
		else {
			if (w.hidden) tags.push('隐藏');
			if (keyChg) tags.push('已设新密');
		}
		downlinks.push({
			id: 'wifi_' + i,
			kind: 'wifi',
			label: String(w.band || w.device || 'Wi-Fi') + ' · ' + String(w.ssid || '未命名'),
			sub: tags.length ? tags.join(' · ') : '正常广播',
			disabled: !!w.disabled,
			hidden: !!w.hidden,
			keyChanged: keyChg,
			invalid: false,
			changed: wChg
		});
	}
	if (wifiSrc.length > 3) {
		var extraCnt = wifiSrc.length - 3;
		var extraChg = false;
		for (var j = 3; j < wifiSrc.length; j++) {
			var ew = wifiSrc[j] || {};
			var eow = wifiO[j] || {};
			if (d && (ew.ssid !== eow.ssid || !!ew.new_key || !!ew.hidden !== !!eow.hidden || !!ew.disabled !== !!eow.disabled))
				extraChg = true;
		}
		downlinks.push({
			id: 'wifi_more',
			kind: 'wifi_more',
			label: '+' + extraCnt + ' 个无线接口',
			sub: '其余频段已折叠预览',
			disabled: false,
			hidden: false,
			keyChanged: false,
			invalid: false,
			changed: extraChg
		});
	}

	return {
		uplinks: uplinks,
		router: {
			hostname: hostname,
			model: String(sysO.model || 'ZWRT Router'),
			lanIp: lanIp,
			lanMask: lanMask,
			lanIpValid: lanIpValid,
			dhcpEnabled: dhcpEnabled,
			hwTags: hwTags,
			changed: routerChanged
		},
		downlinks: downlinks
	};
}

function renderTopologySvg(model) {
	var m = model || computeTopologyModel({}, null);
	var maxSide = Math.max(m.uplinks.length, m.downlinks.length, 1);
	var H = Math.max(152, 18 + maxSide * 44);
	var cy = H / 2;
	var rBoxH = 88;
	var rBoxY = cy - rBoxH / 2;
	var paths = '';
	var nodes = '';

	function stackY(count, idx, boxH) {
		var gap = 10;
		var totalH = count * boxH + Math.max(0, count - 1) * gap;
		var top = (H - totalH) / 2;
		return top + idx * (boxH + gap);
	}

	// Uplinks (Left column: x=10, w=174)
	var upBoxH = 38;
	for (var i = 0; i < m.uplinks.length; i++) {
		var u = m.uplinks[i];
		var uy = stackY(m.uplinks.length, i, upBoxH);
		var uMidY = uy + upBoxH / 2;
		paths += '<path d="M 184 ' + uMidY.toFixed(1) + ' C 212 ' + uMidY.toFixed(1) + ', 212 ' + cy.toFixed(1) + ', 240 ' + cy.toFixed(1) +
			'" class="zwz-topo-link' + (u.changed ? ' is-chg' : '') + '"/>';
		nodes += '<g class="zwz-topo-node' + (u.changed ? ' is-chg' : '') + '">' +
			'<rect x="10" y="' + uy.toFixed(1) + '" width="174" height="' + upBoxH + '" rx="9" class="zwz-topo-box"/>' +
			'<svg x="18" y="' + (uy + 3).toFixed(1) + '" width="158" height="' + (upBoxH - 6) + '" overflow="hidden">' +
				'<text x="0" y="13" class="zwz-topo-t">' + escHtml(clipText(u.label, u.changed ? 13 : 18)) + '</text>' +
				'<text x="0" y="27" class="zwz-topo-s">' + escHtml(clipText(u.sub, 20)) + '</text>' +
			'</svg>' +
			(u.changed ? '<text x="178" y="' + (uy + 13).toFixed(1) + '" text-anchor="end" class="zwz-topo-chg">待变更</text>' : '') +
			'</g>';
	}

	// Center Router Core (x=240, w=200)
	var rt = m.router;
	var hwStr = rt.hwTags.length ? rt.hwTags.join(' · ') : rt.model;
	var rtIpStr = rt.lanIpValid ? ('管理 ' + rt.lanIp) : ('⚠ ' + (rt.lanIp || '未填管理 IP'));
	nodes += '<g class="zwz-topo-node is-core' + (rt.changed ? ' is-chg' : '') + (!rt.lanIpValid ? ' is-warn' : '') + '">' +
		'<rect x="240" y="' + rBoxY.toFixed(1) + '" width="200" height="' + rBoxH + '" rx="12" class="zwz-topo-box is-core"/>' +
		'<svg x="250" y="' + (rBoxY + 8).toFixed(1) + '" width="180" height="' + (rBoxH - 16) + '" overflow="hidden">' +
			'<text x="90" y="15" text-anchor="middle" class="zwz-topo-core-h">' + escHtml(clipText(rt.hostname, 16)) + '</text>' +
			'<text x="90" y="34" text-anchor="middle" class="zwz-topo-core-ip' + (!rt.lanIpValid ? ' is-warn' : '') + '">' + escHtml(clipText(rtIpStr, 22)) + '</text>' +
			'<text x="90" y="52" text-anchor="middle" class="zwz-topo-s">' + escHtml(clipText(hwStr, 22)) + '</text>' +
			'<text x="90" y="67" text-anchor="middle" class="zwz-topo-s">' + escHtml(rt.changed ? '● 含待应用变更' : 'ZWRT 路由核心') + '</text>' +
		'</svg>' +
		'</g>';

	// Downlinks (Right column: x=496, w=174)
	var dnBoxH = m.downlinks.length >= 4 ? 34 : 38;
	for (var j = 0; j < m.downlinks.length; j++) {
		var dn = m.downlinks[j];
		var dy = stackY(m.downlinks.length, j, dnBoxH);
		var dMidY = dy + dnBoxH / 2;
		var dCls = (dn.disabled ? ' is-off' : '') + (dn.changed ? ' is-chg' : '') + (dn.invalid ? ' is-warn' : '');
		paths += '<path d="M 440 ' + cy.toFixed(1) + ' C 468 ' + cy.toFixed(1) + ', 468 ' + dMidY.toFixed(1) + ', 496 ' + dMidY.toFixed(1) +
			'" class="zwz-topo-link' + dCls + '"/>';
		nodes += '<g class="zwz-topo-node' + dCls + '">' +
			'<rect x="496" y="' + dy.toFixed(1) + '" width="174" height="' + dnBoxH + '" rx="9" class="zwz-topo-box"/>' +
			'<svg x="504" y="' + (dy + 2).toFixed(1) + '" width="158" height="' + (dnBoxH - 4) + '" overflow="hidden">' +
				'<text x="0" y="13" class="zwz-topo-t">' + escHtml(clipText(dn.label, dn.changed ? 13 : 18)) + '</text>' +
				'<text x="0" y="' + (dnBoxH >= 38 ? 27 : 25) + '" class="zwz-topo-s' + (dn.invalid ? ' is-warn' : '') + '">' + escHtml(clipText(dn.sub, 20)) + '</text>' +
			'</svg>' +
			(dn.changed ? '<text x="664" y="' + (dy + 13).toFixed(1) + '" text-anchor="end" class="zwz-topo-chg">待变更</text>' : '') +
			'</g>';
	}

	var aria = '路由器实时网络拓扑预览：主机 ' + rt.hostname + '，管理地址 ' + rt.lanIp;
	return '<svg class="zwz-topo-svg" viewBox="0 0 680 ' + H + '" role="img" aria-label="' + escHtml(aria) + '">' +
		paths + nodes + '</svg>';
}

function ensureStyle() {
	if (typeof document === 'undefined' || document.getElementById('zwrt-wizard-css'))
		return;
	var link = document.createElement('link');
	link.id = 'zwrt-wizard-css';
	link.rel = 'stylesheet';
	link.href = L.resource('zwrt-wizard/wizard.css') + '?v=1.1.0';
	document.head.appendChild(link);
}

function buildPlan(orig, draft) {
	var trackB = [];
	var trackA = [];
	var safePayload = { mark_done: true };
	var netOps = [];

	if (draft.hostname && draft.hostname !== orig.system.hostname) {
		trackB.push('主机名：' + orig.system.hostname + ' → ' + draft.hostname);
		safePayload.hostname = draft.hostname;
	}
	if (draft.zonename !== orig.system.zonename || draft.timezone !== orig.system.timezone) {
		trackB.push('时区：' + draft.zonename + ' (' + draft.timezone + ')');
		safePayload.hostname = safePayload.hostname || draft.hostname || orig.system.hostname;
		safePayload.zonename = draft.zonename;
		safePayload.timezone = draft.timezone;
	}
	if (draft.password) {
		trackB.push('更新管理员 root 登录密码');
		safePayload.password = draft.password;
	}
	if (orig.capabilities.modem && (draft.modem_auto_apn !== orig.modem.auto_apn || draft.modem_apn !== orig.modem.apn)) {
		trackB.push('5G APN：' + (draft.modem_auto_apn ? '自动识别' : (draft.modem_apn || '默认')));
		safePayload.modem = { auto_apn: !!draft.modem_auto_apn, apn: draft.modem_apn || '' };
	}
	if (orig.capabilities.led && (draft.led_enabled !== orig.led.enabled || draft.led_start !== orig.led.start_time || draft.led_end !== orig.led.end_time)) {
		trackB.push('夜间熄灯：' + (draft.led_enabled ? (draft.led_start + ' – ' + draft.led_end) : '关闭定时'));
		safePayload.led = { enabled: !!draft.led_enabled, start_time: draft.led_start, end_time: draft.led_end };
	}
	if (orig.capabilities.fan && draft.fan_mode !== orig.fan.mode) {
		trackB.push('风扇模式：' + draft.fan_mode);
		safePayload.fan = { mode: draft.fan_mode };
	}

	if (draft.wan_proto !== orig.wan.proto ||
		(draft.wan_proto === 'pppoe' && (draft.wan_user !== orig.wan.username || draft.wan_pass)) ||
		(draft.wan_proto === 'static' && (draft.wan_ip !== orig.wan.ipaddr || draft.wan_mask !== orig.wan.netmask || draft.wan_gw !== orig.wan.gateway))) {
		trackA.push('WAN 上网方式：' + draft.wan_proto.toUpperCase());
		netOps.push({ cfg: 'network', sec: 'wan', opt: 'proto', val: draft.wan_proto });
		if (draft.wan_proto === 'pppoe') {
			netOps.push({ cfg: 'network', sec: 'wan', opt: 'username', val: draft.wan_user });
			if (draft.wan_pass)
				netOps.push({ cfg: 'network', sec: 'wan', opt: 'password', val: draft.wan_pass });
		} else if (draft.wan_proto === 'static') {
			netOps.push({ cfg: 'network', sec: 'wan', opt: 'ipaddr', val: draft.wan_ip });
			netOps.push({ cfg: 'network', sec: 'wan', opt: 'netmask', val: draft.wan_mask });
			if (draft.wan_gw)
				netOps.push({ cfg: 'network', sec: 'wan', opt: 'gateway', val: draft.wan_gw });
		}
	}

	for (var i = 0; i < draft.wifi.length; i++) {
		var w = draft.wifi[i];
		var ow = orig.wifi[i];
		if (!ow) continue;
		var changed = [];
		if (w.ssid !== ow.ssid) {
			changed.push('SSID=' + w.ssid);
			netOps.push({ cfg: 'wireless', sec: w.section, opt: 'ssid', val: w.ssid });
		}
		if (w.new_key) {
			changed.push('已更新密码');
			netOps.push({ cfg: 'wireless', sec: w.section, opt: 'key', val: w.new_key });
			if (!ow.encryption || ow.encryption === 'none')
				netOps.push({ cfg: 'wireless', sec: w.section, opt: 'encryption', val: 'sae-mixed' });
		}
		if (w.hidden !== ow.hidden) {
			changed.push(w.hidden ? '隐藏广播' : '显示广播');
			netOps.push({ cfg: 'wireless', sec: w.section, opt: 'hidden', val: w.hidden ? '1' : '0' });
		}
		if (w.disabled !== ow.disabled) {
			changed.push(w.disabled ? '停用' : '启用');
			netOps.push({ cfg: 'wireless', sec: w.section, opt: 'disabled', val: w.disabled ? '1' : '0' });
		}
		if (changed.length)
			trackA.push('无线 ' + w.band + '：' + changed.join(' / '));
	}

	if (draft.lan_ip !== orig.lan.ipaddr || draft.lan_mask !== orig.lan.netmask) {
		trackA.push('LAN 地址：' + draft.lan_ip + ' / ' + draft.lan_mask);
		netOps.push({ cfg: 'network', sec: 'lan', opt: 'ipaddr', val: draft.lan_ip });
		netOps.push({ cfg: 'network', sec: 'lan', opt: 'netmask', val: draft.lan_mask });
	}
	if (draft.lan_dhcp !== orig.lan.dhcp_enabled) {
		trackA.push('LAN DHCP 服务：' + (draft.lan_dhcp ? '开启' : '关闭'));
		netOps.push({ cfg: 'dhcp', sec: 'lan', opt: 'ignore', val: draft.lan_dhcp ? '0' : '1' });
	}

	return {
		trackB: trackB,
		trackA: trackA,
		safePayload: safePayload,
		netOps: netOps
	};
}

var instance = baseclass.extend({
	_root: null,
	_onKey: null,
	_busy: false,

	buildPlan: buildPlan,
	escHtml: escHtml,
	buildStepRailSvg: buildStepRailSvg,
	computeTopologyModel: computeTopologyModel,
	renderTopologySvg: renderTopologySvg,

	close: function() {
		if (this._onKey) {
			document.removeEventListener('keydown', this._onKey);
			this._onKey = null;
		}
		if (this._root && this._root.parentNode)
			this._root.parentNode.removeChild(this._root);
		this._root = null;
		this._busy = false;
	},

	open: function(opts) {
		var self = this;
		opts = opts || {};
		ensureStyle();
		this.close();

		return callStatus().then(function(st) {
			if (!st || !st.ok) {
				if (window.zwToast) window.zwToast('无法读取向导初始状态', 'error');
				return;
			}
			self._mount(st, opts);
		}).catch(function() {
			if (window.zwToast) window.zwToast('向导 RPC 连接失败', 'error');
		});
	},

	_mount: function(orig, opts) {
		var self = this;
		var stepIdx = 0;
		var draft = {
			hostname: orig.system.hostname || 'ZWRT',
			zonename: orig.system.zonename || 'Asia/Shanghai',
			timezone: orig.system.timezone || 'CST-8',
			password: '',
			password2: '',
			wan_proto: orig.wan.proto || 'dhcp',
			wan_user: orig.wan.username || '',
			wan_pass: '',
			wan_ip: orig.wan.ipaddr || '',
			wan_mask: orig.wan.netmask || '255.255.255.0',
			wan_gw: orig.wan.gateway || '',
			modem_auto_apn: orig.modem ? !!orig.modem.auto_apn : true,
			modem_apn: (orig.modem && orig.modem.apn) || '',
			unified_wifi_key: '',
			wifi: (orig.wifi || []).map(function(w) {
				return {
					section: w.section,
					device: w.device,
					band: w.band,
					ssid: w.ssid,
					has_key: !!w.has_key,
					new_key: '',
					hidden: !!w.hidden,
					disabled: !!w.disabled
				};
			}),
			lan_ip: orig.lan.ipaddr || '192.168.1.1',
			lan_mask: orig.lan.netmask || '255.255.255.0',
			lan_dhcp: orig.lan.dhcp_enabled !== false,
			led_enabled: !!(orig.led && orig.led.enabled),
			led_start: (orig.led && orig.led.start_time) || '23:00',
			led_end: (orig.led && orig.led.end_time) || '07:00',
			fan_mode: (orig.fan && orig.fan.mode) || 'auto'
		};

		var backdrop = E('div', { 'class': 'zwz-backdrop', 'role': 'dialog', 'aria-modal': 'true', 'aria-label': 'ZWRT 快速设置向导' });
		var shell = E('div', { 'class': 'zwz-shell' });
		var rail = E('nav', { 'class': 'zwz-rail', 'aria-label': '向导步骤' });
		var body = E('div', { 'class': 'zwz-body' });
		var topoOpen = true;
		var topoSvgHost = E('div', { 'class': 'zwz-topo-host', 'data-zwz': 'topo-host' });
		var topoTogBtn = E('button', {
			'type': 'button',
			'class': 'zwz-topo-tog',
			'click': function() {
				topoOpen = !topoOpen;
				topoSvgHost.style.display = topoOpen ? '' : 'none';
				topoTogBtn.textContent = topoOpen ? '收起拓扑' : '展开拓扑';
			}
		}, '收起拓扑');
		var topoWrap = E('section', { 'class': 'zwz-topo-card' }, [
			E('div', { 'class': 'zwz-topo-bar' }, [
				E('strong', {}, '实时网络拓扑预览'),
				E('span', { 'class': 'zwz-topo-hint' }, '随输入即时联动 · 不暴露密码'),
				topoTogBtn
			]),
			topoSvgHost
		]);
		var stepBody = E('div', { 'class': 'zwz-step-body' });
		body.appendChild(topoWrap);
		body.appendChild(stepBody);
		var errEl = E('div', { 'class': 'zwz-err', 'hidden': 'hidden' }, '');
		var foot = E('div', { 'class': 'zwz-foot' });

		function refreshTopo() {
			topoSvgHost.innerHTML = renderTopologySvg(computeTopologyModel(orig, draft));
		}

		var header = E('div', { 'class': 'zwz-head' }, [
			E('div', { 'class': 'zwz-brand' }, [
				E('span', { 'class': 'zwz-badge' }, 'ZWRT WIZARD'),
				E('h3', { 'class': 'zwz-title', 'data-zwz': 'title' }, STEPS[0].title)
			]),
			E('button', {
				'type': 'button',
				'class': 'zwz-close',
				'aria-label': '关闭向导',
				'click': function() { if (!self._busy) self.close(); }
			}, '✕')
		]);

		shell.appendChild(header);
		shell.appendChild(rail);
		shell.appendChild(body);
		shell.appendChild(errEl);
		shell.appendChild(foot);
		backdrop.appendChild(shell);
		document.body.appendChild(backdrop);
		this._root = backdrop;

		this._onKey = function(ev) {
			if (ev.key === 'Escape' && !self._busy)
				self.close();
		};
		document.addEventListener('keydown', this._onKey);

		function setError(msg) {
			if (!msg) {
				errEl.textContent = '';
				errEl.hidden = true;
			} else {
				errEl.textContent = msg;
				errEl.hidden = false;
			}
		}

		function validateStep(idx) {
			var id = STEPS[idx].id;
			if (id === 'system') {
				if (!draft.hostname || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(draft.hostname))
					return '主机名仅支持字母、数字、点、横杠或下划线（1–63 字符）';
				if (draft.password && draft.password !== draft.password2)
					return '两次输入的管理员密码不一致';
				if (draft.password && draft.password.length < 6)
					return '为保障安全，新管理员密码至少 6 位（留空则不修改）';
			} else if (id === 'uplink') {
				if (draft.wan_proto === 'static') {
					if (!validIpv4(draft.wan_ip) || !validIpv4(draft.wan_mask))
						return '静态 IP 模式下请填写合法的 IPv4 地址和子网掩码';
					if (draft.wan_gw && !validIpv4(draft.wan_gw))
						return '静态网关 IPv4 格式不正确';
				}
			} else if (id === 'wifi') {
				for (var i = 0; i < draft.wifi.length; i++) {
					var w = draft.wifi[i];
					if (!w.ssid || w.ssid.length > 32)
						return w.band + ' 的 Wi-Fi 名称长度需为 1–32 字符';
					if (w.new_key && (w.new_key.length < 8 || w.new_key.length > 63))
						return w.band + ' 的新无线密码长度需为 8–63 位';
				}
			} else if (id === 'lan') {
				if (!validIpv4(draft.lan_ip) || !validIpv4(draft.lan_mask))
					return '请填写合法的 LAN IPv4 地址与子网掩码';
			}
			return null;
		}

		function renderRail() {
			rail.innerHTML = '';
			var svgRow = E('div', { 'class': 'zwz-rail-svg-desk' });
			svgRow.innerHTML = buildStepRailSvg(stepIdx, STEPS.length);
			var pct = Math.round(((stepIdx + 1) / STEPS.length) * 100);
			var mobProg = E('div', { 'class': 'zwz-rail-prog', 'aria-hidden': 'true' }, [
				E('span', { 'class': 'zwz-rail-prog-fill', 'style': 'width:' + pct + '%' })
			]);
			var btns = E('div', { 'class': 'zwz-rail-btns' });
			for (var i = 0; i < STEPS.length; i++) {
				var st = STEPS[i];
				var cls = 'zwz-step' + (i === stepIdx ? ' is-cur' : (i < stepIdx ? ' is-done' : ''));
				btns.appendChild(E('button', {
					'type': 'button',
					'class': cls,
					'data-idx': String(i),
					'aria-current': i === stepIdx ? 'step' : 'false',
					'click': function() {
						if (self._busy) return;
						var target = Number(this.getAttribute('data-idx'));
						if (target > stepIdx) {
							var err = validateStep(stepIdx);
							if (err) { setError(err); return; }
						}
						setError('');
						stepIdx = target;
						renderStep();
					}
				}, [
					E('span', { 'class': 'zwz-step-num' }, i < stepIdx ? '✓' : String(i + 1)),
					E('span', { 'class': 'zwz-step-lbl' }, st.nav)
				]));
			}
			rail.appendChild(svgRow);
			rail.appendChild(mobProg);
			rail.appendChild(btns);
		}

		function renderStep() {
			var step = STEPS[stepIdx];
			var titleEl = header.querySelector('[data-zwz="title"]');
			if (titleEl) titleEl.textContent = step.title;
			renderRail();
			refreshTopo();
			stepBody.innerHTML = '';

			if (step.id === 'welcome') {
				var capPills = [
					E('span', { 'class': 'zwz-pill is-ok' }, '核心系统：' + (orig.system.model || 'ZWRT')),
					E('span', { 'class': 'zwz-pill' }, '管理地址：' + orig.lan.ipaddr)
				];
				if (orig.capabilities.modem) capPills.push(E('span', { 'class': 'zwz-pill is-accent' }, '已检测到 5G FM350'));
				if (orig.capabilities.led) capPills.push(E('span', { 'class': 'zwz-pill' }, '支持 LED 夜间熄灯'));
				if (orig.capabilities.fan) capPills.push(E('span', { 'class': 'zwz-pill' }, '支持温控风扇'));

				stepBody.appendChild(E('div', { 'class': 'zwz-welcome' }, [
					E('p', { 'class': 'zwz-lead' }, '欢迎使用 ZWRT 极光路由系统。向导将用 6 个清晰步骤协助完成初始网络、无线与硬件偏好配置。'),
					E('div', { 'class': 'zwz-pills' }, capPills),
					E('div', { 'class': 'zwz-safety-box' }, [
						E('strong', {}, '双轨安全回滚保护'),
						E('p', {}, '系统安全项先落盘；LAN IP、WAN 拨号与 Wi-Fi 密码走 LuCI 原生 90 秒自动回滚通道——即使误改失联也会在 90 秒后自动恢复。')
					])
				]));
			} else if (step.id === 'system') {
				var hnInp = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': draft.hostname });
				hnInp.addEventListener('input', function() { draft.hostname = hnInp.value.trim(); refreshTopo(); });

				var tzSel = E('select', { 'class': 'cbi-input-select' }, TIMEZONES.map(function(tz) {
					return E('option', {
						'value': tz.zonename + '|' + tz.timezone,
						'selected': tz.zonename === draft.zonename ? 'selected' : null
					}, tz.label);
				}));
				tzSel.addEventListener('change', function() {
					var p = tzSel.value.split('|');
					draft.zonename = p[0];
					draft.timezone = p[1];
					refreshTopo();
				});

				var pw1 = E('input', { 'type': 'password', 'class': 'cbi-input-text', 'autocomplete': 'new-password', 'placeholder': '留空则保持现有管理员密码不变', 'value': draft.password });
				var pw2 = E('input', { 'type': 'password', 'class': 'cbi-input-text', 'autocomplete': 'new-password', 'placeholder': '再次输入新密码确认', 'value': draft.password2 });
				pw1.addEventListener('input', function() { draft.password = pw1.value; refreshTopo(); });
				pw2.addEventListener('input', function() { draft.password2 = pw2.value; });

				stepBody.appendChild(E('div', { 'class': 'zwz-form' }, [
					E('div', { 'class': 'zwz-row' }, [ E('label', {}, '路由器主机名'), hnInp ]),
					E('div', { 'class': 'zwz-row' }, [ E('label', {}, '系统时区'), tzSel ]),
					E('div', { 'class': 'zwz-row' }, [ E('label', {}, '新管理员密码 (root)'), pw1 ]),
					E('div', { 'class': 'zwz-row' }, [ E('label', {}, '确认新密码'), pw2 ])
				]));
			} else if (step.id === 'uplink') {
				var protoSel = E('select', { 'class': 'cbi-input-select' }, [
					E('option', { 'value': 'dhcp', 'selected': draft.wan_proto === 'dhcp' ? 'selected' : null }, '自动获取 IP (DHCP)'),
					E('option', { 'value': 'pppoe', 'selected': draft.wan_proto === 'pppoe' ? 'selected' : null }, '宽带拨号 (PPPoE)'),
					E('option', { 'value': 'static', 'selected': draft.wan_proto === 'static' ? 'selected' : null }, '静态 IP (Static)')
				]);
				var extraBox = E('div', { 'class': 'zwz-subform' });

				function paintWanExtra() {
					extraBox.innerHTML = '';
					if (draft.wan_proto === 'pppoe') {
						var uInp = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': draft.wan_user, 'placeholder': '宽带账号' });
						var pInp = E('input', { 'type': 'password', 'class': 'cbi-input-text', 'value': draft.wan_pass, 'placeholder': orig.wan.has_password ? '留空保持原宽带密码' : '宽带密码' });
						uInp.addEventListener('input', function() { draft.wan_user = uInp.value.trim(); refreshTopo(); });
						pInp.addEventListener('input', function() { draft.wan_pass = pInp.value; refreshTopo(); });
						extraBox.appendChild(E('div', { 'class': 'zwz-row' }, [ E('label', {}, 'PPPoE 账号'), uInp ]));
						extraBox.appendChild(E('div', { 'class': 'zwz-row' }, [ E('label', {}, 'PPPoE 密码'), pInp ]));
					} else if (draft.wan_proto === 'static') {
						var ipInp = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': draft.wan_ip, 'placeholder': '例如 192.168.1.2' });
						var mkInp = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': draft.wan_mask });
						var gwInp = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': draft.wan_gw, 'placeholder': '例如 192.168.1.1' });
						ipInp.addEventListener('input', function() { draft.wan_ip = ipInp.value.trim(); refreshTopo(); });
						mkInp.addEventListener('input', function() { draft.wan_mask = mkInp.value.trim(); refreshTopo(); });
						gwInp.addEventListener('input', function() { draft.wan_gw = gwInp.value.trim(); refreshTopo(); });
						extraBox.appendChild(E('div', { 'class': 'zwz-row' }, [ E('label', {}, '静态 IPv4 地址'), ipInp ]));
						extraBox.appendChild(E('div', { 'class': 'zwz-row' }, [ E('label', {}, '子网掩码'), mkInp ]));
						extraBox.appendChild(E('div', { 'class': 'zwz-row' }, [ E('label', {}, '默认网关'), gwInp ]));
					}
				}
				protoSel.addEventListener('change', function() {
					draft.wan_proto = protoSel.value;
					paintWanExtra();
					refreshTopo();
				});
				paintWanExtra();

				var form = E('div', { 'class': 'zwz-form' }, [
					E('div', { 'class': 'zwz-row' }, [ E('label', {}, '有线 WAN 上网方式'), protoSel ]),
					extraBox
				]);

				if (orig.capabilities.modem) {
					var autoCb = E('input', { 'type': 'checkbox', 'checked': draft.modem_auto_apn ? 'checked' : null });
					var apnInp = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': draft.modem_apn, 'placeholder': '自动模式可留空（如 ctnet / cmnet / 3gnet）', 'disabled': draft.modem_auto_apn ? 'disabled' : null });
					autoCb.addEventListener('change', function() {
						draft.modem_auto_apn = !!autoCb.checked;
						apnInp.disabled = draft.modem_auto_apn;
						refreshTopo();
					});
					apnInp.addEventListener('input', function() { draft.modem_apn = apnInp.value.trim(); refreshTopo(); });
					form.appendChild(E('div', { 'class': 'zwz-card' }, [
						E('h4', {}, 'FM350 5G 蜂窝上行'),
						E('label', { 'class': 'cbi-checkbox' }, [ autoCb, E('span', {}, '根据 SIM 卡运营商自动匹配 APN（推荐）') ]),
						E('div', { 'class': 'zwz-row' }, [ E('label', {}, '自定义 APN'), apnInp ])
					]));
				}
				stepBody.appendChild(form);
			} else if (step.id === 'wifi') {
				var formW = E('div', { 'class': 'zwz-form' });
				if (!draft.wifi.length) {
					formW.appendChild(E('p', { 'class': 'zwz-muted' }, '当前设备未检测到无线 AP 接口，可直接进入下一步。'));
				} else {
					var uniInp = E('input', { 'type': 'password', 'class': 'cbi-input-text', 'autocomplete': 'new-password', 'value': draft.unified_wifi_key, 'placeholder': '输入后点右侧按钮一键同步到全部频段（8–63 位）' });
					uniInp.addEventListener('input', function() { draft.unified_wifi_key = uniInp.value; });
					var syncBtn = E('button', {
						'type': 'button',
						'class': 'btn',
						'click': function() {
							if (!draft.unified_wifi_key || draft.unified_wifi_key.length < 8) {
								setError('统一 Wi-Fi 密码需至少 8 位');
								return;
							}
							setError('');
							for (var j = 0; j < draft.wifi.length; j++)
								draft.wifi[j].new_key = draft.unified_wifi_key;
							renderStep();
						}
					}, '同步密码');
					formW.appendChild(E('div', { 'class': 'zwz-inline-bar' }, [ uniInp, syncBtn ]));

					draft.wifi.forEach(function(w) {
						var sInp = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'maxlength': '32', 'value': w.ssid });
						var kInp = E('input', { 'type': 'password', 'class': 'cbi-input-text', 'maxlength': '63', 'autocomplete': 'new-password', 'value': w.new_key, 'placeholder': w.has_key ? '留空保持原无线密码不变' : '设置新密码（8–63 位）' });
						var enCb = E('input', { 'type': 'checkbox', 'checked': !w.disabled ? 'checked' : null });
						var hdCb = E('input', { 'type': 'checkbox', 'checked': w.hidden ? 'checked' : null });
						sInp.addEventListener('input', function() { w.ssid = sInp.value.trim(); refreshTopo(); });
						kInp.addEventListener('input', function() { w.new_key = kInp.value; refreshTopo(); });
						enCb.addEventListener('change', function() { w.disabled = !enCb.checked; refreshTopo(); });
						hdCb.addEventListener('change', function() { w.hidden = !!hdCb.checked; refreshTopo(); });

						formW.appendChild(E('div', { 'class': 'zwz-card' }, [
							E('h4', {}, w.band + ' · ' + w.device),
							E('div', { 'class': 'zwz-row' }, [ E('label', {}, 'Wi-Fi 名称 (SSID)'), sInp ]),
							E('div', { 'class': 'zwz-row' }, [ E('label', {}, '无线密码'), kInp ]),
							E('div', { 'class': 'zwz-switches' }, [
								E('label', { 'class': 'cbi-checkbox' }, [ enCb, E('span', {}, '启用射频') ]),
								E('label', { 'class': 'cbi-checkbox' }, [ hdCb, E('span', {}, '隐藏 SSID') ])
							])
						]));
					});
				}
				stepBody.appendChild(formW);
			} else if (step.id === 'lan') {
				var lip = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': draft.lan_ip });
				var lmk = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': draft.lan_mask });
				var dhcpCb = E('input', { 'type': 'checkbox', 'checked': draft.lan_dhcp ? 'checked' : null });
				lip.addEventListener('input', function() { draft.lan_ip = lip.value.trim(); refreshTopo(); });
				lmk.addEventListener('input', function() { draft.lan_mask = lmk.value.trim(); refreshTopo(); });
				dhcpCb.addEventListener('change', function() { draft.lan_dhcp = !!dhcpCb.checked; refreshTopo(); });

				var formL = E('div', { 'class': 'zwz-form' }, [
					E('div', { 'class': 'zwz-row' }, [ E('label', {}, 'LAN 管理 IPv4'), lip ]),
					E('div', { 'class': 'zwz-row' }, [ E('label', {}, '子网掩码'), lmk ]),
					E('label', { 'class': 'cbi-checkbox' }, [ dhcpCb, E('span', {}, '启用 LAN DHCP 地址分配服务') ])
				]);

				if (orig.capabilities.led) {
					var lcb = E('input', { 'type': 'checkbox', 'checked': draft.led_enabled ? 'checked' : null });
					var ls = E('input', { 'type': 'time', 'class': 'cbi-input-text', 'value': draft.led_start });
					var le = E('input', { 'type': 'time', 'class': 'cbi-input-text', 'value': draft.led_end });
					lcb.addEventListener('change', function() { draft.led_enabled = !!lcb.checked; refreshTopo(); });
					ls.addEventListener('change', function() { draft.led_start = (ls.value || '23:00').slice(0, 5); refreshTopo(); });
					le.addEventListener('change', function() { draft.led_end = (le.value || '07:00').slice(0, 5); refreshTopo(); });
					formL.appendChild(E('div', { 'class': 'zwz-card' }, [
						E('h4', {}, '夜间 LED 定时熄灯'),
						E('label', { 'class': 'cbi-checkbox' }, [ lcb, E('span', {}, '启用夜间自动熄灯') ]),
						E('div', { 'class': 'zwz-time-grid' }, [
							E('div', { 'class': 'zwz-row' }, [ E('label', {}, '熄灯时间'), ls ]),
							E('div', { 'class': 'zwz-row' }, [ E('label', {}, '恢复时间'), le ])
						])
					]));
				}

				if (orig.capabilities.fan) {
					var fSel = E('select', { 'class': 'cbi-input-select' }, [
						E('option', { 'value': 'auto', 'selected': draft.fan_mode === 'auto' ? 'selected' : null }, '智能温控 (auto)'),
						E('option', { 'value': 'silent', 'selected': draft.fan_mode === 'silent' ? 'selected' : null }, '静音优先 (silent)'),
						E('option', { 'value': 'performance', 'selected': draft.fan_mode === 'performance' ? 'selected' : null }, '强劲散热 (performance)')
					]);
					fSel.addEventListener('change', function() { draft.fan_mode = fSel.value; refreshTopo(); });
					formL.appendChild(E('div', { 'class': 'zwz-row' }, [ E('label', {}, '温控风扇策略'), fSel ]));
				}

				stepBody.appendChild(formL);
			} else if (step.id === 'confirm') {
				var plan = buildPlan(orig, draft);
				var bList = plan.trackB.length
					? E('ul', { 'class': 'zwz-diff-list' }, plan.trackB.map(function(t) { return E('li', {}, t); }))
					: E('p', { 'class': 'zwz-muted' }, '无系统安全项变更（仅标记向导已完成）');
				var aList = plan.trackA.length
					? E('ul', { 'class': 'zwz-diff-list' }, plan.trackA.map(function(t) { return E('li', {}, t); }))
					: E('p', { 'class': 'zwz-muted' }, '无网络/无线变更，无需触发 90 秒回滚');

				stepBody.appendChild(E('div', { 'class': 'zwz-confirm' }, [
					E('div', { 'class': 'zwz-card' }, [
						E('h4', {}, '轨道 B · 系统与硬件安全项（优先原子落盘）'),
						bList
					]),
					E('div', { 'class': 'zwz-card is-protected' }, [
						E('h4', {}, '轨道 A · 网络 / 无线 / LAN（走 LuCI 90 秒自动回滚保护）'),
						aList
					])
				]));
			}

			renderFoot();
		}

		function applyAll() {
			if (self._busy) return;
			self._busy = true;
			setError('');
			var plan = buildPlan(orig, draft);
			var applyBtn = foot.querySelector('[data-zwz="apply"]');
			if (applyBtn) {
				applyBtn.disabled = true;
				applyBtn.textContent = '正在应用轨道 B…';
			}

			/* Track B first: safe rpcd commit */
			callApplySafe(plan.safePayload).then(function(res) {
				if (!res || !res.ok)
					throw new Error((res && res.error) || '轨道 B 提交失败');

				if (!plan.netOps.length) {
					self._busy = false;
					self.close();
					if (window.zwToast) window.zwToast('快速配置已全部生效', 'ok');
					if (typeof opts.onComplete === 'function') opts.onComplete();
					return;
				}

				/* Track A second: LuCI native 90s rollback apply */
				if (applyBtn) applyBtn.textContent = '正在提交轨道 A（90s 回滚保护）…';
				var cfgs = [];
				plan.netOps.forEach(function(op) {
					if (cfgs.indexOf(op.cfg) < 0) cfgs.push(op.cfg);
				});
				return Promise.all(cfgs.map(function(c) { return uci.load(c); })).then(function() {
					plan.netOps.forEach(function(op) {
						uci.set(op.cfg, op.sec, op.opt, op.val);
					});
					return uci.save();
				}).then(function() {
					self._busy = false;
					self.close();
					if (typeof opts.onComplete === 'function') opts.onComplete();
					return ui.changes.apply(true);
				});
			}).catch(function(err) {
				self._busy = false;
				if (applyBtn) {
					applyBtn.disabled = false;
					applyBtn.textContent = '确认并双轨应用';
				}
				setError('应用失败：' + (err && err.message ? err.message : String(err)));
			});
		}

		function renderFoot() {
			foot.innerHTML = '';
			var left = E('div', { 'class': 'zwz-foot-l' });
			var right = E('div', { 'class': 'zwz-foot-r' });

			if (stepIdx === 0) {
				left.appendChild(E('button', {
					'type': 'button',
					'class': 'btn',
					'click': function() {
						callMarkDone(true, false).then(function() {
							self.close();
							if (window.zwToast) window.zwToast('已跳过向导，之后仍可在「系统 → 快速设置向导」重新启动', 'ok');
							if (typeof opts.onComplete === 'function') opts.onComplete();
						});
					}
				}, '跳过且不再自动提示'));
			} else {
				left.appendChild(E('button', {
					'type': 'button',
					'class': 'btn',
					'click': function() {
						if (self._busy) return;
						setError('');
						stepIdx--;
						renderStep();
					}
				}, '上一步'));
			}

			if (stepIdx < STEPS.length - 1) {
				right.appendChild(E('button', {
					'type': 'button',
					'class': 'btn cbi-button-apply',
					'click': function() {
						var err = validateStep(stepIdx);
						if (err) { setError(err); return; }
						setError('');
						stepIdx++;
						renderStep();
					}
				}, '下一步'));
			} else {
				right.appendChild(E('button', {
					'type': 'button',
					'class': 'btn cbi-button-apply',
					'data-zwz': 'apply',
					'click': applyAll
				}, '确认并双轨应用'));
			}

			foot.appendChild(left);
			foot.appendChild(right);
		}

		renderStep();
	}
});

if (typeof window !== 'undefined') {
	window.zwrtWizard = instance;
	window.addEventListener('zwrt:open-wizard', function() {
		instance.open();
	});
}

return instance;
