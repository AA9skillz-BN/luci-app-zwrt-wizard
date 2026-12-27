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

var ROLE_OPTS = [
	{ id: 'main',   title: '主路由模式', short: '主路由', desc: '直接拨号/接光猫，分配 LAN DHCP 与 IPv6' },
	{ id: 'bypass', title: '旁路由 / 网关', short: '旁路由', desc: '作为局域网旁路网关，自动关闭 DHCP 与 IPv6 RA' },
	{ id: 'ap',     title: '纯无线 AP', short: '无线 AP', desc: '作为有线回程无线接入点，关闭 DHCP/RA 专注 Wi-Fi' }
];

var ENCRYPTION_OPTS = [
	{ value: 'sae-mixed', label: 'WPA2/WPA3 混合 (sae-mixed · 推荐)' },
	{ value: 'psk2',      label: 'WPA2-PSK (psk2 · 最佳兼容)' },
	{ value: 'sae',       label: '仅 WPA3-SAE (sae)' },
	{ value: 'none',      label: '开放无密码 (none)' }
];

var COUNTRY_OPTS = [
	{ value: 'CN', label: '中国 (CN · 推荐)' },
	{ value: 'US', label: '美国 (US)' },
	{ value: 'JP', label: '日本 (JP)' },
	{ value: '00', label: '通用默认 (00)' }
];

var CHANNEL_BY_BAND = {
	'2g': [ 'auto', '1', '6', '11' ],
	'5g': [ 'auto', '36', '40', '44', '48', '149', '153', '157', '161' ],
	'6g': [ 'auto' ]
};

var HTMODE_BY_BAND = {
	'2g': [ 'HE20', 'HE40', 'HT20', 'HT40' ],
	'5g': [ 'HE80', 'HE160', 'VHT80', 'VHT160', 'EHT160' ],
	'6g': [ 'HE160', 'EHT160', 'EHT320' ]
};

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

function validIpv6(ip) {
	var s = String(ip || '').trim().toLowerCase();
	if (!s || s.indexOf(':') < 0 || s.indexOf(':::') >= 0) return false;
	if (!/^[0-9a-f:]+$/.test(s)) return false;
	var halves = s.split('::');
	if (halves.length > 2) return false;
	var groups = 0;
	for (var i = 0; i < halves.length; i++) {
		if (!halves[i]) continue;
		var segs = halves[i].split(':');
		for (var j = 0; j < segs.length; j++) {
			if (!/^[0-9a-f]{1,4}$/.test(segs[j])) return false;
			groups++;
		}
	}
	return halves.length === 2 ? groups < 8 : groups === 8;
}

function validIpToken(tok) {
	return validIpv4(tok) || validIpv6(tok);
}

function parseDnsList(raw) {
	var s = String(raw || '').trim();
	if (!s) return [];
	return s.split(/[\s,;]+/).filter(Boolean);
}

