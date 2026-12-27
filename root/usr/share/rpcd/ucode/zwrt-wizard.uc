'use strict';

import { readfile, access, popen } from 'fs';
import { cursor } from 'uci';

const SYSROOT = getenv('ZWRT_WIZARD_SYSROOT') || '';

function sp(p) {
	return SYSROOT ? (SYSROOT + p) : p;
}

function readTrim(p) {
	let s = readfile(sp(p));
	return s != null ? trim(s) : '';
}

function hasFile(p) {
	return !!access(sp(p), 'r');
}

function isSafeHostname(s) {
	return type(s) == 'string' && length(s) >= 1 && length(s) <= 63 && !!match(s, /^[A-Za-z0-9][A-Za-z0-9._-]*$/);
}

function isSafeTimezone(s) {
	return type(s) == 'string' && length(s) >= 1 && length(s) <= 64 && !!match(s, /^[A-Za-z0-9_\/+-]+$/);
}

function isValidHHMM(s) {
	if (type(s) != 'string' || !match(s, /^[0-9][0-9]:[0-9][0-9]$/))
		return false;
	let parts = split(s, ':');
	let h = int(parts[0]);
	let m = int(parts[1]);
	return h >= 0 && h <= 23 && m >= 0 && m <= 59;
}

function isSafeApn(s) {
	return type(s) == 'string' && length(s) <= 64 && !!match(s, /^[A-Za-z0-9._-]*$/);
}

function runCmd(cmd) {
	if (SYSROOT)
		return 0;
	return system(cmd);
}

function setRootPassword(pw) {
	if (type(pw) != 'string' || length(pw) < 1 || length(pw) > 128)
		return { ok: false, error: 'invalid_password_length' };
	if (index(pw, '\n') >= 0 || index(pw, '\r') >= 0)
		return { ok: false, error: 'invalid_password_chars' };
	if (SYSROOT)
		return { ok: true, mocked: true };
	let fd = popen('chpasswd 2>/dev/null', 'w');
	if (!fd)
		return { ok: false, error: 'chpasswd_unavailable' };
	fd.write('root:' + pw + '\n');
	let rc = fd.close();
	return { ok: rc == 0, error: rc == 0 ? null : 'chpasswd_failed' };
}

function joinDns(v) {
	if (type(v) == 'array') {
		let out = [];
		for (let item in v) {
			let s = trim('' + (item || ''));
			if (length(s) > 0) push(out, s);
		}
		return join(' ', out);
	}
	return trim('' + (v || ''));
}

