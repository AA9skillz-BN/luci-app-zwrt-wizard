'use strict';
'require view';
'require rpc';
'require zwrt-wizard.modal as wizModal';

var callStatus = rpc.declare({
	object: 'luci.zwrt_wizard',
	method: 'status',
	expect: {}
});

var callMarkDone = rpc.declare({
	object: 'luci.zwrt_wizard',
	method: 'mark_done',
	params: [ 'completed', 'auto_prompt' ],
	expect: {}
});

return view.extend({
	load: function() {
		return callStatus().catch(function() { return { ok: false }; });
	},

	render: function(st) {
		if (!document.getElementById('zwrt-wizard-css')) {
			var link = document.createElement('link');
			link.id = 'zwrt-wizard-css';
			link.rel = 'stylesheet';
			link.href = L.resource('zwrt-wizard/wizard.css') + '?v=1.2.0';
			document.head.appendChild(link);
		}

		st = st || {};
		var sys = st.system || {};
		var lan = st.lan || {};
		var wan = st.wan || {};
		var ipv6 = st.ipv6 || {};
		var roleMap = { main: '主路由模式', bypass: '旁路由网关', ap: '纯无线 AP' };
		var ipv6Map = { auto: '自动原生 (DHCPv6+RA)', relay: '中继模式 (Relay)', disabled: '已关闭' };
		var roleLabel = roleMap[st.role] || '主路由模式';
		var ipv6Label = ipv6Map[ipv6.mode] || '自动原生';
		var completed = !!st.completed;
		var autoPrompt = st.auto_prompt !== false;

		var statusBadge = E('span', { 'class': 'zwz-pill ' + (completed ? 'is-ok' : 'is-accent') },
			completed ? '已完成首次配置' : '待完成首次配置');

		var autoCb = E('input', { 'type': 'checkbox', 'checked': autoPrompt ? 'checked' : null });
		autoCb.addEventListener('change', function() {
			callMarkDone(completed, !!autoCb.checked).then(function() {
				if (window.zwToast) window.zwToast('首登提示偏好已保存', 'ok');
			});
		});

		var topoHost = E('div', { 'class': 'zwz-topo-host' });
		topoHost.innerHTML = wizModal.renderTopologySvg(wizModal.computeTopologyModel(st, null));

		var root = E('div', { 'class': 'zwz-page' }, [
			E('section', { 'class': 'zwz-hero' }, [
				E('div', { 'class': 'zwz-hero-copy' }, [
					E('div', { 'class': 'zwz-hero-top' }, [
						E('h2', {}, 'ZWRT 快速设置向导'),
						statusBadge
					]),
					E('p', {}, '6 步引导完成系统时区、管理员密码、WAN / 5G 蜂窝、Wi-Fi 与局域网配置。网络与无线变更自动走 LuCI 90 秒回滚保护，防止失联。')
				]),
				E('div', { 'class': 'zwz-hero-actions' }, [
					E('button', {
						'type': 'button',
						'class': 'btn cbi-button-apply',
						'click': function() {
							wizModal.open({
								onComplete: function() { window.location.reload(); }
							});
						}
					}, '启动配置向导')
				])
			]),

			E('section', { 'class': 'zwz-info-card zwz-topo-overview' }, [
				E('h4', {}, '当前网络拓扑总览'),
				topoHost
			]),

			E('section', { 'class': 'zwz-grid' }, [
				E('article', { 'class': 'zwz-info-card' }, [
					E('h4', {}, '设备与系统'),
					E('div', { 'class': 'zwz-kv' }, [ E('span', {}, '设备型号'), E('strong', {}, sys.model || '--') ]),
					E('div', { 'class': 'zwz-kv' }, [ E('span', {}, '主机名'), E('strong', {}, sys.hostname || '--') ]),
					E('div', { 'class': 'zwz-kv' }, [ E('span', {}, '系统时区'), E('strong', {}, (sys.zonename || '--') + ' (' + (sys.timezone || '') + ')') ])
				]),
				E('article', { 'class': 'zwz-info-card' }, [
					E('h4', {}, '网络与无线'),
					E('div', { 'class': 'zwz-kv' }, [ E('span', {}, '运行模式'), E('strong', {}, roleLabel) ]),
					E('div', { 'class': 'zwz-kv' }, [ E('span', {}, 'LAN 管理地址'), E('strong', {}, lan.ipaddr || '--') ]),
					E('div', { 'class': 'zwz-kv' }, [ E('span', {}, 'WAN / IPv6'), E('strong', {}, String(wan.proto || 'dhcp').toUpperCase() + ' · ' + ipv6Label) ]),
					E('div', { 'class': 'zwz-kv' }, [ E('span', {}, '无线 AP 数量'), E('strong', {}, String((st.wifi || []).length) + ' 个') ])
				]),
				E('article', { 'class': 'zwz-info-card' }, [
					E('h4', {}, '首登自动提示'),
					E('p', { 'class': 'zwz-muted' }, '控制重置或新刷机后首次进入后台时是否自动弹出向导。'),
					E('label', { 'class': 'cbi-checkbox' }, [ autoCb, E('span', {}, '未完成配置时首登自动弹出') ]),
					E('div', { 'style': 'margin-top:12px' }, [
						E('button', {
							'type': 'button',
							'class': 'btn',
							'click': function() {
								callMarkDone(false, true).then(function() {
									if (window.zwToast) window.zwToast('已重置首次配置标记', 'ok');
									window.location.reload();
								});
							}
						}, '重置为未完成状态')
					])
				])
			])
		]);

		return root;
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