function sameList(a, b) {
	if (a.length !== b.length) return false;
	for (var i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

function encShort(enc) {
	if (enc === 'none') return '开放';
	if (enc === 'sae') return 'WPA3';
	if (enc === 'sae-mixed') return 'WPA2/3';
	return 'WPA2';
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
	var ipv6O = o.ipv6 || {};
	var cap = o.capabilities || {};
	var modO = o.modem || {};
	var ledO = o.led || {};
	var fanO = o.fan || {};
	var wifiO = Array.isArray(o.wifi) ? o.wifi : [];
	var radiosO = Array.isArray(o.radios) ? o.radios : [];
	var d = (draft && typeof draft === 'object') ? draft : null;

	var origRole = String(o.role || 'main');
	var role = String((d && d.role) || origRole || 'main');
	var isSecondary = (role === 'bypass' || role === 'ap');
	var roleShort = role === 'bypass' ? '旁路由' : (role === 'ap' ? '无线 AP' : '主路由');

	var wanProto = String((d ? d.wan_proto : wanO.proto) || 'dhcp').toLowerCase();
	var wanUser = d ? String(d.wan_user || '') : String(wanO.username || '');
	var wanIp = d ? String(d.wan_ip || '') : String(wanO.ipaddr || '');
	var wanDns = d ? String(d.wan_dns || '') : String(wanO.dns || '');
	var ipv6Mode = d ? String(d.ipv6_mode || 'auto') : String(ipv6O.mode || 'auto');
	var lanGw = d ? String(d.lan_gateway || '') : String(lanO.gateway || '');
	var lanDns = d ? String(d.lan_dns || '') : String(lanO.dns || '');

	var uplinks = [];
	if (isSecondary) {
		var gwChg = !!(d && (role !== origRole || lanGw !== String(lanO.gateway || '') || !sameList(parseDnsList(lanDns), parseDnsList(lanO.dns))));
		uplinks.push({
			id: 'upstream',
			label: '上级主路由 · ' + (role === 'ap' ? 'AP 回程' : '旁路网关'),
			sub: lanGw ? ('网关 ' + lanGw) : '待填上级网关',
			changed: gwChg
		});
	} else {
		var wanChanged = !!(d && (
			role !== origRole ||
			d.wan_proto !== wanO.proto ||
			!sameList(parseDnsList(wanDns), parseDnsList(wanO.dns)) ||
			ipv6Mode !== String(ipv6O.mode || 'auto') ||
			(d.wan_proto === 'pppoe' && (d.wan_user !== wanO.username || !!d.wan_pass)) ||
			(d.wan_proto === 'static' && (d.wan_ip !== wanO.ipaddr || d.wan_mask !== wanO.netmask || d.wan_gw !== wanO.gateway))
		));
		var wanSub = wanProto === 'static'
			? (wanIp || '待填静态 IP')
			: (wanProto === 'pppoe' ? (wanUser ? ('账号 ' + clipText(wanUser, 12)) : 'PPPoE 拨号') : '自动获取 IP');
		if (ipv6Mode === 'disabled') wanSub += ' · IPv6 关';
		else if (ipv6Mode === 'relay') wanSub += ' · IPv6 中继';
		else if (parseDnsList(wanDns).length) wanSub += ' · 自定 DNS';
		uplinks.push({ id: 'wan', label: '有线 WAN · ' + wanProto.toUpperCase(), sub: wanSub, changed: wanChanged });
	}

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
	var dhcpEnabled = isSecondary ? false : (d ? !!d.lan_dhcp : (lanO.dhcp_enabled !== false));
	var lanChanged = !!(d && (
		role !== origRole ||
		lanIp !== lanO.ipaddr ||
		lanMask !== lanO.netmask ||
		dhcpEnabled !== (lanO.dhcp_enabled !== false)
	));

	var fanMode = d ? String(d.fan_mode || 'auto') : String(fanO.mode || 'auto');
	var ledEn = d ? !!d.led_enabled : !!ledO.enabled;
	var ledSt = d ? String(d.led_start || '23:00') : String(ledO.start_time || '23:00');
	var ledEd = d ? String(d.led_end || '07:00') : String(ledO.end_time || '07:00');

	var hwTags = [ roleShort ];
	if (cap.fan) hwTags.push('风扇 ' + fanMode);
	if (cap.led) hwTags.push(ledEn ? ('熄灯 ' + ledSt + '-' + ledEd) : 'LED 常亮');

	var radioMap = {};
	var radioSrc = (d && Array.isArray(d.radios)) ? d.radios : radiosO;
	var radioChanged = false;
	for (var ri = 0; ri < radioSrc.length; ri++) {
		var rd = radioSrc[ri] || {};
		var ord = radiosO[ri] || {};
		radioMap[rd.device] = rd;
		if (d && (rd.country !== ord.country || rd.channel !== ord.channel || rd.htmode !== ord.htmode))
			radioChanged = true;
	}

	var routerChanged = !!(d && (
		role !== origRole ||
		hostname !== (sysO.hostname || 'ZWRT') ||
		d.zonename !== sysO.zonename ||
		d.timezone !== sysO.timezone ||
		!!d.password ||
		lanChanged ||
		radioChanged ||
		(cap.fan && fanMode !== (fanO.mode || 'auto')) ||
		(cap.led && (ledEn !== !!ledO.enabled || ledSt !== (ledO.start_time || '23:00') || ledEd !== (ledO.end_time || '07:00')))
	));

	var downlinks = [
		{
			id: 'lan',
			kind: 'lan',
			label: '有线 LAN 子网',
			sub: (lanIpValid ? lanIp : '⚠ IP 格式待完善') + (dhcpEnabled ? ' · DHCP 开' : ' · DHCP/RA 关'),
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
		var wRadio = radioMap[w.device] || {};
		var keyChg = !!(d && w.new_key && w.encryption !== 'none');
		var wChg = !!(d && (w.ssid !== ow.ssid || keyChg || (w.encryption && ow.encryption && w.encryption !== ow.encryption) || !!w.hidden !== !!ow.hidden || !!w.disabled !== !!ow.disabled));
		var tags = [];
		if (w.disabled) tags.push('已停用');
		else {
			if (wRadio.htmode) tags.push(wRadio.htmode);
			if (w.encryption) tags.push(encShort(w.encryption));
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
			if (d && (ew.ssid !== eow.ssid || !!ew.new_key || ew.encryption !== eow.encryption || !!ew.hidden !== !!eow.hidden || !!ew.disabled !== !!eow.disabled))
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
		role: role,
		uplinks: uplinks,
		router: {
			hostname: hostname,
			model: String(sysO.model || 'ZWRT Router'),
			role: role,
			roleShort: roleShort,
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
	link.href = L.resource('zwrt-wizard/wizard.css') + '?v=1.2.0';
	document.head.appendChild(link);
}

function buildPlan(orig, draft) {
	var trackB = [];
	var trackA = [];
	var safePayload = { mark_done: true };
	var netOps = [];
	var lanO = orig.lan || {};
	var wanO = orig.wan || {};
	var ipv6O = orig.ipv6 || {};
	var origRole = String(orig.role || 'main');
	var role = String(draft.role || origRole || 'main');
	var isSecondary = (role === 'bypass' || role === 'ap');
	var hasWan6 = !!ipv6O.has_wan6;
	var origIpv6Mode = String(ipv6O.mode || 'auto');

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
	if (orig.capabilities && orig.capabilities.modem && (draft.modem_auto_apn !== orig.modem.auto_apn || draft.modem_apn !== orig.modem.apn)) {
		trackB.push('5G APN：' + (draft.modem_auto_apn ? '自动识别' : (draft.modem_apn || '默认')));
		safePayload.modem = { auto_apn: !!draft.modem_auto_apn, apn: draft.modem_apn || '' };
	}
	if (orig.capabilities && orig.capabilities.led && (draft.led_enabled !== orig.led.enabled || draft.led_start !== orig.led.start_time || draft.led_end !== orig.led.end_time)) {
		trackB.push('夜间熄灯：' + (draft.led_enabled ? (draft.led_start + ' – ' + draft.led_end) : '关闭定时'));
		safePayload.led = { enabled: !!draft.led_enabled, start_time: draft.led_start, end_time: draft.led_end };
	}
	if (orig.capabilities && orig.capabilities.fan && draft.fan_mode !== orig.fan.mode) {
		trackB.push('风扇模式：' + draft.fan_mode);
		safePayload.fan = { mode: draft.fan_mode };
	}

	if (role !== origRole) {
		var rName = role === 'bypass' ? '旁路由 / 网关' : (role === 'ap' ? '纯无线 AP' : '主路由模式');
		trackA.push('运行模式切换：' + rName);
	}

	if (isSecondary) {
		var gw = String(draft.lan_gateway || '').trim();
		if (gw && gw !== String(lanO.gateway || '')) {
			trackA.push('上级网关 (LAN Gateway)：' + gw);
			netOps.push({ action: 'set', cfg: 'network', sec: 'lan', opt: 'gateway', val: gw });
		}
		var newLanDns = parseDnsList(draft.lan_dns);
		var oldLanDns = parseDnsList(lanO.dns);
		if (!sameList(newLanDns, oldLanDns)) {
			if (newLanDns.length) {
				trackA.push('LAN 上游 DNS：' + newLanDns.join(', '));
				netOps.push({ action: 'set', cfg: 'network', sec: 'lan', opt: 'dns', val: newLanDns });
			} else {
				trackA.push('清除 LAN 自定义 DNS');
				netOps.push({ action: 'unset', cfg: 'network', sec: 'lan', opt: 'dns' });
			}
		}
		if (hasWan6 && !ipv6O.wan6_disabled) {
			trackA.push('关闭 WAN6 接口（旁路由/AP 模式）');
			netOps.push({ action: 'set', cfg: 'network', sec: 'wan6', opt: 'disabled', val: '1' });
		}
	} else {
		if (String(lanO.gateway || '')) {
			trackA.push('清除旁路由遗留 LAN 网关');
			netOps.push({ action: 'unset', cfg: 'network', sec: 'lan', opt: 'gateway' });
		}
		if (parseDnsList(lanO.dns).length) {
			trackA.push('清除旁路由遗留 LAN DNS');
			netOps.push({ action: 'unset', cfg: 'network', sec: 'lan', opt: 'dns' });
		}
		if (draft.wan_proto !== wanO.proto ||
			(draft.wan_proto === 'pppoe' && (draft.wan_user !== wanO.username || draft.wan_pass)) ||
			(draft.wan_proto === 'static' && (draft.wan_ip !== wanO.ipaddr || draft.wan_mask !== wanO.netmask || draft.wan_gw !== wanO.gateway))) {
			trackA.push('WAN 上网方式：' + draft.wan_proto.toUpperCase());
			netOps.push({ action: 'set', cfg: 'network', sec: 'wan', opt: 'proto', val: draft.wan_proto });
			if (draft.wan_proto === 'pppoe') {
				netOps.push({ action: 'set', cfg: 'network', sec: 'wan', opt: 'username', val: draft.wan_user });
				if (draft.wan_pass)
					netOps.push({ action: 'set', cfg: 'network', sec: 'wan', opt: 'password', val: draft.wan_pass });
			} else if (draft.wan_proto === 'static') {
				netOps.push({ action: 'set', cfg: 'network', sec: 'wan', opt: 'ipaddr', val: draft.wan_ip });
				netOps.push({ action: 'set', cfg: 'network', sec: 'wan', opt: 'netmask', val: draft.wan_mask });
				if (draft.wan_gw)
					netOps.push({ action: 'set', cfg: 'network', sec: 'wan', opt: 'gateway', val: draft.wan_gw });
			}
		}
		var newWanDns = parseDnsList(draft.wan_dns);
		var oldWanDns = parseDnsList(wanO.dns);
		if (!sameList(newWanDns, oldWanDns)) {
			if (newWanDns.length) {
				trackA.push('WAN 自定义 DNS：' + newWanDns.join(', '));
				netOps.push({ action: 'set', cfg: 'network', sec: 'wan', opt: 'dns', val: newWanDns });
				if (draft.wan_proto !== 'static')
					netOps.push({ action: 'set', cfg: 'network', sec: 'wan', opt: 'peerdns', val: '0' });
			} else {
				trackA.push('恢复 WAN 自动获取运营商 DNS');
				netOps.push({ action: 'unset', cfg: 'network', sec: 'wan', opt: 'dns' });
				if (draft.wan_proto !== 'static' && (wanO.peerdns === false || oldWanDns.length > 0))
					netOps.push({ action: 'set', cfg: 'network', sec: 'wan', opt: 'peerdns', val: '1' });
			}
		}
	}

	if (draft.lan_ip !== lanO.ipaddr || draft.lan_mask !== lanO.netmask) {
		trackA.push('LAN 地址：' + draft.lan_ip + ' / ' + draft.lan_mask);
		netOps.push({ action: 'set', cfg: 'network', sec: 'lan', opt: 'ipaddr', val: draft.lan_ip });
		netOps.push({ action: 'set', cfg: 'network', sec: 'lan', opt: 'netmask', val: draft.lan_mask });
	}

	var effLanDhcp = isSecondary ? false : !!draft.lan_dhcp;
	var origLanDhcp = (lanO.dhcp_enabled !== false);
	if (effLanDhcp !== origLanDhcp) {
		trackA.push('LAN DHCP 服务：' + (effLanDhcp ? '开启' : '关闭'));
		netOps.push({ action: 'set', cfg: 'dhcp', sec: 'lan', opt: 'ignore', val: effLanDhcp ? '0' : '1' });
	}

	if (!effLanDhcp) {
		var needOdhcpdOff = (lanO.ra !== 'disabled' || lanO.dhcpv6 !== 'disabled' || lanO.ndp !== 'disabled');
		if (needOdhcpdOff) {
			trackA.push('自动关闭 odhcpd (IPv6 RA / DHCPv6 / NDP) 防止劫持局域网');
			if (lanO.ra !== 'disabled')
				netOps.push({ action: 'set', cfg: 'dhcp', sec: 'lan', opt: 'ra', val: 'disabled' });
			if (lanO.dhcpv6 !== 'disabled')
				netOps.push({ action: 'set', cfg: 'dhcp', sec: 'lan', opt: 'dhcpv6', val: 'disabled' });
			if (lanO.ndp !== 'disabled')
				netOps.push({ action: 'set', cfg: 'dhcp', sec: 'lan', opt: 'ndp', val: 'disabled' });
		}
	} else {
		var wantV6 = String(draft.ipv6_mode || origIpv6Mode || 'auto');
		var needV6Sync = (wantV6 !== origIpv6Mode || effLanDhcp !== origLanDhcp || role !== origRole);
		if (needV6Sync) {
			if (wantV6 === 'auto') {
				trackA.push('IPv6 策略：自动原生 (DHCPv6 + RA)');
				netOps.push({ action: 'set', cfg: 'dhcp', sec: 'lan', opt: 'ra', val: 'server' });
				netOps.push({ action: 'set', cfg: 'dhcp', sec: 'lan', opt: 'dhcpv6', val: 'server' });
				netOps.push({ action: 'unset', cfg: 'dhcp', sec: 'lan', opt: 'ndp' });
				if (hasWan6) {
					netOps.push({ action: 'set', cfg: 'network', sec: 'wan6', opt: 'disabled', val: '0' });
					netOps.push({ action: 'set', cfg: 'network', sec: 'wan6', opt: 'proto', val: 'dhcpv6' });
				}
			} else if (wantV6 === 'relay') {
				trackA.push('IPv6 策略：中继模式 (Relay)');
				netOps.push({ action: 'set', cfg: 'dhcp', sec: 'lan', opt: 'ra', val: 'relay' });
				netOps.push({ action: 'set', cfg: 'dhcp', sec: 'lan', opt: 'dhcpv6', val: 'relay' });
				netOps.push({ action: 'set', cfg: 'dhcp', sec: 'lan', opt: 'ndp', val: 'relay' });
				if (hasWan6)
					netOps.push({ action: 'set', cfg: 'network', sec: 'wan6', opt: 'disabled', val: '0' });
			} else if (wantV6 === 'disabled') {
				trackA.push('IPv6 策略：关闭 LAN/WAN6 IPv6');
				netOps.push({ action: 'set', cfg: 'dhcp', sec: 'lan', opt: 'ra', val: 'disabled' });
				netOps.push({ action: 'set', cfg: 'dhcp', sec: 'lan', opt: 'dhcpv6', val: 'disabled' });
				netOps.push({ action: 'set', cfg: 'dhcp', sec: 'lan', opt: 'ndp', val: 'disabled' });
				if (hasWan6)
					netOps.push({ action: 'set', cfg: 'network', sec: 'wan6', opt: 'disabled', val: '1' });
			}
		}
	}

	var draftWifi = Array.isArray(draft.wifi) ? draft.wifi : [];
	var origWifi = Array.isArray(orig.wifi) ? orig.wifi : [];
	for (var i = 0; i < draftWifi.length; i++) {
		var w = draftWifi[i];
		var ow = origWifi[i];
		if (!ow) continue;
		var changed = [];
		if (w.ssid !== ow.ssid) {
			changed.push('SSID=' + w.ssid);
			netOps.push({ action: 'set', cfg: 'wireless', sec: w.section, opt: 'ssid', val: w.ssid });
		}
		var effEnc = String(w.encryption || ow.encryption || 'psk2');
		var origEnc = String(ow.encryption || 'psk2');
		if (effEnc !== origEnc) {
			changed.push('加密=' + effEnc);
			netOps.push({ action: 'set', cfg: 'wireless', sec: w.section, opt: 'encryption', val: effEnc });
			if (effEnc === 'none')
				netOps.push({ action: 'unset', cfg: 'wireless', sec: w.section, opt: 'key' });
		}
		if (w.new_key && effEnc !== 'none') {
			changed.push('已更新密码');
			netOps.push({ action: 'set', cfg: 'wireless', sec: w.section, opt: 'key', val: w.new_key });
			if (origEnc === 'none' && effEnc === origEnc)
				netOps.push({ action: 'set', cfg: 'wireless', sec: w.section, opt: 'encryption', val: 'sae-mixed' });
		}
		if (w.hidden !== ow.hidden) {
			changed.push(w.hidden ? '隐藏广播' : '显示广播');
			netOps.push({ action: 'set', cfg: 'wireless', sec: w.section, opt: 'hidden', val: w.hidden ? '1' : '0' });
		}
		if (w.disabled !== ow.disabled) {
			changed.push(w.disabled ? '停用' : '启用');
			netOps.push({ action: 'set', cfg: 'wireless', sec: w.section, opt: 'disabled', val: w.disabled ? '1' : '0' });
		}
		if (changed.length)
			trackA.push('无线 ' + w.band + '：' + changed.join(' / '));
	}

	var draftRadios = Array.isArray(draft.radios) ? draft.radios : [];
	var origRadios = Array.isArray(orig.radios) ? orig.radios : [];
	for (var r = 0; r < draftRadios.length; r++) {
		var dr = draftRadios[r];
		var or = origRadios[r];
		if (!or) continue;
		var rChg = [];
		if (dr.country !== or.country) {
			if (dr.country) {
				rChg.push('国家码=' + dr.country);
				netOps.push({ action: 'set', cfg: 'wireless', sec: dr.device, opt: 'country', val: dr.country });
			} else {
				rChg.push('国家码=默认');
				netOps.push({ action: 'unset', cfg: 'wireless', sec: dr.device, opt: 'country' });
			}
		}
		if (dr.channel !== or.channel && dr.channel) {
			rChg.push('信道=' + dr.channel);
			netOps.push({ action: 'set', cfg: 'wireless', sec: dr.device, opt: 'channel', val: dr.channel });
		}
		if (dr.htmode !== or.htmode && dr.htmode) {
			rChg.push('频宽=' + dr.htmode);
			netOps.push({ action: 'set', cfg: 'wireless', sec: dr.device, opt: 'htmode', val: dr.htmode });
		}
		if (rChg.length)
			trackA.push('射频 ' + dr.band + ' (' + dr.device + ')：' + rChg.join(' / '));
	}

	if (netOps.length > 0 || role !== origRole) {
		safePayload.mark_done = false;
		netOps.push({ action: 'set', cfg: 'zwrt_wizard', sec: 'main', opt: 'role', val: role });
		netOps.push({ action: 'set', cfg: 'zwrt_wizard', sec: 'main', opt: 'completed', val: '1' });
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

	_applyTrackA: function(netOps, opts) {
		var self = this;
		opts = opts || {};
		var cfgs = [];
		(netOps || []).forEach(function(op) {
			if (cfgs.indexOf(op.cfg) < 0) cfgs.push(op.cfg);
		});
		return Promise.all(cfgs.map(function(c) { return uci.load(c); })).then(function() {
			(netOps || []).forEach(function(op) {
				if (op.action === 'unset') {
					if (typeof uci.unset === 'function')
						uci.unset(op.cfg, op.sec, op.opt);
					else
						uci.set(op.cfg, op.sec, op.opt, '');
				} else {
					uci.set(op.cfg, op.sec, op.opt, op.val);
				}
			});
			return uci.save();
		}).then(function() {
			self._busy = false;
			self.close();

			var done = false;
			var cleanup = function() {};
			if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
				var onApplied = function() {
					if (done) return;
					done = true;
					cleanup();
					if (typeof opts.onComplete === 'function') opts.onComplete();
				};
				var onRollback = function() {
					if (done) return;
					done = true;
					cleanup();
					if (window.zwToast) window.zwToast('网络更改未确认，已由 LuCI 90 秒保护机制自动回滚', 'warn');
				};
				cleanup = function() {
					document.removeEventListener('uci-applied', onApplied);
					document.removeEventListener('uci-rollback', onRollback);
				};
				document.addEventListener('uci-applied', onApplied);
				document.addEventListener('uci-rollback', onRollback);
			}

			try {
				return Promise.resolve(ui.changes.apply(true)).catch(function(err) {
					cleanup();
					if (window.zwToast) window.zwToast('应用网络更改失败或已回滚：' + (err && err.message ? err.message : String(err)), 'error');
					throw err;
				});
			} catch (err) {
				cleanup();
				if (window.zwToast) window.zwToast('启动 LuCI 回滚通道失败：' + (err && err.message ? err.message : String(err)), 'error');
				return Promise.reject(err);
			}
		});
	},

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
			role: orig.role || 'main',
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
			wan_dns: orig.wan.dns || '',
			ipv6_mode: (orig.ipv6 && orig.ipv6.mode) || 'auto',
			modem_auto_apn: orig.modem ? !!orig.modem.auto_apn : true,
			modem_apn: (orig.modem && orig.modem.apn) || '',
			unified_wifi_key: '',
			radios: (orig.radios || []).map(function(r) {
				return {
					device: r.device,
					band: r.band,
					band_key: r.band_key || '2g',
					country: r.country || '',
					channel: r.channel || 'auto',
					htmode: r.htmode || ''
				};
			}),
			wifi: (orig.wifi || []).map(function(w) {
				return {
					section: w.section,
					device: w.device,
					band: w.band,
					ssid: w.ssid,
					encryption: w.encryption || 'psk2',
					has_key: !!w.has_key,
					new_key: '',
					hidden: !!w.hidden,
					disabled: !!w.disabled
				};
			}),
			lan_ip: orig.lan.ipaddr || '192.168.1.1',
			lan_mask: orig.lan.netmask || '255.255.255.0',
			lan_dhcp: orig.lan.dhcp_enabled !== false,
			lan_gateway: orig.lan.gateway || '',
			lan_dns: orig.lan.dns || '',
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
				if (draft.role === 'bypass' || draft.role === 'ap') {
					if (!validIpv4(draft.lan_gateway))
						return '旁路由 / AP 模式下必须填写合法的上级主路由网关 IPv4';
					var ldns = parseDnsList(draft.lan_dns);
					if (ldns.length > 3 || ldns.some(function(x) { return !validIpToken(x); }))
						return 'LAN 上游 DNS 格式无效（最多 3 个合法 IPv4/IPv6，空格或逗号分隔）';
				} else {
					if (draft.wan_proto === 'static') {
						if (!validIpv4(draft.wan_ip) || !validIpv4(draft.wan_mask))
							return '静态 IP 模式下请填写合法的 IPv4 地址和子网掩码';
						if (draft.wan_gw && !validIpv4(draft.wan_gw))
							return '静态网关 IPv4 格式不正确';
					}
					var wdns = parseDnsList(draft.wan_dns);
					if (wdns.length > 3 || wdns.some(function(x) { return !validIpToken(x); }))
						return 'WAN 自定义 DNS 格式无效（最多 3 个合法 IPv4/IPv6，空格或逗号分隔）';
				}
			} else if (id === 'wifi') {
				for (var i = 0; i < draft.wifi.length; i++) {
					var w = draft.wifi[i];
					if (!w.ssid || w.ssid.length > 32)
						return w.band + ' 的 Wi-Fi 名称长度需为 1–32 字符';
					if (w.encryption !== 'none') {
						if (!w.has_key && !w.new_key)
							return w.band + ' 启用加密时需设置 8–63 位无线密码';
						if (w.new_key && (w.new_key.length < 8 || w.new_key.length > 63))
							return w.band + ' 的新无线密码长度需为 8–63 位';
					}
				}
			} else if (id === 'lan') {
				if (!validIpv4(draft.lan_ip) || !validIpv4(draft.lan_mask))
					return '请填写合法的 LAN IPv4 地址与子网掩码';
				if ((draft.role === 'bypass' || draft.role === 'ap') && draft.lan_gateway && draft.lan_ip === draft.lan_gateway)
					return '本机 LAN IP 不能与上级主路由网关地址冲突';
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

				var roleGrid = E('div', { 'class': 'zwz-role-grid' }, ROLE_OPTS.map(function(ro) {
					return E('button', {
						'type': 'button',
						'class': 'zwz-role-btn' + (draft.role === ro.id ? ' is-active' : ''),
						'click': function() {
							draft.role = ro.id;
							if (ro.id === 'bypass' || ro.id === 'ap') {
								draft.lan_dhcp = false;
							} else if (orig.lan.dhcp_enabled !== false) {
								draft.lan_dhcp = true;
							}
							renderStep();
						}
					}, [
						E('strong', {}, ro.title),
						E('span', {}, ro.desc)
					]);
				}));

				stepBody.appendChild(E('div', { 'class': 'zwz-welcome' }, [
					E('p', { 'class': 'zwz-lead' }, '欢迎使用 ZWRT 极光路由系统。先选择部署角色，向导将用 6 步完成网络、无线与硬件偏好配置。'),
					E('div', { 'class': 'zwz-pills' }, capPills),
					roleGrid,
					E('div', { 'class': 'zwz-safety-box' }, [
						E('strong', {}, '双轨安全回滚保护'),
						E('p', {}, '系统安全项先落盘；LAN IP、WAN 拨号、运行模式与 Wi-Fi 密码走 LuCI 原生 90 秒自动回滚通道——即使误改失联也会自动恢复。')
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
				var form = E('div', { 'class': 'zwz-form' });
				if (draft.role === 'bypass' || draft.role === 'ap') {
					var lgwInp = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': draft.lan_gateway, 'placeholder': '例如 192.168.1.1（上级主路由 IP）' });
					var ldnsInp = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': draft.lan_dns, 'placeholder': '例如 192.168.1.1 或 223.5.5.5（留空清除）' });
					var lanDnsHint = E('p', { 'class': 'zwz-hint' },
						'将自动关闭 LAN DHCP 与 IPv6 RA/DHCPv6/NDP，避免与主路由抢占局域网网关。若上级网关与当前 LAN IP（' +
						draft.lan_ip + '）相同，请在「局域网与硬件」步骤中为本机分配同网段新 IP。');
					lgwInp.addEventListener('input', function() {
						var prevGw = draft.lan_gateway;
						draft.lan_gateway = lgwInp.value.trim();
						if ((!draft.lan_dns || draft.lan_dns === prevGw || draft._lanDnsAuto) && validIpv4(draft.lan_gateway)) {
							draft.lan_dns = draft.lan_gateway;
							draft._lanDnsAuto = true;
							ldnsInp.value = draft.lan_dns;
						}
						refreshTopo();
					});
					ldnsInp.addEventListener('input', function() {
						draft.lan_dns = ldnsInp.value.trim();
						draft._lanDnsAuto = false;
						refreshTopo();
					});
					form.appendChild(E('div', { 'class': 'zwz-card' }, [
						E('h4', {}, draft.role === 'ap' ? '纯无线 AP · 上级主路由回程' : '旁路由 / 网关 · 上级主路由指向'),
						lanDnsHint,
						E('div', { 'class': 'zwz-row' }, [ E('label', {}, '上级主路由网关 IPv4'), lgwInp ]),
						E('div', { 'class': 'zwz-row' }, [ E('label', {}, '上游 DNS 服务器（可选，最多 3 个）'), ldnsInp ])
					]));
				} else {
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

					var wdnsInp = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': draft.wan_dns, 'placeholder': '留空自动使用运营商 DNS（可填如 223.5.5.5 119.29.29.29）' });
					wdnsInp.addEventListener('input', function() { draft.wan_dns = wdnsInp.value.trim(); refreshTopo(); });

					var v6Sel = E('select', { 'class': 'cbi-input-select' }, [
						E('option', { 'value': 'auto', 'selected': draft.ipv6_mode === 'auto' ? 'selected' : null }, '自动原生 IPv6 (DHCPv6 + RA · 推荐)'),
						E('option', { 'value': 'relay', 'selected': draft.ipv6_mode === 'relay' ? 'selected' : null }, 'IPv6 中继模式 (Relay · 适合无前缀委派光猫)'),
						E('option', { 'value': 'disabled', 'selected': draft.ipv6_mode === 'disabled' ? 'selected' : null }, '关闭 IPv6 (仅 IPv4)')
					]);
					v6Sel.addEventListener('change', function() { draft.ipv6_mode = v6Sel.value; refreshTopo(); });

					form.appendChild(E('div', { 'class': 'zwz-row' }, [ E('label', {}, '有线 WAN 上网方式'), protoSel ]));
					form.appendChild(extraBox);
					form.appendChild(E('div', { 'class': 'zwz-row' }, [ E('label', {}, 'WAN 自定义 DNS（可选）'), wdnsInp ]));
					form.appendChild(E('div', { 'class': 'zwz-row' }, [ E('label', {}, 'IPv6 分配策略'), v6Sel ]));
				}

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
							for (var j = 0; j < draft.wifi.length; j++) {
								if (draft.wifi[j].encryption !== 'none')
									draft.wifi[j].new_key = draft.unified_wifi_key;
							}
							renderStep();
						}
					}, '同步密码');
					formW.appendChild(E('div', { 'class': 'zwz-inline-bar' }, [ uniInp, syncBtn ]));

					draft.wifi.forEach(function(w) {
						var sInp = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'maxlength': '32', 'value': w.ssid });
						var encOpts = ENCRYPTION_OPTS.slice();
						if (w.encryption && !encOpts.some(function(e) { return e.value === w.encryption; }))
							encOpts.unshift({ value: w.encryption, label: '当前配置 (' + w.encryption + ')' });
						var encSel = E('select', { 'class': 'cbi-input-select' }, encOpts.map(function(eo) {
							return E('option', { 'value': eo.value, 'selected': w.encryption === eo.value ? 'selected' : null }, eo.label);
						}));
						var kInp = E('input', {
							'type': 'password', 'class': 'cbi-input-text', 'maxlength': '63', 'autocomplete': 'new-password',
							'value': w.new_key,
							'disabled': w.encryption === 'none' ? 'disabled' : null,
							'placeholder': w.encryption === 'none' ? '开放网络无需密码' : (w.has_key ? '留空保持原无线密码不变' : '设置新密码（8–63 位）')
						});
						var enCb = E('input', { 'type': 'checkbox', 'checked': !w.disabled ? 'checked' : null });
						var hdCb = E('input', { 'type': 'checkbox', 'checked': w.hidden ? 'checked' : null });
						sInp.addEventListener('input', function() { w.ssid = sInp.value.trim(); refreshTopo(); });
						encSel.addEventListener('change', function() {
							w.encryption = encSel.value;
							kInp.disabled = (w.encryption === 'none');
							kInp.placeholder = w.encryption === 'none' ? '开放网络无需密码' : (w.has_key ? '留空保持原无线密码不变' : '设置新密码（8–63 位）');
							refreshTopo();
						});
						kInp.addEventListener('input', function() { w.new_key = kInp.value; refreshTopo(); });
						enCb.addEventListener('change', function() { w.disabled = !enCb.checked; refreshTopo(); });
						hdCb.addEventListener('change', function() { w.hidden = !!hdCb.checked; refreshTopo(); });

						var cardChildren = [
							E('h4', {}, w.band + ' · ' + w.device),
							E('div', { 'class': 'zwz-row' }, [ E('label', {}, 'Wi-Fi 名称 (SSID)'), sInp ]),
							E('div', { 'class': 'zwz-row' }, [ E('label', {}, '加密方式'), encSel ]),
							E('div', { 'class': 'zwz-row' }, [ E('label', {}, '无线密码'), kInp ]),
							E('div', { 'class': 'zwz-switches' }, [
								E('label', { 'class': 'cbi-checkbox' }, [ enCb, E('span', {}, '启用射频') ]),
								E('label', { 'class': 'cbi-checkbox' }, [ hdCb, E('span', {}, '隐藏 SSID') ])
							])
						];

						var radioObj = null;
						for (var ri = 0; ri < draft.radios.length; ri++) {
							if (draft.radios[ri].device === w.device) { radioObj = draft.radios[ri]; break; }
						}
						if (radioObj) {
							var cOpts = COUNTRY_OPTS.slice();
							if (radioObj.country && !cOpts.some(function(c) { return c.value === radioObj.country; }))
								cOpts.unshift({ value: radioObj.country, label: radioObj.country });
							if (!radioObj.country)
								cOpts.unshift({ value: '', label: '保持默认' });
							var cSel = E('select', { 'class': 'cbi-input-select' }, cOpts.map(function(co) {
								return E('option', { 'value': co.value, 'selected': radioObj.country === co.value ? 'selected' : null }, co.label);
							}));
							cSel.addEventListener('change', function() { radioObj.country = cSel.value; refreshTopo(); });

							var chBase = (CHANNEL_BY_BAND[radioObj.band_key] || [ 'auto' ]).slice();
							if (radioObj.channel && chBase.indexOf(radioObj.channel) < 0) chBase.unshift(radioObj.channel);
							var chSel = E('select', { 'class': 'cbi-input-select' }, chBase.map(function(ch) {
								return E('option', { 'value': ch, 'selected': radioObj.channel === ch ? 'selected' : null }, ch === 'auto' ? '自动 (auto)' : ('信道 ' + ch));
							}));
							chSel.addEventListener('change', function() { radioObj.channel = chSel.value; refreshTopo(); });

							var htBase = (HTMODE_BY_BAND[radioObj.band_key] || []).slice();
							if (radioObj.htmode && htBase.indexOf(radioObj.htmode) < 0) htBase.unshift(radioObj.htmode);
							if (!radioObj.htmode) htBase.unshift('');
							var htSel = E('select', { 'class': 'cbi-input-select' }, htBase.map(function(ht) {
								return E('option', { 'value': ht, 'selected': radioObj.htmode === ht ? 'selected' : null }, ht || '保持默认');
							}));
							htSel.addEventListener('change', function() { radioObj.htmode = htSel.value; refreshTopo(); });

							cardChildren.push(E('div', { 'class': 'zwz-radio-grid' }, [
								E('div', { 'class': 'zwz-row' }, [ E('label', {}, '国家码'), cSel ]),
								E('div', { 'class': 'zwz-row' }, [ E('label', {}, '无线信道'), chSel ]),
								E('div', { 'class': 'zwz-row' }, [ E('label', {}, '频宽 (HTMode)'), htSel ])
							]));
						}

						formW.appendChild(E('div', { 'class': 'zwz-card' }, cardChildren));
					});
				}
				stepBody.appendChild(formW);
			} else if (step.id === 'lan') {
				var isSec = (draft.role === 'bypass' || draft.role === 'ap');
				var lip = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': draft.lan_ip });
				var lmk = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': draft.lan_mask });
				var dhcpCb = E('input', {
					'type': 'checkbox',
					'checked': (!isSec && draft.lan_dhcp) ? 'checked' : null,
					'disabled': isSec ? 'disabled' : null
				});
				lip.addEventListener('input', function() { draft.lan_ip = lip.value.trim(); refreshTopo(); });
				lmk.addEventListener('input', function() { draft.lan_mask = lmk.value.trim(); refreshTopo(); });
				dhcpCb.addEventListener('change', function() { draft.lan_dhcp = !!dhcpCb.checked; refreshTopo(); });

				var formL = E('div', { 'class': 'zwz-form' }, [
					E('div', { 'class': 'zwz-row' }, [ E('label', {}, 'LAN 管理 IPv4'), lip ]),
					E('div', { 'class': 'zwz-row' }, [ E('label', {}, '子网掩码'), lmk ]),
					E('label', { 'class': 'cbi-checkbox' }, [ dhcpCb, E('span', {}, isSec ? '旁路由 / AP 模式已自动关闭 LAN DHCP 与 IPv6 RA' : '启用 LAN DHCP 地址分配服务（关闭时将自动停用 IPv6 RA/DHCPv6）') ])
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
			for (var si = 1; si < STEPS.length - 1; si++) {
				var ve = validateStep(si);
				if (ve) { setError(ve); return; }
			}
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

				/* Track A second: LuCI native 90s rollback apply (event-gated onComplete) */
				if (applyBtn) applyBtn.textContent = '正在提交轨道 A（90s 回滚保护）…';
				return self._applyTrackA(plan.netOps, opts);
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
