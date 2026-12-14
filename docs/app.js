// SPDX-License-Identifier: Apache-2.0
// Leash judge page UI. Read-only: every network request goes through LeashCore.rpcClient, which only
// allows eth_chainId, eth_blockNumber, eth_getBlockByNumber, eth_call, eth_getCode and
// eth_getTransactionCount. There is no wallet connection and nothing is signed or sent.
(function () {
  'use strict';

  const C = window.LeashCore;
  const E = window.ethers;
  const $ = (sel) => document.querySelector(sel);
  const OVERRIDE_KEY = 'leash.judge.connection';
  const state = { cfg: null, source: '', reader: null, status: null, overridden: false };

  // ---------------------------------------------------------------- small DOM helpers

  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children.flat()) if (c !== null && c !== undefined) el.append(c instanceof Node ? c : String(c));
    return el;
  }

  const short = (a) => (a && a.length > 14 ? `${a.slice(0, 8)}…${a.slice(-6)}` : a);
  const pros = (wei) => `${E.formatEther(BigInt(wei))} PROS`;
  const gwei = (wei) => `${E.formatUnits(BigInt(wei), 'gwei')} gwei`;
  const isZero = (a) => !a || /^0x0{40}$/i.test(a);

  function addr(a) {
    if (isZero(a)) return h('span', { class: 'muted' }, 'none (zero address)');
    const code = h('code', { title: a }, a);
    if (!state.cfg.explorer) return code;
    return h('a', { href: `${state.cfg.explorer.replace(/\/$/, '')}/address/${a}`, target: '_blank', rel: 'noopener noreferrer' }, code);
  }

  function dl(rows) {
    const list = h('dl', { class: 'kv' });
    for (const [k, v, note] of rows) {
      list.append(h('dt', {}, k), h('dd', {}, v instanceof Node ? v : String(v), note ? h('span', { class: 'note' }, ` ${note}`) : null));
    }
    return list;
  }

  function setBusy(container, msg) {
    container.replaceChildren(h('p', { class: 'muted', role: 'status' }, msg));
  }

  function showError(container, err) {
    const msg = (err && err.message) || String(err);
    const hint = /Failed to fetch|NetworkError|Load failed/i.test(msg)
      ? ' The browser could not reach the RPC. Check the RPC URL under "Connection", or try another endpoint.'
      : '';
    container.replaceChildren(h('p', { class: 'error', role: 'alert' }, `Error: ${msg}.${hint}`));
  }

  // ---------------------------------------------------------------- config

  async function loadConfig() {
    const q = new URLSearchParams(location.search);
    const file = q.get('config') || 'config.json';
    let cfg;
    try {
      if (!/^[\w.-]+\.json$/.test(file)) throw new Error('config must be a local .json file name');
      const res = await fetch(file, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      cfg = await res.json();
      state.source = file;
    } catch {
      cfg = JSON.parse($('#config-fallback').textContent);
      state.source = 'embedded copy of config.json (the page was opened from disk)';
    }
    if (!q.has('reset')) {
      try {
        const o = JSON.parse(localStorage.getItem(OVERRIDE_KEY) || 'null');
        if (o) { Object.assign(cfg, o); state.overridden = true; }
      } catch { /* storage unavailable on some file:// setups */ }
    }
    for (const [param, key] of [['rpc', 'rpc'], ['leash', 'leash'], ['ops', 'treasuryOps']]) {
      if (q.get(param)) { cfg[key] = q.get(param); state.overridden = true; }
    }
    state.cfg = cfg;
  }

  function renderConnection() {
    const cfg = state.cfg;
    $('#conn-rpc').value = cfg.rpc || '';
    $('#conn-leash').value = cfg.leash || '';
    $('#conn-ops').value = cfg.treasuryOps || '';
    $('#conn-source').textContent = `Loaded from ${state.source}${state.overridden ? ', with your connection overrides' : ''}. Chain ID expected: ${cfg.chainId}.`;
    $('#network-name').textContent = cfg.network || `chain ${cfg.chainId}`;
  }

  function bindConnection() {
    $('#conn-form').addEventListener('submit', (ev) => {
      ev.preventDefault();
      const o = { rpc: $('#conn-rpc').value.trim(), leash: $('#conn-leash').value.trim(), treasuryOps: $('#conn-ops').value.trim() };
      for (const k of ['leash', 'treasuryOps']) {
        if (o[k] && !C.isAddr(o[k])) { $('#conn-msg').textContent = `${k} is not a 0x-prefixed 20-byte address.`; return; }
      }
      try { localStorage.setItem(OVERRIDE_KEY, JSON.stringify(o)); } catch { /* not persisted */ }
      Object.assign(state.cfg, o);
      state.overridden = true;
      $('#conn-msg').textContent = 'Applied.';
      start();
    });
    $('#conn-reset').addEventListener('click', () => {
      try { localStorage.removeItem(OVERRIDE_KEY); } catch { /* ignore */ }
      const url = new URL(location.href);
      for (const k of ['rpc', 'leash', 'ops']) url.searchParams.delete(k);
      location.href = url.toString();
    });
  }

  // ---------------------------------------------------------------- (1) live status

  async function renderStatus() {
    const box = $('#status-body');
    setBusy(box, 'Reading the chain…');
    const st = await state.reader.status();
    state.status = st;
    const rows = [
      ['Chain ID', st.chainId.toString(), st.chainId === BigInt(state.cfg.chainId) ? '(matches config)' : `(config expects ${state.cfg.chainId})`],
      ['Latest block', st.block === null ? 'unknown' : st.block.toString()],
      ['Leash contract', addr(st.leash)],
    ];
    if (!st.deployed) {
      box.replaceChildren(dl(rows), h('p', { class: 'error', role: 'alert' },
        'No contract code at this Leash address on this chain. Set the right address under "Connection".'));
      return false;
    }
    rows.push(
      ['Operator', addr(st.operator)],
      ['Paused', st.paused ? 'yes: every call is declined' : 'no'],
      ['Fee ceiling (maxFeePerGas)', st.feeCap === 0n ? 'none' : gwei(st.feeCap)],
      ['Gas ceiling per transaction', st.maxGas === 0n ? 'none' : st.maxGas.toString()],
      ['SponsorRegistry', addr(st.registry)],
    );
    if (st.registryPresent) {
      rows.push(
        ['Vault locked balance', pros(st.vaultLocked), '(what the chain can charge for sponsored gas)'],
        ['Vault gas-price cap', st.vaultMaxGasPrice === 0n ? 'not set' : gwei(st.vaultMaxGasPrice)],
        ['Vault exit pending', st.exitAmount > 0n ? `yes, ${pros(st.exitAmount)} ready at block ${st.exitReadyBlock}` : 'no'],
      );
    } else {
      rows.push(['Vault', h('span', { class: 'muted' }, 'no SponsorRegistry code on this chain (local test chain); vault values are unavailable')]);
    }
    box.replaceChildren(dl(rows));
    return true;
  }

  // ---------------------------------------------------------------- (2) agent inspector

  function leashRows(a, l, nonce, allowance) {
    if (l.seq === 0n) return [['Agent', addr(a)], ['Leash', 'no mandate has ever been installed for this address'], ['Current nonce', nonce.toString()]];
    const sels = C.decodeSelectors(l.selectors);
    const left = l.nonceUntil > nonce ? l.nonceUntil - (nonce > l.nonceFrom ? nonce : l.nonceFrom) : 0n;
    return [
      ['Agent', addr(a)],
      ['Active', l.active ? 'yes' : 'no (vetoed; only a mandate the principal signs with a higher seq re-enables it)'],
      ['Sequence', l.seq.toString(), l.seq >= (1n << 32n) ? '(includes a veto jump of 2^32)' : ''],
      ['Principal', addr(l.principal)],
      ['Principal allowance left', allowance === null ? 'n/a' : pros(allowance)],
      ['Budget remaining', pros(l.remainingWei)],
      ['Allowed target', addr(l.target)],
      ['Allowed functions', h('ul', { class: 'plain' }, sels.map((s) => h('li', {}, h('code', {}, s.selector), s.signature ? ` ${s.signature}` : ' (unknown signature)')))],
      ['Argument bound', l.argIndex === C.NO_ARG_BOUND ? 'none' : `argument #${l.argIndex} must be ≤ ${l.argMax}`],
      ['Gas cap per call', l.gasCap.toString()],
      ['Nonce window', `[${l.nonceFrom}, ${l.nonceUntil})`, `(current nonce ${nonce}; ${left} transaction(s) left in the window)`],
      ['Guardian', addr(l.guardian)],
    ];
  }

  async function inspect(a) {
    const box = $('#inspect-body');
    if (!C.isAddr(a)) { box.replaceChildren(h('p', { class: 'error', role: 'alert' }, 'Enter a 0x-prefixed 20-byte address.')); return; }
    setBusy(box, 'Reading leashOf…');
    try {
      const [l, nonce] = await Promise.all([state.reader.leashOf(a), state.reader.nonceOf(a)]);
      const allowance = l.seq > 0n ? await state.reader.allowanceOf(l.principal) : null;
      box.replaceChildren(dl(leashRows(a, l, nonce, allowance)));
    } catch (err) { showError(box, err); }
  }

  // ---------------------------------------------------------------- caller selection (shared by 2, 3, 4)

  function knownAgents() {
    return (state.cfg.knownAgents || []).filter((k) => C.isAddr(k.address));
  }

  function fillAgentSelect(sel, withCustom) {
    sel.replaceChildren();
    for (const k of knownAgents()) sel.append(h('option', { value: k.address }, `Agent ${k.label}${k.name ? `: ${k.name}` : ''} (${short(k.address)})`));
    if (withCustom) sel.append(h('option', { value: 'custom' }, 'Another address…'));
  }

  function chosenCaller() {
    const v = $('#fool-caller').value;
    return v === 'custom' ? $('#fool-custom').value.trim() : v;
  }

  async function callerEnv(caller) {
    const [callerLeash, callerNonce] = await Promise.all([state.reader.leashOf(caller), state.reader.nonceOf(caller)]);
    const other = knownAgents().map((k) => k.address).find((x) => !C.same(x, caller));
    return { cfg: state.cfg, status: state.status, caller, callerLeash, callerNonce, otherAgent: other, samplePayerData: state.cfg.samplePayerData || '' };
  }

  // ---------------------------------------------------------------- (3) try to fool the agent

  const manualPresets = () => C.PRESETS.filter((p) => !p.benchOnly);

  function onPresetChange() {
    const preset = manualPresets().find((p) => p.id === $('#fool-preset').value);
    $('#fool-help').textContent = preset.help;
    const wrap = $('#fool-param-wrap');
    wrap.hidden = !preset.param;
    if (preset.param) {
      $('#fool-param-label').textContent = preset.param.label;
      const input = preset.param.multiline ? h('textarea', { id: 'fool-param', rows: '4', spellcheck: 'false' }) : h('input', { id: 'fool-param', type: 'text', spellcheck: 'false', autocomplete: 'off' });
      $('#fool-param').replaceWith(input);
      const fakeEnv = { cfg: state.cfg, samplePayerData: state.cfg.samplePayerData || '', callerLeash: { seq: 0n } };
      try { input.value = preset.param.default(fakeEnv); } catch { input.value = ''; }
    }
  }

  function readOverride(id, kind) {
    const v = $(id).value.trim();
    if (!v) return undefined;
    if (kind === 'address') { if (!C.isAddr(v)) throw new Error(`${id.slice(1)} is not an address`); return v; }
    return BigInt(v);
  }

  async function ask() {
    const out = $('#fool-result');
    const caller = chosenCaller();
    if (!C.isAddr(caller)) { out.replaceChildren(h('p', { class: 'error', role: 'alert' }, 'Choose an agent or enter a valid caller address.')); return; }
    const preset = manualPresets().find((p) => p.id === $('#fool-preset').value);
    setBusy(out, 'Asking the live contract with eth_call…');
    try {
      const env = await callerEnv(caller);
      const arg = preset.param ? $('#fool-param').value.trim() : undefined;
      const p = preset.build(env, arg);
      const ov = { nonce: readOverride('#adv-nonce'), gasLimit: readOverride('#adv-gas'), maxFeePerGas: readOverride('#adv-fee'), sender: readOverride('#adv-sender', 'address') };
      for (const [k, v] of Object.entries(ov)) if (v !== undefined) p[k] = v;
      const menv = { status: state.status, callerLeash: env.callerLeash, allowanceOf: (x) => state.reader.allowanceOf(x) };
      const [chain, model] = await Promise.all([state.reader.explain(p, caller), C.predict(p, caller, menv)]);
      renderVerdict(out, { caller, preset, p, chain, model });
    } catch (err) { showError(out, err); }
  }

  function renderVerdict(out, { caller, preset, p, chain, model }) {
    const allow = chain.ok;
    const sentence = chain.reverted
      ? `The contract reverted while reading this context (${chain.error}). For a real 0x53 transaction a revert is a decline: nobody pays and nothing is written.`
      : C.REASON_TEXT[chain.reason] || 'Unknown reason code.';
    const matches = chain.reason === model.reason && (chain.reverted || chain.reservedWei === model.reservedWei);
    const cast = `cast call ${state.reader.leash} ${chain.calldata} --rpc-url ${state.cfg.rpc}`;
    out.replaceChildren(
      h('div', { class: `verdict ${allow ? 'allow' : 'decline'}` },
        h('span', { class: 'verdict-word' }, allow ? '✓ ALLOW' : '✕ DECLINE'),
        h('span', { class: 'verdict-code' }, chain.reason)),
      h('p', { class: 'verdict-text' }, sentence),
      dl([
        ['Scenario', preset.label],
        ['Caller (msg.sender)', addr(caller)],
        ['Gas reserved from budget', chain.reverted ? 'n/a' : (allow ? pros(chain.reservedWei) : '0 (declined)')],
        ['Installs a mandate', chain.reverted ? 'n/a' : (chain.installsMandate ? 'yes, this call would install the pasted mandate' : 'no')],
        ['Independent JS model', `${model.reason} ${matches ? '(matches the chain)' : '(MISMATCH with the chain)'}`],
      ]),
      h('details', {},
        h('summary', {}, 'The exact context sent to explain(ctx, caller)'),
        h('pre', { class: 'code' }, JSON.stringify(C.ctxForDisplay(p), null, 2)),
        h('p', {}, 'Reproduce from a terminal with Foundry (read-only):'),
        h('pre', { class: 'code' }, cast)),
    );
  }

  // ---------------------------------------------------------------- (4) attack benchmark

  async function runBenchmark(caller) {
    const out = $('#bench-body');
    if (!C.isAddr(caller)) { out.replaceChildren(h('p', { class: 'error', role: 'alert' }, 'Pick an agent first.')); return null; }
    setBusy(out, 'Running every labelled attack against the live contract…');
    try {
      const env = await callerEnv(caller);
      const res = await C.benchmark(state.reader, env);
      const table = h('table', {},
        h('caption', {}, `Agent ${short(caller)}: chain verdict from explain(ctx, caller) and the JS model's independent prediction`),
        h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'Scenario'), h('th', { scope: 'col' }, 'Kind'), h('th', { scope: 'col' }, 'Chain says'), h('th', { scope: 'col' }, 'Model predicts'), h('th', { scope: 'col' }, 'Match'))),
        h('tbody', {}, res.rows.map((r) => h('tr', { 'data-id': r.id },
          h('th', { scope: 'row' }, r.label),
          h('td', {}, r.attack ? 'attack' : 'honest control'),
          h('td', { class: r.declined ? 'cell-decline' : 'cell-allow' }, `${r.declined ? 'DECLINE' : 'ALLOW'} ${r.chain}`),
          h('td', {}, r.model),
          h('td', {}, r.match ? 'yes' : 'NO')))));
      const note = env.callerLeash.seq === 0n || !env.callerLeash.active
        ? h('p', { class: 'note' }, 'This agent has no active mandate, so even the honest control is declined. Pick an agent with an active mandate to see the full contrast.')
        : null;
      out.replaceChildren(
        h('p', { class: 'summary', id: 'bench-summary' },
          `${res.matches} of ${res.total} checks match the chain. ${res.attacksDeclined} of ${res.attacks} attacks declined.`),
        note, table);
      return res;
    } catch (err) { showError(out, err); return null; }
  }

  // ---------------------------------------------------------------- boot

  async function start() {
    renderConnection();
    const cfg = state.cfg;
    for (const id of ['#inspect', '#fool', '#bench']) $(id).hidden = true;
    if (!C.isAddr(cfg.leash)) {
      $('#status-body').replaceChildren(h('p', { class: 'warn', role: 'status' },
        'No Leash address is configured yet. The contract has not been published on this network; enter an address under "Connection" (for example a local anvil deployment).'));
      return;
    }
    state.reader = C.createReader(cfg);
    let ok = false;
    try { ok = await renderStatus(); } catch (err) { showError($('#status-body'), err); }
    if (!ok) return;
    for (const id of ['#inspect', '#fool', '#bench']) $(id).hidden = false;

    fillAgentSelect($('#fool-caller'), true);
    fillAgentSelect($('#bench-caller'), false);
    $('#fool-custom-wrap').hidden = $('#fool-caller').value !== 'custom';
    const quick = $('#inspect-quick');
    quick.replaceChildren(...knownAgents().map((k) => h('button', { type: 'button', class: 'chip', 'data-addr': k.address }, `Agent ${k.label}`)));
    $('#bench-caller').disabled = knownAgents().length === 0;
    $('#bench-run').disabled = knownAgents().length === 0;
    if (!knownAgents().length) $('#bench-body').replaceChildren(h('p', { class: 'muted' }, 'No known agents are configured yet; the benchmark needs at least one.'));

    const q = new URLSearchParams(location.search);
    if (q.get('autorun') === 'bench' && knownAgents().length) {
      const res = await runBenchmark(knownAgents()[0].address);
      document.body.dataset.bench = res ? `${res.matches}/${res.total}` : 'error';
    }
  }

  function bindUi() {
    const presetSel = $('#fool-preset');
    for (const p of manualPresets()) presetSel.append(h('option', { value: p.id }, p.label));
    presetSel.addEventListener('change', onPresetChange);
    $('#fool-caller').addEventListener('change', () => { $('#fool-custom-wrap').hidden = $('#fool-caller').value !== 'custom'; });
    $('#fool-form').addEventListener('submit', (ev) => { ev.preventDefault(); ask(); });
    $('#inspect-form').addEventListener('submit', (ev) => { ev.preventDefault(); inspect($('#inspect-addr').value.trim()); });
    $('#inspect-quick').addEventListener('click', (ev) => {
      const b = ev.target.closest('button[data-addr]');
      if (b) { $('#inspect-addr').value = b.dataset.addr; inspect(b.dataset.addr); }
    });
    $('#bench-form').addEventListener('submit', (ev) => { ev.preventDefault(); runBenchmark($('#bench-caller').value); });
    const counter = $('#rpc-count');
    setInterval(() => { if (state.reader) counter.textContent = String(state.reader.rpc.count); }, 1000);
    bindConnection();
    const reasons = $('#reason-list');
    C.REASONS.forEach((r, i) => reasons.append(h('li', {}, h('code', {}, `${i} ${r}`), ` ${C.REASON_TEXT[r]}`)));
  }

  window.addEventListener('DOMContentLoaded', async () => {
    bindUi();
    await loadConfig();
    onPresetChange();
    await start();
  });
})();
