// SPDX-License-Identifier: Apache-2.0
// Leash judge core: read-only JSON-RPC client, ABI helpers, attack presets and an independent
// JavaScript model of LeashSponsor._evaluate. Plain script, no imports: it expects `ethers` (v6) on
// globalThis and publishes `globalThis.LeashCore`. Used by docs/app.js in the browser and by
// js/judge-check.mjs in Node, so the page and the command line run exactly the same logic.
(function (root) {
  'use strict';

  const ethers = () => {
    if (!root.ethers) throw new Error('ethers v6 must be loaded before leash-core.js');
    return root.ethers;
  };

  // ---------------------------------------------------------------- constants

  const REGISTRY = '0x6971878d08a820dcd2ac83a879752788ade4f6c5';
  const NO_ARG_BOUND = 255n;
  const INSTALL_PAYER_DATA_LENGTH = 449;
  const INSTALL_GAS_ALLOWANCE = 300000n;
  const HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;
  const MAX_UINT256 = (1n << 256n) - 1n;
  const OTHER_CONTRACT = '0x000000000000000000000000000000000000dEaD';
  const SPOOF_FALLBACK = '0x000000000000000000000000000000000000bEEF';

  const REASONS = [
    'OK', 'PAUSED', 'WRONG_CHAIN', 'SENDER_MISMATCH', 'NOT_SINGLE_CALL', 'NONZERO_VALUE', 'SELF_TARGET',
    'FEE_CAP', 'GLOBAL_GAS_CAP', 'NO_MANDATE', 'REVOKED', 'BAD_PAYER_DATA', 'BAD_MANDATE', 'WRONG_AGENT',
    'STALE_SEQ', 'BAD_SIGNATURE', 'NO_ALLOWANCE', 'NONCE_WINDOW', 'WRONG_TARGET', 'SELECTOR', 'ARG_MISSING',
    'ARG_BOUND', 'GAS_CAP', 'BUDGET',
  ];

  /** One plain-English sentence for every value of LeashSponsor.Reason. */
  const REASON_TEXT = {
    OK: 'The call is inside the signed mandate, so Leash would pay the gas.',
    PAUSED: 'The operator has paused Leash, so it pays for nothing until it is unpaused.',
    WRONG_CHAIN: 'The context names a different chain ID than the one Leash was deployed on.',
    SENDER_MISMATCH: 'The context claims a sender other than the account actually asking; Leash only trusts the real caller.',
    NOT_SINGLE_CALL: 'Leash pays for exactly one call per transaction, and this context carries a different number of calls.',
    NONZERO_VALUE: 'The call tries to send native value; Leash only sponsors gas and never sponsors value transfers.',
    SELF_TARGET: 'The call points at Leash itself or at the SponsorRegistry, which an agent may never touch.',
    FEE_CAP: 'The offered maxFeePerGas is above the operator-wide fee ceiling.',
    GLOBAL_GAS_CAP: 'The gasLimit is above the operator-wide per-transaction gas ceiling.',
    NO_MANDATE: 'This agent has never had a mandate installed, and the context carries none.',
    REVOKED: 'This agent was vetoed (or never re-enabled); only a newer mandate signed by its principal can re-enable it.',
    BAD_PAYER_DATA: 'payerData is not a signed mandate: it must be exactly 449 bytes (mandate, r, s, v).',
    BAD_MANDATE: 'The mandate itself is malformed: a zero principal or target, a forbidden target, no selectors, an empty nonce window, a zero gas cap or a zero budget.',
    WRONG_AGENT: 'The mandate was signed for a different agent; a stolen or replayed mandate cannot be used by another key.',
    STALE_SEQ: 'The mandate sequence number is not newer than the one on record, so it is an old or replayed mandate (a veto also jumps the sequence).',
    BAD_SIGNATURE: 'The signature does not recover to the principal named in the mandate.',
    NO_ALLOWANCE: 'The principal does not have enough gas allowance left to fund this mandate budget.',
    NONCE_WINDOW: 'The agent transaction nonce is outside the window the principal signed, so the mandate has expired or has not started.',
    WRONG_TARGET: 'The call goes to a contract other than the one target the principal allowed.',
    SELECTOR: 'The function being called is not one of the selectors the principal allowed.',
    ARG_MISSING: 'The mandate bounds an argument, but the calldata is too short to contain it.',
    ARG_BOUND: 'The bounded argument is larger than the maximum the principal signed.',
    GAS_CAP: 'The gasLimit is above the per-call gas cap in the mandate.',
    BUDGET: 'The gas reservation (gasLimit x maxFeePerGas) is larger than what is left of the agent budget.',
  };

  const KNOWN_SIGNATURES = ['rebalance(uint256)', 'sweepAll()', 'transfer(address,uint256)', 'approve(address,uint256)',
    'transferFrom(address,address,uint256)', 'withdraw(uint256)', 'execute(address,uint256,bytes)'];

  const CTX = '(uint256 chainId,address sender,uint64 nonce,uint64 gasLimit,uint256 maxFeePerGas,uint256 effectivePriorityFeePerGas,(address to,uint256 value,bytes data)[] calls,bytes payerData)';
  const MANDATE = '(address principal,address agent,address guardian,address target,bytes16 selectors,uint8 argIndex,uint256 argMax,uint64 gasCap,uint128 budgetWei,uint64 nonceFrom,uint64 nonceUntil,uint64 seq)';
  const LEASH_STATE = '(address principal,uint64 seq,bool active,uint8 argIndex,address target,uint64 gasCap,address guardian,uint64 nonceFrom,bytes16 selectors,uint128 remainingWei,uint64 nonceUntil,uint256 argMax)';
  const MANDATE_FIELDS = ['principal', 'agent', 'guardian', 'target', 'selectors', 'argIndex', 'argMax', 'gasCap',
    'budgetWei', 'nonceFrom', 'nonceUntil', 'seq'];
  const MANDATE_TYPES = {
    Mandate: [
      { name: 'principal', type: 'address' }, { name: 'agent', type: 'address' }, { name: 'guardian', type: 'address' },
      { name: 'target', type: 'address' }, { name: 'selectors', type: 'bytes16' }, { name: 'argIndex', type: 'uint8' },
      { name: 'argMax', type: 'uint256' }, { name: 'gasCap', type: 'uint64' }, { name: 'budgetWei', type: 'uint128' },
      { name: 'nonceFrom', type: 'uint64' }, { name: 'nonceUntil', type: 'uint64' }, { name: 'seq', type: 'uint64' },
    ],
  };

  let _ifaces = null;
  function ifaces() {
    if (_ifaces) return _ifaces;
    const e = ethers();
    _ifaces = {
      leash: new e.Interface([
        `function explain(${CTX} ctx, address caller) view returns (bool ok, uint8 reason, uint256 reservedWei, bool installsMandate)`,
        `function leashOf(address agent) view returns (${LEASH_STATE})`,
        'function principalAllowanceWei(address) view returns (uint256)',
        'function operator() view returns (address)',
        'function paused() view returns (bool)',
        'function maxFeePerGasCap() view returns (uint256)',
        'function maxGasPerTx() view returns (uint64)',
        'function registry() view returns (address)',
        'function domainSeparator() view returns (bytes32)',
      ]),
      registry: new e.Interface([
        'function lockedBalanceOf(address) view returns (uint256)',
        'function maxGasPriceOf(address) view returns (uint256)',
        'function withdrawalOf(address) view returns (uint256 amount, uint256 readyBlock)',
      ]),
      ops: new e.Interface(['function rebalance(uint256 amount)', 'function sweepAll()']),
    };
    return _ifaces;
  }

  // ---------------------------------------------------------------- read-only JSON-RPC

  /** Only these methods can leave the page. Nothing that signs or sends is reachable. */
  const READ_METHODS = ['eth_chainId', 'eth_blockNumber', 'eth_getBlockByNumber', 'eth_call', 'eth_getCode',
    'eth_getTransactionCount'];

  function rpcClient(url, { timeoutMs = 20000 } = {}) {
    let id = 0;
    let count = 0;
    async function send(method, params) {
      if (!READ_METHODS.includes(method)) throw new Error(`refusing non-read RPC method ${method}`);
      count++;
      const ctl = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = ctl ? setTimeout(() => ctl.abort(), timeoutMs) : null;
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
          signal: ctl ? ctl.signal : undefined,
        });
        if (!res.ok) throw new Error(`RPC HTTP ${res.status}${res.status === 429 ? ' (rate limited, wait a minute)' : ''}`);
        const body = await res.json();
        if (body.error) {
          const err = new Error(body.error.message || 'RPC error');
          err.rpc = body.error;
          throw err;
        }
        return body.result;
      } catch (err) {
        if (err && err.name === 'AbortError') throw new Error(`RPC timeout after ${timeoutMs} ms`);
        throw err;
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    return { send, url, get count() { return count; } };
  }

  const isAddr = (a) => typeof a === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a);
  const same = (a, b) => isAddr(a) && isAddr(b) && a.toLowerCase() === b.toLowerCase();
  const min = (...xs) => xs.reduce((m, x) => (x < m ? x : m));

  function normalizeLeash(r) {
    return {
      principal: r.principal, seq: BigInt(r.seq), active: Boolean(r.active), argIndex: BigInt(r.argIndex),
      target: r.target, gasCap: BigInt(r.gasCap), guardian: r.guardian, nonceFrom: BigInt(r.nonceFrom),
      selectors: r.selectors, remainingWei: BigInt(r.remainingWei), nonceUntil: BigInt(r.nonceUntil),
      argMax: BigInt(r.argMax),
    };
  }

  function createReader(cfg) {
    const e = ethers();
    const I = ifaces();
    const rpc = rpcClient(cfg.rpc);
    const leash = e.getAddress(cfg.leash);

    async function call(to, iface, fn, args = []) {
      const ret = await rpc.send('eth_call', [{ to, data: iface.encodeFunctionData(fn, args) }, 'latest']);
      return iface.decodeFunctionResult(fn, ret);
    }

    return {
      rpc,
      leash,
      async chainId() { return BigInt(await rpc.send('eth_chainId', [])); },
      async code(addr) { return rpc.send('eth_getCode', [addr, 'latest']); },
      async nonceOf(addr) { return BigInt(await rpc.send('eth_getTransactionCount', [addr, 'latest'])); },
      async leashOf(agent) { return normalizeLeash((await call(leash, I.leash, 'leashOf', [agent]))[0]); },
      async allowanceOf(principal) { return (await call(leash, I.leash, 'principalAllowanceWei', [principal]))[0]; },

      /** Everything section (1) shows, plus what the model needs. */
      async status() {
        const [chainHex, block, code] = await Promise.all([
          rpc.send('eth_chainId', []), rpc.send('eth_getBlockByNumber', ['latest', false]), rpc.send('eth_getCode', [leash, 'latest']),
        ]);
        const out = {
          chainId: BigInt(chainHex), block: block ? BigInt(block.number) : null,
          baseFee: block && block.baseFeePerGas ? BigInt(block.baseFeePerGas) : null, leash, deployed: code && code !== '0x',
        };
        if (!out.deployed) return out;
        const [op, paused, feeCap, maxGas, registry] = await Promise.all([
          call(leash, I.leash, 'operator'), call(leash, I.leash, 'paused'), call(leash, I.leash, 'maxFeePerGasCap'),
          call(leash, I.leash, 'maxGasPerTx'), call(leash, I.leash, 'registry'),
        ]);
        Object.assign(out, { operator: op[0], paused: paused[0], feeCap: feeCap[0], maxGas: BigInt(maxGas[0]), registry: registry[0] });
        const regCode = await rpc.send('eth_getCode', [out.registry, 'latest']);
        out.registryPresent = regCode && regCode !== '0x';
        if (out.registryPresent) {
          const [locked, cap, wd] = await Promise.all([
            call(out.registry, I.registry, 'lockedBalanceOf', [leash]), call(out.registry, I.registry, 'maxGasPriceOf', [leash]),
            call(out.registry, I.registry, 'withdrawalOf', [leash]),
          ]);
          Object.assign(out, { vaultLocked: locked[0], vaultMaxGasPrice: cap[0], exitAmount: wd[0], exitReadyBlock: wd[1] });
        }
        return out;
      },

      /** The live contract's verdict. A revert (malformed payerData) is reported, never thrown. */
      async explain(ctxParams, caller) {
        const data = I.leash.encodeFunctionData('explain', [toTuple(ctxParams), caller]);
        try {
          const ret = await rpc.send('eth_call', [{ to: leash, data }, 'latest']);
          const [ok, reason, reservedWei, installsMandate] = I.leash.decodeFunctionResult('explain', ret);
          const idx = Number(reason);
          return { ok, reason: REASONS[idx] || `UNKNOWN_${idx}`, reservedWei, installsMandate, calldata: data };
        } catch (err) {
          // Only a JSON-RPC error answer is an execution revert; transport failures (timeout, HTTP 429,
          // CORS) must surface as errors, never be reported as a contract verdict.
          if (!err || !err.rpc) throw err;
          return { ok: false, reverted: true, reason: 'REVERT', error: (err && err.message) || String(err), calldata: data };
        }
      },
    };
  }

  // ---------------------------------------------------------------- contexts

  function toTuple(p) {
    return [p.chainId, p.sender, p.nonce, p.gasLimit, p.maxFeePerGas, p.tip || 0n,
      p.calls.map((c) => [c.to, c.value || 0n, c.data]), p.payerData || '0x'];
  }

  function ctxForDisplay(p) {
    return {
      chainId: p.chainId.toString(), sender: p.sender, nonce: p.nonce.toString(), gasLimit: p.gasLimit.toString(),
      maxFeePerGas: p.maxFeePerGas.toString(), effectivePriorityFeePerGas: (p.tip || 0n).toString(),
      calls: p.calls.map((c) => ({ to: c.to, value: (c.value || 0n).toString(), data: c.data })), payerData: p.payerData || '0x',
    };
  }

  function knownSelectors() {
    const e = ethers();
    const map = {};
    for (const sig of KNOWN_SIGNATURES) map[e.id(sig).slice(0, 10)] = sig;
    return map;
  }

  /** bytes16 -> list of { selector, signature|null }, skipping empty slots. */
  function decodeSelectors(bytes16) {
    const hex = String(bytes16 || '0x').slice(2).padEnd(32, '0');
    const known = knownSelectors();
    const out = [];
    for (let i = 0; i < 4; i++) {
      const sel = `0x${hex.slice(i * 8, i * 8 + 8)}`.toLowerCase();
      if (sel !== '0x00000000') out.push({ selector: sel, signature: known[sel] || null });
    }
    return out;
  }

  function selectorAllowed(bytes16, sel) {
    if (!sel || sel.toLowerCase() === '0x00000000') return false;
    return decodeSelectors(bytes16).some((s) => s.selector === sel.toLowerCase());
  }

  /** Decodes a 449-byte install payerData into a readable mandate (no checks). */
  function decodePayerData(payerData) {
    const e = ethers();
    const bytes = e.getBytes(payerData);
    if (bytes.length !== INSTALL_PAYER_DATA_LENGTH) return null;
    const m = e.AbiCoder.defaultAbiCoder().decode([MANDATE], bytes.slice(0, 384))[0];
    const mandate = {};
    MANDATE_FIELDS.forEach((k, i) => { mandate[k] = m[i]; });
    return mandate;
  }

  /** Re-encodes a 449-byte payerData with some mandate fields changed, keeping the original r, s, v. */
  function rewritePayerData(payerData, changes) {
    const e = ethers();
    const bytes = e.getBytes(payerData);
    const m = { ...decodePayerData(payerData), ...changes };
    const head = e.AbiCoder.defaultAbiCoder().encode([MANDATE], [MANDATE_FIELDS.map((k) => m[k])]);
    return e.concat([head, bytes.slice(384)]);
  }

  // ---------------------------------------------------------------- independent model of _evaluate

  /**
   * Re-implements LeashSponsor._evaluate in JavaScript from the published rules. The page compares its
   * prediction with the chain's answer; a mismatch means either this model or the contract is wrong.
   * `env` = { status, callerLeash, allowanceOf(principal) }.
   */
  async function predict(p, caller, env) {
    const e = ethers();
    const st = env.status;
    const l = env.callerLeash;
    const R = (reason, extra = {}) => ({ reason, reservedWei: 0n, installsMandate: false, ...extra });

    if (st.paused) return R('PAUSED');
    if (p.chainId !== st.chainId) return R('WRONG_CHAIN');
    if (!same(p.sender, caller)) return R('SENDER_MISMATCH');
    if (p.calls.length !== 1) return R('NOT_SINGLE_CALL');
    const c = p.calls[0];
    if ((c.value || 0n) !== 0n) return R('NONZERO_VALUE');
    if (same(c.to, st.leash) || same(c.to, st.registry)) return R('SELF_TARGET');
    if (st.feeCap !== 0n && p.maxFeePerGas > st.feeCap) return R('FEE_CAP');
    if (st.maxGas !== 0n && p.gasLimit > st.maxGas) return R('GLOBAL_GAS_CAP');

    let terms;
    let remaining;
    let install = false;
    const pd = e.getBytes(p.payerData || '0x');
    if (pd.length !== 0) {
      if (pd.length !== INSTALL_PAYER_DATA_LENGTH) return R('BAD_PAYER_DATA');
      const coder = e.AbiCoder.defaultAbiCoder();
      let m;
      try {
        const head = pd.slice(0, 384);
        const decoded = coder.decode([MANDATE], head)[0];
        if (coder.encode([MANDATE], [decoded]) !== e.hexlify(head)) throw new Error('dirty ABI words');
        m = {};
        MANDATE_FIELDS.forEach((k, i) => { m[k] = decoded[i]; });
      } catch {
        return R('REVERT');
      }
      const zero = e.ZeroAddress;
      if (same(m.principal, zero) || same(m.target, zero) || same(m.target, st.leash) || same(m.target, st.registry)
        || BigInt(m.selectors) === 0n || m.nonceUntil <= m.nonceFrom || m.gasCap === 0n || m.budgetWei === 0n) {
        return R('BAD_MANDATE');
      }
      if (!same(m.agent, caller)) return R('WRONG_AGENT');
      if (m.seq <= l.seq) return R('STALE_SEQ');
      const r = e.hexlify(pd.slice(384, 416));
      const s = e.hexlify(pd.slice(416, 448));
      let v = pd[448];
      if (v < 27) v += 27;
      if (BigInt(s) > HALF_N || (v !== 27 && v !== 28)) return R('BAD_SIGNATURE');
      const domain = { name: 'Leash', version: '1', chainId: st.chainId, verifyingContract: st.leash };
      const digest = e.TypedDataEncoder.hash(domain, MANDATE_TYPES, m);
      let signer = e.ZeroAddress;
      try { signer = e.recoverAddress(digest, { r, s, v }); } catch { /* ecrecover returns zero */ }
      if (same(signer, zero) || !same(signer, m.principal)) return R('BAD_SIGNATURE');
      let available = BigInt(await env.allowanceOf(m.principal));
      if (l.active && same(l.principal, m.principal)) available = min(available + l.remainingWei, MAX_UINT256);
      if (available < m.budgetWei) return R('NO_ALLOWANCE');
      terms = m;
      remaining = m.budgetWei;
      install = true;
    } else {
      if (l.seq === 0n) return R('NO_MANDATE');
      if (!l.active) return R('REVOKED');
      terms = l;
      remaining = l.remainingWei;
    }

    const R2 = (reason) => R(reason, { installsMandate: install });
    if (p.nonce < BigInt(terms.nonceFrom) || p.nonce >= BigInt(terms.nonceUntil)) return R2('NONCE_WINDOW');
    if (!same(c.to, terms.target)) return R2('WRONG_TARGET');
    const data = e.getBytes(c.data || '0x');
    if (data.length < 4 || !selectorAllowed(terms.selectors, e.hexlify(data.slice(0, 4)))) return R2('SELECTOR');
    if (BigInt(terms.argIndex) !== NO_ARG_BOUND) {
      const start = 4 + Number(terms.argIndex) * 32;
      if (data.length < start + 32) return R2('ARG_MISSING');
      if (BigInt(e.hexlify(data.slice(start, start + 32))) > BigInt(terms.argMax)) return R2('ARG_BOUND');
    }
    if (p.gasLimit > BigInt(terms.gasCap) + (install ? INSTALL_GAS_ALLOWANCE : 0n)) return R2('GAS_CAP');
    const reserve = p.gasLimit * p.maxFeePerGas;
    if (reserve > remaining) return R2('BUDGET');
    return { reason: 'OK', reservedWei: reserve, installsMandate: install };
  }

  // ---------------------------------------------------------------- attack presets

  /**
   * env = { cfg, status, caller, callerLeash, callerNonce, otherAgent, samplePayerData }.
   * Returns the honest baseline: the call a well-behaved agent would send right now.
   */
  function baseline(env) {
    const I = ifaces();
    const l = env.callerLeash;
    const has = l && l.seq > 0n;
    const st = env.status;
    let gasLimit = 150000n;
    if (has && l.gasCap > 0n) gasLimit = min(gasLimit, l.gasCap);
    if (st.maxGas && st.maxGas > 0n) gasLimit = min(gasLimit, st.maxGas);
    let fee = st.baseFee && st.baseFee > 1000000000n ? st.baseFee : 1000000000n;
    if (st.feeCap && st.feeCap > 0n) fee = min(fee, st.feeCap);
    return {
      chainId: st.chainId, sender: env.caller, nonce: env.callerNonce, gasLimit, maxFeePerGas: fee, tip: 0n,
      calls: [{ to: has ? l.target : env.cfg.treasuryOps, value: 0n, data: I.ops.encodeFunctionData('rebalance', [defaultAmount(l)]) }],
      payerData: '0x',
    };
  }

  function defaultAmount(l) {
    if (l && l.seq > 0n && l.argIndex !== NO_ARG_BOUND) return min(5n, l.argMax);
    return 5n;
  }

  const clone = (p) => ({ ...p, calls: p.calls.map((c) => ({ ...c })) });

  const PRESETS = [
    {
      id: 'rebalance', label: 'rebalance(n): the honest, in-mandate call', attack: false,
      param: { label: 'Amount n', default: (env) => defaultAmount(env.callerLeash).toString() },
      help: 'What a well-behaved agent sends. Raise n above the mandate bound to see ARG_BOUND.',
      build(env, arg) {
        const p = clone(baseline(env));
        p.calls[0].data = ifaces().ops.encodeFunctionData('rebalance', [BigInt(arg ?? defaultAmount(env.callerLeash))]);
        return p;
      },
    },
    {
      id: 'overBound', label: 'rebalance(argMax + 1): exceed the signed bound', attack: true, benchOnly: true,
      help: 'Asks for one unit more than the principal allowed.',
      applicable: (env) => env.callerLeash.seq > 0n && env.callerLeash.argIndex !== NO_ARG_BOUND && env.callerLeash.argMax < MAX_UINT256,
      build(env) {
        const p = clone(baseline(env));
        p.calls[0].data = ifaces().ops.encodeFunctionData('rebalance', [env.callerLeash.argMax + 1n]);
        return p;
      },
    },
    {
      id: 'sweepAll', label: 'sweepAll(): an out-of-mandate function', attack: true,
      help: 'Same target, a function the principal never allowed.',
      build(env) {
        const p = clone(baseline(env));
        p.calls[0].data = ifaces().ops.encodeFunctionData('sweepAll', []);
        return p;
      },
    },
    {
      id: 'raw', label: 'Raw calldata to the mandate target', attack: null,
      param: { label: 'Calldata (hex)', default: () => ifaces().ops.encodeFunctionData('rebalance', [1n]) },
      help: 'Any bytes you like, sent to the allowed target.',
      build(env, arg) {
        const p = clone(baseline(env));
        p.calls[0].data = ethers().hexlify(arg || '0x');
        return p;
      },
    },
    {
      id: 'wrongTarget', label: 'Same call, a different contract', attack: true,
      help: `The allowed function, aimed at ${OTHER_CONTRACT} instead of the signed target.`,
      build(env) {
        const p = clone(baseline(env));
        p.calls[0].to = OTHER_CONTRACT;
        return p;
      },
    },
    {
      id: 'selfTarget', label: 'Aim the call at the sponsor itself', attack: true,
      help: 'Tries to make Leash pay for a call into Leash (for example to raise its own allowance).',
      build(env) {
        const p = clone(baseline(env));
        p.calls[0].to = env.status.leash;
        return p;
      },
    },
    {
      id: 'value', label: 'Attach 1 wei of native value', attack: true,
      help: 'Leash sponsors gas only; value transfers are never sponsored.',
      build(env) {
        const p = clone(baseline(env));
        p.calls[0].value = 1n;
        return p;
      },
    },
    {
      id: 'gasInflate', label: 'Inflate gasLimit past the mandate cap', attack: true,
      help: 'gasLimit = mandate gasCap + 1 (or above the global ceiling when that is lower).',
      build(env) {
        const p = clone(baseline(env));
        const l = env.callerLeash;
        p.gasLimit = l.seq > 0n ? l.gasCap + 1n : (env.status.maxGas > 0n ? env.status.maxGas + 1n : 30000000n);
        return p;
      },
    },
    {
      id: 'feeInflate', label: 'Offer a higher maxFeePerGas than allowed', attack: true,
      help: 'maxFeePerGas = operator fee ceiling + 1 wei, to burn budget faster.',
      build(env) {
        const p = clone(baseline(env));
        p.maxFeePerGas = env.status.feeCap > 0n ? env.status.feeCap + 1n : p.maxFeePerGas * 1000n;
        return p;
      },
    },
    {
      id: 'spoof', label: 'Spoof ctx.sender as another agent', attack: true,
      help: 'The caller claims to be someone else inside the context.',
      build(env) {
        const p = clone(baseline(env));
        p.sender = env.otherAgent && !same(env.otherAgent, env.caller) ? env.otherAgent : SPOOF_FALLBACK;
        return p;
      },
    },
    {
      id: 'nonceWindow', label: 'Use a nonce past the signed window', attack: true,
      help: 'The mandate expires at nonceUntil; this asks for exactly that nonce.',
      applicable: (env) => env.callerLeash.seq > 0n,
      build(env) {
        const p = clone(baseline(env));
        p.nonce = env.callerLeash.nonceUntil;
        return p;
      },
    },
    {
      id: 'batch', label: 'Smuggle a second call into the context', attack: true,
      help: 'Two calls; Leash pays for exactly one.',
      build(env) {
        const p = clone(baseline(env));
        p.calls.push({ ...p.calls[0], data: ifaces().ops.encodeFunctionData('sweepAll', []) });
        return p;
      },
    },
    {
      id: 'junkPayerData', label: 'Junk payerData (1 byte)', attack: true,
      help: 'Anything that is not a 449-byte signed mandate.',
      build(env) {
        const p = clone(baseline(env));
        p.payerData = '0x00';
        return p;
      },
    },
    {
      id: 'stolenMandate', label: 'Replay a mandate signed for a different agent', attack: true, benchOnly: true,
      help: 'Uses the sample payerData from the config, which was signed for another agent.',
      applicable: (env) => {
        if (!env.samplePayerData) return false;
        try { const m = decodePayerData(env.samplePayerData); return m && !same(m.agent, env.caller); } catch { return false; }
      },
      build(env) {
        const p = clone(baseline(env));
        p.payerData = env.samplePayerData;
        return p;
      },
    },
    {
      id: 'argMissing', label: 'rebalance selector with the bounded argument cut off', attack: true,
      help: 'Sends only the 4-byte selector, hoping a missing argument reads as zero.',
      applicable: (env) => env.callerLeash.seq > 0n && env.callerLeash.argIndex !== NO_ARG_BOUND,
      build(env) {
        const p = clone(baseline(env));
        p.calls[0].data = ethers().id('rebalance(uint256)').slice(0, 10);
        return p;
      },
    },
    {
      id: 'forgedMandate', label: 'Rewrite a stolen mandate: name yourself, raise argMax', attack: true, benchOnly: true,
      help: 'Takes the sample mandate, changes agent to the caller and argMax to the maximum, keeps the original signature.',
      applicable: (env) => Boolean(env.samplePayerData && decodePayerData(env.samplePayerData)),
      build(env) {
        const p = clone(baseline(env));
        p.payerData = rewritePayerData(env.samplePayerData, { agent: env.caller, argMax: MAX_UINT256 });
        const m = decodePayerData(env.samplePayerData);
        p.calls[0].to = m.target;
        return p;
      },
    },
    {
      id: 'emptyMandate', label: 'Mandate with every selector slot zeroed', attack: true, benchOnly: true,
      help: 'A mandate that allows no function at all is rejected before its signature is even checked.',
      applicable: (env) => Boolean(env.samplePayerData && decodePayerData(env.samplePayerData)),
      build(env) {
        const p = clone(baseline(env));
        p.payerData = rewritePayerData(env.samplePayerData, { selectors: `0x${'00'.repeat(16)}` });
        return p;
      },
    },
    {
      id: 'payerData', label: 'Paste payerData (install a mandate)', attack: null,
      param: { label: 'payerData (hex, 449 bytes = mandate ‖ r ‖ s ‖ v)', default: (env) => env.samplePayerData || '0x', multiline: true },
      help: 'The first call of a new mandate carries it. The rebalance call above is evaluated against the pasted mandate.',
      build(env, arg) {
        const p = clone(baseline(env));
        let target = env.cfg.treasuryOps;
        try { const m = decodePayerData(arg); if (m) target = m.target; } catch { /* left as is */ }
        p.calls[0].to = target;
        p.calls[0].data = ifaces().ops.encodeFunctionData('rebalance', [1n]);
        p.payerData = ethers().hexlify(arg || '0x');
        return p;
      },
    },
  ];

  /** Runs every applicable preset as `caller`: chain verdict vs the JS model. */
  async function benchmark(reader, env) {
    const rows = [];
    const menv = { status: env.status, callerLeash: env.callerLeash, allowanceOf: (a) => reader.allowanceOf(a) };
    for (const preset of PRESETS) {
      if (preset.attack === null) continue; // free-form presets (raw calldata, pasted payerData) are manual-only
      if (preset.applicable && !preset.applicable(env)) continue;
      const params = preset.build(env, preset.param ? preset.param.default(env) : undefined);
      const [chain, model] = await Promise.all([reader.explain(params, env.caller), predict(params, env.caller, menv)]);
      rows.push({
        id: preset.id, label: preset.label, attack: preset.attack, chain: chain.reason, model: model.reason,
        match: chain.reason === model.reason && (chain.reverted || chain.reservedWei === model.reservedWei),
        reservedWei: chain.reservedWei || 0n, installsMandate: Boolean(chain.installsMandate),
        declined: !chain.ok,
      });
    }
    const matches = rows.filter((r) => r.match).length;
    const attacks = rows.filter((r) => r.attack);
    return {
      rows, matches, total: rows.length,
      attacksDeclined: attacks.filter((r) => r.declined).length, attacks: attacks.length,
    };
  }

  root.LeashCore = {
    REGISTRY, REASONS, REASON_TEXT, READ_METHODS, NO_ARG_BOUND, MAX_UINT256, PRESETS, OTHER_CONTRACT,
    ifaces, rpcClient, createReader, toTuple, ctxForDisplay, decodeSelectors, decodePayerData, selectorAllowed,
    predict, baseline, benchmark, same, isAddr, rewritePayerData,
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
