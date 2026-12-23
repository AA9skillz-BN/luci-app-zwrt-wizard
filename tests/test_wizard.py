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
        self.assertIn("PKG_VERSION:=1.1.0", makefile)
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
        self.assertIn("zwrt:open-wizard", modal_js)
        self.assertIn("computeTopologyModel", modal_js)

        launcher_js = (ROOT / "htdocs/luci-static/resources/view/zwrt-wizard/launcher.js").read_text(encoding="utf-8")
        self.assertIn("computeTopologyModel", launcher_js)
        self.assertIn("renderTopologySvg", launcher_js)

        uc = (ROOT / "root/usr/share/rpcd/ucode/zwrt-wizard.uc").read_text(encoding="utf-8")
        self.assertNotIn("(?:", uc)
        self.assertNotIn("/\\x00/", uc)
        self.assertIn("version: '1.1.0'", uc)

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
	network: { lan: { ipaddr: '192.168.10.1', netmask: '255.255.255.0' }, wan: { proto: 'dhcp' } },
	dhcp: { lan: { ignore: '0' } },
	wireless: {
		radio1: { '.type': 'wifi-device', band: '5g' },
		ap1: { '.type': 'wifi-iface', device: 'radio1', mode: 'ap', ssid: 'ZWRT-5G', key: 'TopSecret123', encryption: 'sae-mixed', hidden: '0', disabled: '0' }
	},
	fm350: { main: { apn: 'ctnet', auto_apn: '1' } },
	zwrt_dash: { led: { '.type': 'ledsched', enabled: '0', start_time: '23:00', end_time: '07:00' } },
	zwrt_fancontrol: { settings: { mode: 'auto' } }
};
export function cursor() {
	return {
		get: (p, s, o) => (store[p] && store[p][s]) ? store[p][s][o] : null,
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
            self.assertEqual(out["st"]["version"], "1.1.0")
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


if __name__ == "__main__":
    unittest.main()