function collectStatus() {
	let c = cursor();
	let completed = (c.get('zwrt_wizard', 'main', 'completed') == '1');
	let auto_prompt = (c.get('zwrt_wizard', 'main', 'auto_prompt') != '0');
	let saved_role = '' + (c.get('zwrt_wizard', 'main', 'role') || '');

	let hostname = '';
	let zonename = 'Asia/Shanghai';
	let timezone = 'CST-8';
	c.foreach('system', 'system', function(s) {
		if (!length(hostname) && s.hostname) hostname = '' + s.hostname;
		if (s.zonename) zonename = '' + s.zonename;
		if (s.timezone) timezone = '' + s.timezone;
	});
	if (!length(hostname))
		hostname = readTrim('/proc/sys/kernel/hostname') || 'ZWRT';

	let board_name = readTrim('/tmp/sysinfo/board_name') || 'generic';
	let model = readTrim('/tmp/sysinfo/model') || 'ZWRT Router';
	let build_tag = readTrim('/etc/ap3000m-build.tag') || readTrim('/etc/zwrt-build.tag') || '';

	let lan = {
		ipaddr: '' + (c.get('network', 'lan', 'ipaddr') || '192.168.1.1'),
		netmask: '' + (c.get('network', 'lan', 'netmask') || '255.255.255.0'),
		dhcp_enabled: (c.get('dhcp', 'lan', 'ignore') != '1'),
		gateway: '' + (c.get('network', 'lan', 'gateway') || ''),
		dns: joinDns(c.get('network', 'lan', 'dns')),
		ra: '' + (c.get('dhcp', 'lan', 'ra') || ''),
		dhcpv6: '' + (c.get('dhcp', 'lan', 'dhcpv6') || ''),
		ndp: '' + (c.get('dhcp', 'lan', 'ndp') || '')
	};

	let wan = {
		proto: '' + (c.get('network', 'wan', 'proto') || 'dhcp'),
		username: '' + (c.get('network', 'wan', 'username') || ''),
		has_password: length('' + (c.get('network', 'wan', 'password') || '')) > 0,
		ipaddr: '' + (c.get('network', 'wan', 'ipaddr') || ''),
		netmask: '' + (c.get('network', 'wan', 'netmask') || '255.255.255.0'),
		gateway: '' + (c.get('network', 'wan', 'gateway') || ''),
		dns: joinDns(c.get('network', 'wan', 'dns')),
		peerdns: (c.get('network', 'wan', 'peerdns') != '0')
	};

	let has_wan6 = (c.get('network', 'wan6') != null);
	let wan6_proto = has_wan6 ? ('' + (c.get('network', 'wan6', 'proto') || 'dhcpv6')) : '';
	let wan6_disabled = has_wan6 ? (c.get('network', 'wan6', 'disabled') == '1') : false;
	let ipv6_mode = 'auto';
	if ((lan.ra == 'disabled' && lan.dhcpv6 == 'disabled') || (has_wan6 && wan6_disabled))
		ipv6_mode = 'disabled';
	else if (lan.ra == 'relay' || lan.dhcpv6 == 'relay')
		ipv6_mode = 'relay';

	let ipv6 = {
		has_wan6,
		wan6_proto,
		wan6_disabled,
		mode: ipv6_mode
	};

	let role = 'main';
	if (!lan.dhcp_enabled && length(lan.gateway) > 0)
		role = (saved_role == 'ap') ? 'ap' : 'bypass';

	let radioBand = {};
	let radios = [];
	c.foreach('wireless', 'wifi-device', function(d) {
		let b = lc('' + (d.band || ''));
		let band_key = (b == '5g') ? '5g' : (b == '6g' ? '6g' : '2g');
		let band_lbl = (band_key == '5g') ? '5 GHz' : (band_key == '6g' ? '6 GHz' : '2.4 GHz');
		radioBand[d['.name']] = band_lbl;
		push(radios, {
			device: d['.name'],
			band: band_lbl,
			band_key,
			country: '' + (d.country || ''),
			channel: '' + (d.channel || 'auto'),
			htmode: '' + (d.htmode || '')
		});
	});

	let wifi = [];
	c.foreach('wireless', 'wifi-iface', function(s) {
		if (s.mode && s.mode != 'ap')
			return;
		let dev = '' + (s.device || '');
		push(wifi, {
			section: s['.name'],
			device: dev,
			band: radioBand[dev] || dev,
			ssid: '' + (s.ssid || ''),
			encryption: '' + (s.encryption || 'psk2'),
			has_key: length('' + (s.key || '')) > 0,
			hidden: (s.hidden == '1'),
			disabled: (s.disabled == '1')
		});
	});

	let has_modem = hasFile('/usr/sbin/fm350d') || hasFile('/etc/config/fm350');
	let has_led = hasFile('/usr/bin/zwrt-ledsched') || hasFile('/etc/config/zwrt_dash');
	let has_fan = hasFile('/usr/bin/zwrt-fanctl') || hasFile('/etc/config/zwrt_fancontrol');

	let modem = {
		present: has_modem,
		apn: has_modem ? ('' + (c.get('fm350', 'main', 'apn') || '')) : '',
		auto_apn: has_modem ? (c.get('fm350', 'main', 'auto_apn') != '0') : true
	};

	let led = {
		present: has_led,
		enabled: has_led ? (c.get('zwrt_dash', 'led', 'enabled') == '1') : false,
		start_time: has_led ? ('' + (c.get('zwrt_dash', 'led', 'start_time') || '23:00')) : '23:00',
		end_time: has_led ? ('' + (c.get('zwrt_dash', 'led', 'end_time') || '07:00')) : '07:00'
	};

	let fan = {
		present: has_fan,
		mode: has_fan ? ('' + (c.get('zwrt_fancontrol', 'settings', 'mode') || 'auto')) : 'auto'
	};

	return {
		ok: true,
		version: '1.2.0',
		completed,
		auto_prompt,
		role,
		system: { board_name, model, hostname, zonename, timezone, build_tag },
		lan,
		wan,
		ipv6,
		radios,
		wifi,
		capabilities: { modem: has_modem, led: has_led, fan: has_fan },
		modem,
		led,
		fan
	};
}

