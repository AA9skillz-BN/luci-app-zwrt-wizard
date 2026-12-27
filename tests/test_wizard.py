"""Automated regression tests for standalone AA9skillz-BN/luci-app-zwrt-wizard."""
import json
import os
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
NODE = shutil.which("node")
MAKE = shutil.which("make")
UCODE = os.environ.get("UCODE_TEST_BIN") or shutil.which("ucode")
UCODE_LIB = os.environ.get("UCODE_LIB_DIR")


class ZwrtWizardTests(unittest.TestCase):
    def test_package_layout_contracts_and_syntax(self):
        makefile = (ROOT / "Makefile").read_text(encoding="utf-8")
        self.assertIn("PKG_NAME:=luci-app-zwrt-wizard", makefile)
        self.assertIn("PKG_VERSION:=1.2.0", makefile)
        self.assertIn("PKGARCH:=all", makefile)
        self.assertNotIn("$$f", makefile)

        css = (ROOT / "htdocs/luci-static/resources/zwrt-wizard/wizard.css").read_text(encoding="utf-8")
        clean_css = re.sub(r"/\*[\s\S]*?\*/", "", css)
        self.assertEqual(clean_css.count("{"), clean_css.count("}"))
        self.assertIn(':root[data-theme="dark"] .zwz-shell', css)
        self.assertIn("prefers-reduced-motion: reduce", css)
        self.assertIn('html[data-aurora-motion="off"]', css)

        menu = json.loads((ROOT / "root/usr/share/luci/menu.d/luci-app-zwrt-wizard.json").read_text(encoding="utf-8"))
        self.assertEqual(menu["admin/system/zwrt-wizard"]["action"]["path"], "zwrt-wizard/launcher")

        acl = json.loads((ROOT / "root/usr/share/rpcd/acl.d/luci-app-zwrt-wizard.json").read_text(encoding="utf-8"))
        self.assertIn("status", acl["luci-app-zwrt-wizard"]["read"]["ubus"]["luci.zwrt_wizard"])
        self.assertIn("apply_safe", acl["luci-app-zwrt-wizard"]["write"]["ubus"]["luci.zwrt_wizard"])

        modal_js = (ROOT / "htdocs/luci-static/resources/zwrt-wizard/modal.js").read_text(encoding="utf-8")
        self.assertIn("'require baseclass'", modal_js)
        self.assertIn("ui.changes.apply(true)", modal_js)
        self.assertIn("uci-applied", modal_js)
        self.assertIn("uci-rollback", modal_js)
        self.assertIn("?v=1.2.0", modal_js)
        self.assertIn("zwrt:open-wizard", modal_js)
        self.assertIn("computeTopologyModel", modal_js)

        launcher_js = (ROOT / "htdocs/luci-static/resources/view/zwrt-wizard/launcher.js").read_text(encoding="utf-8")
        self.assertIn("computeTopologyModel", launcher_js)
        self.assertIn("renderTopologySvg", launcher_js)
        self.assertIn("?v=1.2.0", launcher_js)

        uc = (ROOT / "root/usr/share/rpcd/ucode/zwrt-wizard.uc").read_text(encoding="utf-8")
        self.assertNotIn("(?:", uc)
        self.assertNotIn("/\\x00/", uc)
        self.assertNotRegex(uc, r"/[^/\n]*(\+\?|\*\?|\?\?)[^/\n]*/", "ucode uses POSIX ERE")
        self.assertNotRegex(uc, r"/[^/\n]*(?<!\\)\[[^\]\n]*\\[sdwSDW][^\]\n]*\][^/\n]*/", "ucode ERE forbids \\s in [...]")
        self.assertNotRegex(uc, r"\.(toUpperCase|toLowerCase|startsWith|endsWith|includes)\(", "ucode has no JS string methods")
        self.assertIn("version: '1.2.0'", uc)

        if NODE:
            for rel in (
                "htdocs/luci-static/resources/zwrt-wizard/modal.js",
                "htdocs/luci-static/resources/view/zwrt-wizard/launcher.js",
            ):
                res = subprocess.run([NODE, "--check", str(ROOT / rel)], capture_output=True, text=True)
                self.assertEqual(res.returncode, 0, f"{rel}: {res.stderr}")

    @unittest.skipUnless(MAKE, "GNU make required")
    def test_makefile_openwrt_install_harness(self):
        with tempfile.TemporaryDirectory() as tmp:
            td = Path(tmp)
            inc = td / "include"
            inc.mkdir()
            stage = td / "stage"
            stage.mkdir()
            (td / "rules.mk").write_text(
                "INSTALL_DIR:=install -d -m 0755\nINSTALL_DATA:=install -m 0644\n"
                "INSTALL_CONF:=install -m 0600\nINSTALL_BIN:=install -m 0755\n",
                encoding="utf-8",
            )
            (inc / "package.mk").write_text(
                "define BuildPackage\ntest-install:\n\t$(call Package/$(1)/install,$(STAGE_DIR))\nendef\n",
                encoding="utf-8",
            )
            res = subprocess.run(
                [MAKE, "-C", str(ROOT), f"TOPDIR={td}", f"INCLUDE_DIR={inc}", f"STAGE_DIR={stage}", "test-install"],
                capture_output=True,
                text=True,
            )
            self.assertEqual(res.returncode, 0, res.stderr + res.stdout)
            for rel in (
                "www/luci-static/resources/zwrt-wizard/modal.js",
                "www/luci-static/resources/zwrt-wizard/wizard.css",
                "www/luci-static/resources/view/zwrt-wizard/launcher.js",
                "usr/share/luci/menu.d/luci-app-zwrt-wizard.json",
                "usr/share/rpcd/acl.d/luci-app-zwrt-wizard.json",
                "usr/share/rpcd/ucode/zwrt-wizard.uc",
                "etc/config/zwrt_wizard",
                "lib/upgrade/keep.d/luci-app-zwrt-wizard",
            ):
                self.assertTrue((stage / rel).is_file(), rel)

    @unittest.skipUnless(UCODE, "ucode runtime required")
    def test_ucode_rpcd_status_and_dual_track_safe_apply(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            lib = root / "lib"
            lib.mkdir()
            (lib / "uci.uc").write_text(
                """'use strict';
let store = {
	zwrt_wizard: { main: { '.type': 'wizard', completed: '0', auto_prompt: '1' } },
	system: { cfg01: { '.type': 'system', hostname: 'AP3000M', zonename: 'Asia/Shanghai', timezone: 'CST-8' } },
	network: {
		lan: { ipaddr: '192.168.10.1', netmask: '255.255.255.0', gateway: '', dns: [] },
		wan: { proto: 'dhcp', dns: ['223.5.5.5', '119.29.29.29'], peerdns: '0' },
		wan6: { proto: 'dhcpv6', disabled: '0' }
	},
	dhcp: { lan: { ignore: '0', ra: 'server', dhcpv6: 'server', ndp: '' } },
	wireless: {
		radio1: { '.type': 'wifi-device', band: '5g', country: 'CN', channel: '36', htmode: 'HE160' },
		ap1: { '.type': 'wifi-iface', device: 'radio1', mode: 'ap', ssid: 'ZWRT-5G', key: 'TopSecret123', encryption: 'sae-mixed', hidden: '0', disabled: '0' }
	},
	fm350: { main: { apn: 'ctnet', auto_apn: '1' } },
	zwrt_dash: { led: { '.type': 'ledsched', enabled: '0', start_time: '23:00', end_time: '07:00' } },
	zwrt_fancontrol: { settings: { mode: 'auto' } }
};
export function cursor() {
	return {
		get: (p, s, o) => {
			if (!store[p] || !store[p][s]) return null;
			if (o == null) return store[p][s]['.type'] || 'interface';
			return store[p][s][o];
		},
		set: (p, s, o, v) => {
			if (!store[p]) store[p] = {};
			if (!store[p][s]) store[p][s] = {};
			if (v == null) store[p][s]['.type'] = o;
			else store[p][s][o] = v;
		},
		commit: () => true,
		foreach: (p, t, cb) => {
			if (!store[p]) return;
			for (let k in keys(store[p])) {
				if (store[p][k]['.type'] == t) {
					let cp = { '.name': k };
					for (let fk in keys(store[p][k])) cp[fk] = store[p][k][fk];
					cb(cp);
				}
			}
		}
	};
};
""",
                encoding="utf-8",
            )
            sr = root / "sr"
            for rel, txt in (
                ("tmp/sysinfo/board_name", "airpi,ap3000m\n"),
                ("tmp/sysinfo/model", "AirPi AP3000M\n"),
                ("usr/sbin/fm350d", "#!/bin/sh\n"),
                ("usr/bin/zwrt-ledsched", "#!/bin/sh\n"),
                ("usr/bin/zwrt-fanctl", "#!/bin/sh\n"),
            ):
                p = sr / rel
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_text(txt, encoding="utf-8")

            harness = root / "run.uc"
            harness.write_text(
                f"""'use strict';
let fn = loadfile('{ROOT / "root/usr/share/rpcd/ucode/zwrt-wizard.uc"}', {{ raw_mode: true }});
let mod = fn()['luci.zwrt_wizard'];
let st = mod.status.call();
let bad = mod.apply_safe.call({{ args: {{ payload: {{ hostname: 'bad host!' }} }} }});
let ok = mod.apply_safe.call({{ args: {{ payload: {{
	hostname: 'ZWRT-Pro',
	zonename: 'Asia/Shanghai',
	timezone: 'CST-8',
	password: 'NewPassword99',
	modem: {{ auto_apn: false, apn: 'cmnet' }},
	led: {{ enabled: true, start_time: '23:30', end_time: '06:30' }},
	fan: {{ mode: 'silent' }}
}} }} }});
let after = mod.status.call();
print(sprintf('%J\\n', {{ st, bad, ok, after }}));
""",
                encoding="utf-8",
            )
            cmd = [UCODE, "-L", str(lib)]
            if UCODE_LIB:
                cmd += ["-L", UCODE_LIB]
            cmd.append(str(harness))
            res = subprocess.run(cmd, capture_output=True, text=True, env=dict(os.environ, ZWRT_WIZARD_SYSROOT=str(sr)))
            self.assertEqual(res.returncode, 0, res.stderr + res.stdout)
            out = json.loads(res.stdout)
            self.assertTrue(out["st"]["ok"])
            self.assertEqual(out["st"]["version"], "1.2.0")
            self.assertEqual(out["st"]["role"], "main")
            self.assertEqual(out["st"]["wan"]["dns"], "223.5.5.5 119.29.29.29")
            self.assertFalse(out["st"]["wan"]["peerdns"])
            self.assertTrue(out["st"]["ipv6"]["has_wan6"])
            self.assertEqual(out["st"]["ipv6"]["mode"], "auto")
            self.assertEqual(out["st"]["lan"]["ra"], "server")
            self.assertEqual(out["st"]["radios"][0]["device"], "radio1")
            self.assertEqual(out["st"]["radios"][0]["band_key"], "5g")
            self.assertEqual(out["st"]["radios"][0]["country"], "CN")
            self.assertEqual(out["st"]["radios"][0]["htmode"], "HE160")
            self.assertFalse(out["st"]["completed"])
            self.assertNotIn("key", out["st"]["wifi"][0], "must never return plaintext wifi key")
            self.assertTrue(out["st"]["wifi"][0]["has_key"])
            self.assertFalse(out["bad"]["ok"])
            self.assertTrue(out["ok"]["ok"])
            self.assertIn("system", out["ok"]["applied"])
            self.assertIn("password", out["ok"]["applied"])
            self.assertIn("modem", out["ok"]["applied"])
            self.assertIn("led", out["ok"]["applied"])
            self.assertIn("fan", out["ok"]["applied"])
            self.assertTrue(out["after"]["completed"])
            self.assertEqual(out["after"]["system"]["hostname"], "ZWRT-Pro")

    @unittest.skipUnless(NODE, "node required")
    def test_v110_js_step_rail_and_live_topology_preview(self):
        js_path = (ROOT / "htdocs/luci-static/resources/zwrt-wizard/modal.js").as_posix()
        script = f"""
const fs = require('fs');
const assert = require('assert');
const src = fs.readFileSync({json.dumps(js_path)}, 'utf8').replace(/^'require .*';$/gm, '');
const baseclass = {{ extend: (obj) => obj }};
const uci = {{ load: () => Promise.resolve(), set: () => {{}}, save: () => Promise.resolve() }};
const rpc = {{ declare: () => () => Promise.resolve({{}}) }};
const ui = {{ changes: {{ apply: () => Promise.resolve() }} }};
const L = {{ resource: (p) => p }};
const E = () => ({{}});
const mod = new Function('baseclass', 'uci', 'rpc', 'ui', 'L', 'E', src)(baseclass, uci, rpc, ui, L, E);

assert.strictEqual(typeof mod.escHtml, 'function');
assert.strictEqual(typeof mod.buildStepRailSvg, 'function');
assert.strictEqual(typeof mod.computeTopologyModel, 'function');
assert.strictEqual(typeof mod.renderTopologySvg, 'function');

// 1) 6-step SVG connector rail
const railSvg = mod.buildStepRailSvg(3, 6);
assert.ok(railSvg.includes('<svg') && !railSvg.includes('NaN'));
assert.strictEqual((railSvg.match(/✓/g) || []).length, 3);

const orig = {{
  system: {{ hostname: 'AP3000M', model: 'AirPi AP3000M', zonename: 'Asia/Shanghai', timezone: 'CST-8' }},
  lan: {{ ipaddr: '192.168.10.1', netmask: '255.255.255.0', dhcp_enabled: true }},
  wan: {{ proto: 'dhcp', username: '', has_password: false, ipaddr: '', netmask: '255.255.255.0', gateway: '' }},
  wifi: [
    {{ section: 'ap1', device: 'radio1', band: '5 GHz', ssid: 'ZWRT-5G', has_key: true, hidden: false, disabled: false }},
    {{ section: 'ap0', device: 'radio0', band: '2.4 GHz', ssid: 'ZWRT-2G', has_key: true, hidden: false, disabled: false }}
  ],
  capabilities: {{ modem: true, led: true, fan: true }},
  modem: {{ present: true, auto_apn: true, apn: '' }},
  led: {{ present: true, enabled: false, start_time: '23:00', end_time: '07:00' }},
  fan: {{ present: true, mode: 'auto' }}
}};

// 2) Launcher read-only mode (draft == null)
const ro = mod.computeTopologyModel(orig, null);
assert.strictEqual(ro.uplinks.length, 2);
assert.strictEqual(ro.router.changed, false);
assert.strictEqual(ro.router.lanIpValid, true);
assert.strictEqual(ro.downlinks.length, 3); // LAN + 2 APs
const roSvg = mod.renderTopologySvg(ro);
assert.ok(roSvg.includes('<svg') && roSvg.includes('overflow="hidden"') && !roSvg.includes('NaN'));

// 3) Live draft mode with secrets, partial IPv4, XSS, disabled/hidden APs
const draft = {{
  hostname: 'ZWRT-<img src=x>',
  zonename: 'Asia/Shanghai', timezone: 'CST-8',
  password: 'SuperSecretRoot!', password2: 'SuperSecretRoot!',
  wan_proto: 'pppoe', wan_user: 'user01', wan_pass: 'SuperSecretPPPoE!',
  wan_ip: '', wan_mask: '255.255.255.0', wan_gw: '',
  modem_auto_apn: false, modem_apn: 'cmnet',
  wifi: [
    {{ section: 'ap1', device: 'radio1', band: '5 GHz', ssid: '<b>Fast5G</b>', has_key: true, new_key: 'SuperSecretWifi!', hidden: true, disabled: false }},
    {{ section: 'ap0', device: 'radio0', band: '2.4 GHz', ssid: 'ZWRT-2G', has_key: true, new_key: '', hidden: false, disabled: true }}
  ],
  lan_ip: '192.168.1.', lan_mask: '255.255.255.0', lan_dhcp: true,
  led_enabled: true, led_start: '23:00', led_end: '07:00', fan_mode: 'silent'
}};
const live = mod.computeTopologyModel(orig, draft);
assert.strictEqual(live.router.changed, true);
assert.strictEqual(live.router.lanIpValid, false);
assert.strictEqual(live.uplinks[0].changed, true);
assert.strictEqual(live.uplinks[1].changed, true);
assert.strictEqual(live.downlinks[1].changed, true);
assert.strictEqual(live.downlinks[1].keyChanged, true);
assert.strictEqual(live.downlinks[2].disabled, true);
const liveSvg = mod.renderTopologySvg(live);
assert.ok(liveSvg.includes('⚠') && liveSvg.includes('已停用') && liveSvg.includes('待变更'));
assert.ok(!liveSvg.includes('SuperSecretRoot!') && !liveSvg.includes('SuperSecretPPPoE!') && !liveSvg.includes('SuperSecretWifi!'));
assert.ok(!liveSvg.includes('<img') && !liveSvg.includes('<b>'));

// 4) Zero-Wi-Fi soft-router
const softOrig = Object.assign({{}}, orig, {{ wifi: [], capabilities: {{ modem: false, led: false, fan: false }} }});
const softM = mod.computeTopologyModel(softOrig, null);
assert.strictEqual(softM.uplinks.length, 1);
assert.strictEqual(softM.downlinks.length, 1);
assert.ok(!mod.renderTopologySvg(softM).includes('NaN'));

// 5) >3 Wi-Fi APs overflow folding
const manyWifi = Object.assign({{}}, orig, {{
  wifi: [1, 2, 3, 4, 5].map(n => ({{ section: 'ap' + n, device: 'r' + n, band: '5 GHz', ssid: 'SSID-' + n, has_key: true, hidden: false, disabled: false }}))
}});
const manyM = mod.computeTopologyModel(manyWifi, null);
assert.ok(manyM.downlinks.some(d => d.label.includes('+2 个无线接口')));
assert.ok(!mod.renderTopologySvg(manyM).includes('NaN'));

// 6) Final review fix (Important #8): clearing lan_ip completely ("") must NOT fall back to 192.168.1.1
const emptyIpDraft = Object.assign({{}}, draft, {{ lan_ip: '' }});
const emptyIpM = mod.computeTopologyModel(orig, emptyIpDraft);
assert.strictEqual(emptyIpM.router.lanIp, '');
assert.strictEqual(emptyIpM.router.lanIpValid, false);
assert.ok(mod.renderTopologySvg(emptyIpM).includes('⚠'));
console.log('wizard-viz-ok');
"""
        res = subprocess.run([NODE, "-e", script], capture_output=True, text=True)
        self.assertEqual(res.returncode, 0, res.stderr + res.stdout)
        self.assertIn("wizard-viz-ok", res.stdout)

    @unittest.skipUnless(NODE, "node required")
    def test_v120_modes_ipv6_wan_dns_odhcpd_wifi_and_track_a_event_race(self):
        js_path = (ROOT / "htdocs/luci-static/resources/zwrt-wizard/modal.js").as_posix()
        script = f"""
const fs = require('fs');
const assert = require('assert');
const src = fs.readFileSync({json.dumps(js_path)}, 'utf8').replace(/^'require .*';$/gm, '');

// Minimal DOM & event-bus harness to verify applyAll() Track A event gating
function makeNode(tag, attrs, children) {{
  const listeners = {{}};
  const node = {{
    tagName: String(tag || 'div').toUpperCase(),
    attrs: Object.assign({{}}, attrs || {{}}),
    children: [],
    style: {{}},
    value: (attrs && attrs.value != null) ? String(attrs.value) : '',
    checked: !!(attrs && attrs.checked),
    disabled: !!(attrs && attrs.disabled),
    hidden: !!(attrs && attrs.hidden),
    textContent: '',
    innerHTML: '',
    parentNode: null,
    addEventListener(ev, fn) {{ (listeners[ev] = listeners[ev] || []).push(fn); }},
    removeEventListener(ev, fn) {{ listeners[ev] = (listeners[ev] || []).filter(f => f !== fn); }},
    dispatch(ev, obj) {{ (listeners[ev] || []).slice().forEach(f => f.call(node, obj || {{ type: ev }})); }},
    getAttribute(k) {{ return this.attrs[k] != null ? String(this.attrs[k]) : null; }},
    appendChild(c) {{
      if (c && typeof c === 'object') {{ c.parentNode = this; this.children.push(c); }}
      return c;
    }},
    removeChild(c) {{ this.children = this.children.filter(x => x !== c); if (c) c.parentNode = null; }},
    querySelector(sel) {{
      const m = sel.match(/^\\[([^=]+)="([^"]+)"\\]$/);
      if (!m) return null;
      const walk = (n) => {{
        if (n.attrs && String(n.attrs[m[1]]) === m[2]) return n;
        for (const ch of (n.children || [])) {{
          const hit = walk(ch);
          if (hit) return hit;
        }}
        return null;
      }};
      return walk(this);
    }}
  }};
  if (attrs && typeof attrs.click === 'function') node.addEventListener('click', attrs.click);
  const flat = (x) => {{
    if (Array.isArray(x)) x.forEach(flat);
    else if (x && typeof x === 'object') node.appendChild(x);
    else if (typeof x === 'string') node.textContent += x;
  }};
  flat(children);
  return node;
}}

const docListeners = {{}};
global.document = {{
  head: makeNode('head'),
  body: makeNode('body'),
  getElementById: () => null,
  createElement: (t) => makeNode(t),
  addEventListener(ev, fn) {{ (docListeners[ev] = docListeners[ev] || []).push(fn); }},
  removeEventListener(ev, fn) {{ docListeners[ev] = (docListeners[ev] || []).filter(f => f !== fn); }},
  dispatchEvent(ev) {{ (docListeners[ev.type] || []).slice().forEach(f => f(ev)); }}
}};
const toasts = [];
global.window = {{ zwToast: (msg, lvl) => toasts.push({{ msg, lvl }}), addEventListener: () => {{}} }};

const baseOrig = {{
  ok: true,
  version: '1.2.0',
  role: 'main',
  system: {{ hostname: 'AP3000M', model: 'AirPi AP3000M', zonename: 'Asia/Shanghai', timezone: 'CST-8' }},
  lan: {{ ipaddr: '192.168.10.1', netmask: '255.255.255.0', dhcp_enabled: true, gateway: '', dns: '', ra: 'server', dhcpv6: 'server', ndp: '' }},
  wan: {{ proto: 'dhcp', username: '', has_password: false, ipaddr: '', netmask: '255.255.255.0', gateway: '', dns: '', peerdns: true }},
  ipv6: {{ has_wan6: true, wan6_proto: 'dhcpv6', wan6_disabled: false, mode: 'auto' }},
  radios: [
    {{ device: 'radio1', band: '5 GHz', band_key: '5g', country: 'CN', channel: '36', htmode: 'HE80' }},
    {{ device: 'radio0', band: '2.4 GHz', band_key: '2g', country: 'CN', channel: '6', htmode: 'HE20' }}
  ],
  wifi: [
    {{ section: 'ap1', device: 'radio1', band: '5 GHz', ssid: 'ZWRT-5G', encryption: 'sae-mixed', has_key: true, hidden: false, disabled: false }},
    {{ section: 'ap0', device: 'radio0', band: '2.4 GHz', ssid: 'ZWRT-2G', encryption: 'psk2', has_key: true, hidden: false, disabled: false }}
  ],
  capabilities: {{ modem: false, led: false, fan: false }},
  modem: {{ present: false, auto_apn: true, apn: '' }},
  led: {{ present: false, enabled: false, start_time: '23:00', end_time: '07:00' }},
  fan: {{ present: false, mode: 'auto' }}
}};

const uciCalls = [];
const rpcCalls = [];
let applyCalls = 0;
const baseclass = {{ extend: (obj) => obj }};
const uci = {{
  load: (c) => Promise.resolve(c),
  set: (c, s, o, v) => uciCalls.push({{ action: 'set', c, s, o, v }}),
  unset: (c, s, o) => uciCalls.push({{ action: 'unset', c, s, o }}),
  save: () => Promise.resolve()
}};
const rpc = {{
  declare: (spec) => (...args) => {{
    rpcCalls.push({{ method: spec.method, args }});
    if (spec.method === 'status') return Promise.resolve(baseOrig);
    return Promise.resolve({{ ok: true, applied: [] }});
  }}
}};
const ui = {{
  changes: {{
    apply: () => {{ applyCalls++; return Promise.resolve(); }}
  }}
}};
const L = {{ resource: (p) => p }};
const E = makeNode;
const mod = new Function('baseclass', 'uci', 'rpc', 'ui', 'L', 'E', src)(baseclass, uci, rpc, ui, L, E);

function makeDraft(overrides) {{
  return Object.assign({{
    role: 'main',
    hostname: 'AP3000M', zonename: 'Asia/Shanghai', timezone: 'CST-8', password: '', password2: '',
    wan_proto: 'dhcp', wan_user: '', wan_pass: '', wan_ip: '', wan_mask: '255.255.255.0', wan_gw: '', wan_dns: '',
    ipv6_mode: 'auto',
    lan_ip: '192.168.10.1', lan_mask: '255.255.255.0', lan_dhcp: true, lan_gateway: '', lan_dns: '',
    modem_auto_apn: true, modem_apn: '', unified_wifi_key: '',
    radios: baseOrig.radios.map(r => Object.assign({{}}, r)),
    wifi: baseOrig.wifi.map(w => Object.assign({{}}, w, {{ new_key: '' }})),
    led_enabled: false, led_start: '23:00', led_end: '07:00', fan_mode: 'auto'
  }}, overrides || {{}});
}}

// 1) Bypass mode: gateway, lan_dns, dhcp ignore + odhcpd suppression + wan6 disabled + atomic Track A role/completed
const bypassPlan = mod.buildPlan(baseOrig, makeDraft({{
  role: 'bypass', lan_ip: '192.168.10.2', lan_gateway: '192.168.10.1', lan_dns: '192.168.10.1', lan_dhcp: false
}}));
const hasOp = (plan, action, cfg, sec, opt, val) => plan.netOps.some(op =>
  (op.action || 'set') === action && op.cfg === cfg && op.sec === sec && op.opt === opt &&
  (action === 'unset' || JSON.stringify(op.val) === JSON.stringify(val))
);
assert.ok(hasOp(bypassPlan, 'set', 'network', 'lan', 'gateway', '192.168.10.1'));
assert.ok(hasOp(bypassPlan, 'set', 'network', 'lan', 'dns', ['192.168.10.1']));
assert.ok(hasOp(bypassPlan, 'set', 'dhcp', 'lan', 'ignore', '1'));
assert.ok(hasOp(bypassPlan, 'set', 'dhcp', 'lan', 'ra', 'disabled'));
assert.ok(hasOp(bypassPlan, 'set', 'dhcp', 'lan', 'dhcpv6', 'disabled'));
assert.ok(hasOp(bypassPlan, 'set', 'dhcp', 'lan', 'ndp', 'disabled'));
assert.ok(hasOp(bypassPlan, 'set', 'network', 'wan6', 'disabled', '1'));
assert.strictEqual(bypassPlan.safePayload.mark_done, false, 'Track A owns completed/role when netOps non-empty');
assert.ok(hasOp(bypassPlan, 'set', 'zwrt_wizard', 'main', 'role', 'bypass'));
assert.ok(hasOp(bypassPlan, 'set', 'zwrt_wizard', 'main', 'completed', '1'));

// Clearing lan_dns in bypass emits explicit unset
const origBypass = Object.assign({{}}, baseOrig, {{
  role: 'bypass',
  lan: Object.assign({{}}, baseOrig.lan, {{ dhcp_enabled: false, gateway: '192.168.10.1', dns: '192.168.10.1', ra: 'disabled', dhcpv6: 'disabled', ndp: 'disabled' }})
}});
const clearDnsPlan = mod.buildPlan(origBypass, makeDraft({{
  role: 'bypass', lan_gateway: '192.168.10.1', lan_dns: '', lan_dhcp: false
}}));
assert.ok(hasOp(clearDnsPlan, 'unset', 'network', 'lan', 'dns'));

// Switching back from bypass to main clears lan.gateway and lan.dns
const backMainPlan = mod.buildPlan(origBypass, makeDraft({{
  role: 'main', lan_dhcp: true, ipv6_mode: 'auto'
}}));
assert.ok(hasOp(backMainPlan, 'unset', 'network', 'lan', 'gateway'));
assert.ok(hasOp(backMainPlan, 'unset', 'network', 'lan', 'dns'));
assert.ok(hasOp(backMainPlan, 'set', 'dhcp', 'lan', 'ra', 'server'));
assert.ok(hasOp(backMainPlan, 'set', 'dhcp', 'lan', 'dhcpv6', 'server'));

// 2) Main mode: disabling LAN DHCP still suppresses odhcpd RA/DHCPv6/NDP
const mainNoDhcp = mod.buildPlan(baseOrig, makeDraft({{ role: 'main', lan_dhcp: false }}));
assert.ok(hasOp(mainNoDhcp, 'set', 'dhcp', 'lan', 'ignore', '1'));
assert.ok(hasOp(mainNoDhcp, 'set', 'dhcp', 'lan', 'ra', 'disabled'));
assert.ok(hasOp(mainNoDhcp, 'set', 'dhcp', 'lan', 'dhcpv6', 'disabled'));
assert.ok(hasOp(mainNoDhcp, 'set', 'dhcp', 'lan', 'ndp', 'disabled'));

// 3) wan.dns set & clear + IPv6 relay + has_wan6=false guard
const dnsPlan = mod.buildPlan(baseOrig, makeDraft({{ wan_dns: '223.5.5.5, 119.29.29.29', ipv6_mode: 'relay' }}));
assert.ok(hasOp(dnsPlan, 'set', 'network', 'wan', 'dns', ['223.5.5.5', '119.29.29.29']));
assert.ok(hasOp(dnsPlan, 'set', 'network', 'wan', 'peerdns', '0'));
assert.ok(hasOp(dnsPlan, 'set', 'dhcp', 'lan', 'ra', 'relay'));
assert.ok(hasOp(dnsPlan, 'set', 'dhcp', 'lan', 'dhcpv6', 'relay'));
assert.ok(hasOp(dnsPlan, 'set', 'dhcp', 'lan', 'ndp', 'relay'));

const origWithWanDns = Object.assign({{}}, baseOrig, {{
  wan: Object.assign({{}}, baseOrig.wan, {{ dns: '223.5.5.5', peerdns: false }}),
  ipv6: Object.assign({{}}, baseOrig.ipv6, {{ has_wan6: false }})
}});
const clearWanDnsPlan = mod.buildPlan(origWithWanDns, makeDraft({{ wan_dns: '', ipv6_mode: 'disabled' }}));
assert.ok(hasOp(clearWanDnsPlan, 'unset', 'network', 'wan', 'dns'));
assert.ok(hasOp(clearWanDnsPlan, 'set', 'network', 'wan', 'peerdns', '1'));
assert.ok(!clearWanDnsPlan.netOps.some(op => op.sec === 'wan6'), 'must not touch wan6 when has_wan6 is false');

// 4) Wi-Fi encryption none -> unset key + radio country/channel/htmode only on changed radio
const wifiDraft = makeDraft();
wifiDraft.wifi[1].encryption = 'none';
wifiDraft.radios[0].htmode = 'HE160';
wifiDraft.radios[0].channel = '149';
const wifiPlan = mod.buildPlan(baseOrig, wifiDraft);
assert.ok(hasOp(wifiPlan, 'set', 'wireless', 'ap0', 'encryption', 'none'));
assert.ok(hasOp(wifiPlan, 'unset', 'wireless', 'ap0', 'key'));
assert.ok(hasOp(wifiPlan, 'set', 'wireless', 'radio1', 'htmode', 'HE160'));
assert.ok(hasOp(wifiPlan, 'set', 'wireless', 'radio1', 'channel', '149'));
assert.ok(!wifiPlan.netOps.some(op => op.sec === 'radio0'), 'unchanged radio0 must not be touched');

// 5) Topology preview in bypass mode shows upstream gateway & role
const bypassTopo = mod.computeTopologyModel(baseOrig, makeDraft({{ role: 'bypass', lan_gateway: '192.168.10.1', lan_dhcp: false }}));
assert.ok(bypassTopo.uplinks[0].label.includes('上级主路由'));
const bypassSvg = mod.renderTopologySvg(bypassTopo);
assert.ok(bypassSvg.includes('192.168.10.1') && bypassSvg.includes('旁路由') && !bypassSvg.includes('NaN'));

// 6) RF-1 Track A event race: applyAll() MUST NOT fire onComplete before uci-applied; uci-rollback suppresses it
(async () => {{
  let doneCount = 0;
  await mod.open({{ onComplete: () => {{ doneCount++; }} }});
  // Navigate to step 5 (confirm) after modifying LAN IP via buildPlan hook: force a Track A op via step click
  const stepBtns = [];
  const collectBtns = (n) => {{
    if (n && n.attrs && n.attrs['data-idx'] != null) stepBtns.push(n);
    for (const c of (n && n.children || [])) collectBtns(c);
  }};
  collectBtns(global.document.body);
  // Switch role to bypass via step 0 role button if present, or jump directly using _applyTrackA test helper
  assert.strictEqual(typeof mod._applyTrackA, 'function', 'expose _applyTrackA for deterministic Track A event test');
  await mod._applyTrackA(bypassPlan.netOps, {{ onComplete: () => {{ doneCount++; }} }});
  assert.strictEqual(applyCalls, 1);
  assert.strictEqual(doneCount, 0, 'onComplete MUST NOT fire before uci-applied');
  global.document.dispatchEvent({{ type: 'uci-rollback' }});
  assert.strictEqual(doneCount, 0, 'onComplete MUST NOT fire on uci-rollback');
  assert.ok(toasts.some(t => t.msg.includes('回滚')));
  // Second run: uci-applied fires -> onComplete executes exactly once
  await mod._applyTrackA(bypassPlan.netOps, {{ onComplete: () => {{ doneCount++; }} }});
  assert.strictEqual(doneCount, 0);
  global.document.dispatchEvent({{ type: 'uci-applied' }});
  global.document.dispatchEvent({{ type: 'uci-applied' }});
  assert.strictEqual(doneCount, 1, 'onComplete fires once on uci-applied');

  // 7) Review fix (Important #1 & Minor #3): bypass/ap Step 3 uplink must NOT deadlock when lan_gateway === default lan_ip,
  // and typing 192.168.1.1 -> 192.168.1.10 must keep updating auto-filled lan_dns until manually edited.
  const findAll = (root, pred, out = []) => {{
    if (!root) return out;
    if (pred(root)) out.push(root);
    for (const c of (root.children || [])) findAll(c, pred, out);
    return out;
  }};
  await mod.open({{}});
  const roleBtns = findAll(global.document.body, n => n.attrs && String(n.attrs['class'] || '').includes('zwz-role-btn'));
  assert.ok(roleBtns.length >= 3, 'expected 3 role buttons');
  roleBtns[1].dispatch('click'); // select bypass
  const goStep = (idx) => {{
    const btn = findAll(global.document.body, n => n.attrs && String(n.attrs['data-idx']) === String(idx))[0];
    assert.ok(btn, 'missing step button ' + idx);
    btn.dispatch('click');
  }};
  goStep(2); // jump to uplink
  const inputs = findAll(global.document.body, n => n.tagName === 'INPUT');
  const lgwInp = inputs[0];
  const ldnsInp = inputs[1];
  // Type 192.168.1.1 then extend to 192.168.1.10 -> auto-filled lan_dns must track 192.168.1.10
  lgwInp.value = '192.168.1.1'; lgwInp.dispatch('input');
  assert.strictEqual(ldnsInp.value, '192.168.1.1');
  lgwInp.value = '192.168.1.10'; lgwInp.dispatch('input');
  assert.strictEqual(ldnsInp.value, '192.168.1.10', 'auto-filled lan_dns must not lock on 192.168.1.1');
  // Manual edit freezes auto-fill
  ldnsInp.value = '223.5.5.5'; ldnsInp.dispatch('input');
  lgwInp.value = '192.168.10.1'; lgwInp.dispatch('input'); // equals default orig lan_ip!
  assert.strictEqual(ldnsInp.value, '223.5.5.5', 'manual lan_dns must not be overwritten');
  // Advancing from Step 2 (uplink) to Step 4 (lan) MUST succeed even though lan_gateway === default lan_ip
  goStep(4);
  const titleAfter = findAll(global.document.body, n => n.attrs && n.attrs['data-zwz'] === 'title')[0];
  assert.ok(titleAfter && titleAfter.textContent.includes('局域网'), 'uplink must allow advancing to LAN step to change lan_ip, got: ' + (titleAfter && titleAfter.textContent));
  // On Step 4 (lan), attempting to advance to Step 5 (confirm) while lan_ip === lan_gateway MUST block
  goStep(5);
  const errEl = findAll(global.document.body, n => n.attrs && String(n.attrs['class'] || '').includes('zwz-err'))[0];
  assert.ok(errEl && !errEl.hidden && errEl.textContent.includes('冲突'), 'LAN step must block lan_ip === lan_gateway conflict');
  console.log('wizard-v120-ok');
}})().catch(err => {{ console.error(err); process.exit(1); }});
"""
        res = subprocess.run([NODE, "-e", script], capture_output=True, text=True)
        self.assertEqual(res.returncode, 0, res.stderr + res.stdout)
        self.assertIn("wizard-v120-ok", res.stdout)


if __name__ == "__main__":
    unittest.main()