const methods = {
	status: {
		call: function() {
			return collectStatus();
		}
	},

	mark_done: {
		args: { completed: true, auto_prompt: true },
		call: function(req) {
			let c = cursor();
			c.set('zwrt_wizard', 'main', 'wizard');
			if (req.args.completed != null)
				c.set('zwrt_wizard', 'main', 'completed', req.args.completed ? '1' : '0');
			if (req.args.auto_prompt != null)
				c.set('zwrt_wizard', 'main', 'auto_prompt', req.args.auto_prompt ? '1' : '0');
			c.commit('zwrt_wizard');
			return {
				ok: true,
				completed: (c.get('zwrt_wizard', 'main', 'completed') == '1'),
				auto_prompt: (c.get('zwrt_wizard', 'main', 'auto_prompt') != '0')
			};
		}
	},

	apply_safe: {
		args: { payload: {} },
		call: function(req) {
			let p = req.args && req.args.payload;
			if (type(p) != 'object')
				return { ok: false, error: 'invalid_payload' };

			let c = cursor();
			let applied = [];

			if (type(p.hostname) == 'string' && length(trim(p.hostname)) > 0) {
				let hn = trim(p.hostname);
				if (!isSafeHostname(hn))
					return { ok: false, error: 'invalid_hostname' };
				let sysSec = null;
				c.foreach('system', 'system', function(s) {
					if (!sysSec) sysSec = s['.name'];
				});
				if (sysSec) {
					c.set('system', sysSec, 'hostname', hn);
					if (type(p.zonename) == 'string' && isSafeTimezone(p.zonename))
						c.set('system', sysSec, 'zonename', p.zonename);
					if (type(p.timezone) == 'string' && isSafeTimezone(p.timezone))
						c.set('system', sysSec, 'timezone', p.timezone);
					c.commit('system');
					runCmd('/etc/init.d/system reload >/dev/null 2>&1');
					push(applied, 'system');
				}
			}

			if (type(p.password) == 'string' && length(p.password) > 0) {
				let pwRes = setRootPassword(p.password);
				if (!pwRes.ok)
					return pwRes;
				push(applied, 'password');
			}

			if (type(p.modem) == 'object' && (hasFile('/usr/sbin/fm350d') || hasFile('/etc/config/fm350'))) {
				let apn = trim('' + (p.modem.apn || ''));
				if (!isSafeApn(apn))
					return { ok: false, error: 'invalid_apn' };
				c.set('fm350', 'main', 'auto_apn', p.modem.auto_apn === false ? '0' : '1');
				if (length(apn) > 0 || p.modem.auto_apn === false)
					c.set('fm350', 'main', 'apn', apn);
				c.commit('fm350');
				runCmd('/etc/init.d/fm350d reload >/dev/null 2>&1');
				push(applied, 'modem');
			}

			if (type(p.led) == 'object' && (hasFile('/usr/bin/zwrt-ledsched') || hasFile('/etc/config/zwrt_dash'))) {
				let st = '' + (p.led.start_time || '23:00');
				let et = '' + (p.led.end_time || '07:00');
				if (!isValidHHMM(st) || !isValidHHMM(et))
					return { ok: false, error: 'invalid_led_time' };
				c.set('zwrt_dash', 'led', 'ledsched');
				c.set('zwrt_dash', 'led', 'enabled', p.led.enabled ? '1' : '0');
				c.set('zwrt_dash', 'led', 'start_time', st);
				c.set('zwrt_dash', 'led', 'end_time', et);
				c.commit('zwrt_dash');
				runCmd('/usr/bin/zwrt-ledsched sync-cron >/dev/null 2>&1; /usr/bin/zwrt-ledsched apply >/dev/null 2>&1');
				push(applied, 'led');
			}

			if (type(p.fan) == 'object' && (hasFile('/usr/bin/zwrt-fanctl') || hasFile('/etc/config/zwrt_fancontrol'))) {
				let mode = '' + (p.fan.mode || 'auto');
				if (mode != 'auto' && mode != 'silent' && mode != 'performance' && mode != 'manual')
					return { ok: false, error: 'invalid_fan_mode' };
				c.set('zwrt_fancontrol', 'settings', 'mode', mode);
				c.commit('zwrt_fancontrol');
				runCmd('/etc/init.d/zwrt-fancontrol reload >/dev/null 2>&1');
				push(applied, 'fan');
			}

			if (p.mark_done !== false) {
				c.set('zwrt_wizard', 'main', 'wizard');
				c.set('zwrt_wizard', 'main', 'completed', '1');
				c.commit('zwrt_wizard');
				push(applied, 'wizard_done');
			}

			return { ok: true, applied };
		}
	}
};

return { 'luci.zwrt_wizard': methods };
