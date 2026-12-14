// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {ISponsor, ISponsorRegistry} from "./ISponsor.sol";

/**
 * @title LeashSponsor
 * @notice A Pharos 0x53 gas payer for AI agents. An agent key holds no PROS and can only spend
 *         sponsored gas inside a mandate that its human principal signed off-chain (EIP-712).
 *         The rules live in the payer, so a compromised agent process cannot talk its way past them.
 *
 * Mandate lifecycle
 *   1. The operator grants a principal a gas allowance (`setPrincipalAllowance`).
 *   2. The principal signs a `Mandate` for one agent: target, up to four selectors, an optional
 *      bound on one ABI argument word, a per-tx gas cap, a wei budget and an agent-nonce window.
 *   3. The agent's first 0x53 carries `abi.encode(mandate) ‖ r ‖ s ‖ v` in `payerData`.
 *      `willPay` verifies the signature, moves `budgetWei` from the principal's allowance to the
 *      agent and evaluates the same call against the new mandate. Later calls send `payerData = 0x`.
 *   4. The guardian (or principal, or operator) can `veto` an agent at any time; the unspent budget
 *      returns to the principal. Only a new mandate with a higher `seq` re-enables the agent.
 *
 * willPay rules (Atlantic v0.19.0)
 *   - Declines return `false`, never revert, except on malformed `payerData` (decode revert = decline).
 *   - Trusts `msg.sender` only; `ctx.sender` must equal it.
 *   - Deterministic: no block number/timestamp/hash and no external calls. Expiry uses the agent's
 *     own transaction nonce (`ctx.nonce`), which every node sees identically.
 *   - Parallel-safe: an approved call writes exactly one slot, `leashes[agent].remainingWei`.
 *     A mandate install additionally writes the agent's other slots and its principal's allowance.
 *   - Approved accounting survives a target revert (protocol rule). The budget is a reservation of
 *     `gasLimit * maxFeePerGas`, so callers should size `gasLimit` from an estimate.
 */
contract LeashSponsor is ISponsor {
    // ------------------------------------------------------------------ types

    /// @notice Off-chain authorisation a principal signs for one agent.
    struct Mandate {
        address principal; // signer; pays from its allowance
        address agent; // the 0x53 sender this mandate binds
        address guardian; // may veto the agent (zero = principal/operator only)
        address target; // the only contract the agent may call
        bytes16 selectors; // up to four left-packed 4-byte selectors, zero slots unused
        uint8 argIndex; // ABI word (after the selector) bounded by argMax; NO_ARG_BOUND disables
        uint256 argMax; // inclusive upper bound for that word
        uint64 gasCap; // max ctx.gasLimit per call
        uint128 budgetWei; // total reservation budget moved from the principal to the agent
        uint64 nonceFrom; // first agent nonce allowed (inclusive)
        uint64 nonceUntil; // agent nonce at which the mandate expires (exclusive)
        uint64 seq; // strictly increasing per agent; blocks replay of older mandates
    }

    /// @notice Per-agent state. Every field is keyed by the agent, so agents never share a slot.
    struct Leash {
        address principal;
        uint64 seq;
        bool active;
        uint8 argIndex;
        address target;
        uint64 gasCap;
        address guardian;
        uint64 nonceFrom;
        bytes16 selectors;
        uint128 remainingWei; // the only slot written on an approved call
        uint64 nonceUntil;
        uint256 argMax;
    }

    /// @notice Why a context is declined. `OK` means approve.
    enum Reason {
        OK,
        PAUSED,
        WRONG_CHAIN,
        SENDER_MISMATCH,
        NOT_SINGLE_CALL,
        NONZERO_VALUE,
        SELF_TARGET,
        FEE_CAP,
        GLOBAL_GAS_CAP,
        NO_MANDATE,
        REVOKED,
        BAD_PAYER_DATA,
        BAD_MANDATE,
        WRONG_AGENT,
        STALE_SEQ,
        BAD_SIGNATURE,
        NO_ALLOWANCE,
        NONCE_WINDOW,
        WRONG_TARGET,
        SELECTOR,
        ARG_MISSING,
        ARG_BOUND,
        GAS_CAP,
        BUDGET
    }

    // ------------------------------------------------------------------ constants

    uint8 public constant NO_ARG_BOUND = type(uint8).max;
    /// @dev abi.encode(Mandate) is 12 static words; followed by r (32), s (32), v (1).
    uint256 public constant INSTALL_PAYER_DATA_LENGTH = 12 * 32 + 65;
    /// @dev Extra gas allowed above the mandate's gasCap on the install transaction only: decoding,
    ///      ecrecover and first-time (cold, zero-to-nonzero) writes of the agent's slots.
    uint64 public constant INSTALL_GAS_ALLOWANCE = 300_000;
    /// @dev Sequence jump applied by veto; invalidates every mandate signed before the veto.
    uint64 public constant VETO_SEQ_JUMP = 1 << 32;

    bytes32 public constant MANDATE_TYPEHASH = keccak256(
        "Mandate(address principal,address agent,address guardian,address target,bytes16 selectors,"
        "uint8 argIndex,uint256 argMax,uint64 gasCap,uint128 budgetWei,uint64 nonceFrom,uint64 nonceUntil,uint64 seq)"
    );
    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant NAME_HASH = keccak256("Leash");
    bytes32 private constant VERSION_HASH = keccak256("1");
    uint256 private constant HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0;

    bytes4 private constant ERC165_ID = 0x01ffc9a7;
    bytes4 private constant WILLPAY_ID = 0x1e0cf379;

    // ------------------------------------------------------------------ storage

    ISponsorRegistry public immutable registry;
    bytes32 private immutable _domainSeparator;
    uint256 private immutable _chainId;

    address public operator;
    bool public paused;
    uint256 public maxFeePerGasCap; // global ceiling on ctx.maxFeePerGas (0 = no ceiling)
    uint64 public maxGasPerTx; // global ceiling on ctx.gasLimit (0 = no ceiling)

    mapping(address principal => uint256) public principalAllowanceWei;
    mapping(address agent => Leash) internal _leashes;

    // ------------------------------------------------------------------ events

    event Sponsored(
        address indexed agent,
        address indexed principal,
        uint64 nonce,
        bytes4 selector,
        uint256 reservedWei,
        uint256 remainingWei
    );
    event MandateInstalled(
        address indexed agent, address indexed principal, uint64 seq, bytes32 digest, uint256 budgetWei
    );
    event Vetoed(address indexed agent, address indexed by, uint256 refundedWei);
    event PrincipalAllowanceSet(address indexed principal, uint256 allowanceWei);
    event ConfigChanged(bool paused, uint256 maxFeePerGasCap, uint64 maxGasPerTx);
    event OperatorTransferred(address indexed from, address indexed to);

    error NotOperator();
    error NotAuthorized();
    error NotActive();
    error TransferFailed();

    modifier onlyOperator() {
        if (msg.sender != operator) revert NotOperator();
        _;
    }

    constructor(address registry_, uint256 maxFeePerGasCap_, uint64 maxGasPerTx_) {
        registry = ISponsorRegistry(registry_);
        operator = msg.sender;
        maxFeePerGasCap = maxFeePerGasCap_;
        maxGasPerTx = maxGasPerTx_;
        _chainId = block.chainid;
        _domainSeparator = keccak256(abi.encode(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, block.chainid, address(this)));
        emit OperatorTransferred(address(0), msg.sender);
        emit ConfigChanged(false, maxFeePerGasCap_, maxGasPerTx_);
    }

    // ------------------------------------------------------------------ willPay

    /// @inheritdoc ISponsor
    function willPay(PaymentContext calldata ctx) external override returns (bool) {
        (Reason reason, bool install, Mandate memory terms, uint256 reserve) = _evaluate(ctx, msg.sender);
        if (reason != Reason.OK) return false;

        if (install) _install(terms);

        Leash storage l = _leashes[msg.sender];
        uint256 remaining = uint256(l.remainingWei) - reserve; // checked in _evaluate
        l.remainingWei = uint128(remaining);

        emit Sponsored(msg.sender, l.principal, ctx.nonce, bytes4(ctx.calls[0].data[:4]), reserve, remaining);
        return true;
    }

    /// @notice Dry-run of `willPay` for the caller. Use via `eth_call` with `from` = the agent.
    function preview(PaymentContext calldata ctx)
        external
        view
        returns (bool ok, Reason reason, uint256 reservedWei, bool installsMandate)
    {
        return explain(ctx, msg.sender);
    }

    /// @notice Same as `preview` for an arbitrary caller. Read-only; grants nothing.
    function explain(PaymentContext calldata ctx, address caller)
        public
        view
        returns (bool ok, Reason reason, uint256 reservedWei, bool installsMandate)
    {
        Mandate memory terms;
        (reason, installsMandate, terms, reservedWei) = _evaluate(ctx, caller);
        ok = reason == Reason.OK;
    }

    // ------------------------------------------------------------------ guardian / principal

    /// @notice Stop an agent immediately. Callable by its guardian, its principal or the operator.
    ///         The unspent budget returns to the principal's allowance, and the agent's sequence floor
    ///         jumps by VETO_SEQ_JUMP, so every mandate signed before the veto (including unused,
    ///         pre-signed renewals the agent may hold) becomes STALE_SEQ. Only a mandate the principal
    ///         signs after reading the new `seq` can re-enable the agent. Never reverts on accounting.
    function veto(address agent) external {
        Leash storage l = _leashes[agent];
        if (l.seq == 0) revert NotActive();
        if (msg.sender != l.guardian && msg.sender != l.principal && msg.sender != operator) {
            revert NotAuthorized();
        }
        uint256 refund = l.remainingWei;
        l.active = false;
        l.remainingWei = 0;
        l.seq = l.seq > type(uint64).max - VETO_SEQ_JUMP ? type(uint64).max : l.seq + VETO_SEQ_JUMP;
        _credit(l.principal, refund);
        emit Vetoed(agent, msg.sender, refund);
    }

    // ------------------------------------------------------------------ operator

    function setPrincipalAllowance(address principal, uint256 allowanceWei) external onlyOperator {
        principalAllowanceWei[principal] = allowanceWei;
        emit PrincipalAllowanceSet(principal, allowanceWei);
    }

    function setConfig(bool paused_, uint256 maxFeePerGasCap_, uint64 maxGasPerTx_) external onlyOperator {
        paused = paused_;
        maxFeePerGasCap = maxFeePerGasCap_;
        maxGasPerTx = maxGasPerTx_;
        emit ConfigChanged(paused_, maxFeePerGasCap_, maxGasPerTx_);
    }

    function transferOperator(address next) external onlyOperator {
        emit OperatorTransferred(operator, next);
        operator = next;
    }

    /// @notice Set the registry gas-price cap before locking. Raising it raises the water level.
    function setVaultMaxGasPrice(uint256 priceWei) external onlyOperator {
        registry.setMaxGasPrice(priceWei);
    }

    function fundAndLock() external payable onlyOperator {
        registry.lockFor{value: msg.value}(address(this));
    }

    /// @notice Start a full exit. Sponsorship stops while the exit is pending.
    function requestVaultExit() external onlyOperator {
        registry.withdraw(registry.lockedBalanceOf(address(this)));
    }

    function claimVaultExit() external onlyOperator {
        registry.claim();
    }

    function sweep(address payable to) external onlyOperator {
        (bool ok,) = to.call{value: address(this).balance}("");
        if (!ok) revert TransferFailed();
    }

    receive() external payable {}

    // ------------------------------------------------------------------ views

    function supportsInterface(bytes4 id) external pure returns (bool) {
        return id == ERC165_ID || id == WILLPAY_ID;
    }

    function leashOf(address agent) external view returns (Leash memory) {
        return _leashes[agent];
    }

    function domainSeparator() public view returns (bytes32) {
        return _domainSeparator;
    }

    function mandateDigest(Mandate memory m) public view returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", _domainSeparator, keccak256(abi.encode(MANDATE_TYPEHASH, m))));
    }

    function lockedBalance() external view returns (uint256) {
        return registry.lockedBalanceOf(address(this));
    }

    // ------------------------------------------------------------------ internals

    function _evaluate(PaymentContext calldata ctx, address caller)
        internal
        view
        returns (Reason, bool install, Mandate memory terms, uint256 reserve)
    {
        if (paused) return (Reason.PAUSED, false, terms, 0);
        if (ctx.chainId != _chainId || block.chainid != _chainId) return (Reason.WRONG_CHAIN, false, terms, 0);
        if (ctx.sender != caller) return (Reason.SENDER_MISMATCH, false, terms, 0);
        if (ctx.calls.length != 1) return (Reason.NOT_SINGLE_CALL, false, terms, 0);
        Call calldata c = ctx.calls[0];
        if (c.value != 0) return (Reason.NONZERO_VALUE, false, terms, 0);
        if (c.to == address(this) || c.to == address(registry)) return (Reason.SELF_TARGET, false, terms, 0);
        if (maxFeePerGasCap != 0 && ctx.maxFeePerGas > maxFeePerGasCap) return (Reason.FEE_CAP, false, terms, 0);
        if (maxGasPerTx != 0 && ctx.gasLimit > maxGasPerTx) return (Reason.GLOBAL_GAS_CAP, false, terms, 0);

        Leash storage l = _leashes[caller];
        uint256 remaining;
        if (ctx.payerData.length != 0) {
            Reason r;
            (r, terms) = _checkInstall(ctx.payerData, caller, l);
            if (r != Reason.OK) return (r, false, terms, 0);
            install = true;
            remaining = terms.budgetWei;
        } else {
            if (l.seq == 0) return (Reason.NO_MANDATE, false, terms, 0);
            if (!l.active) return (Reason.REVOKED, false, terms, 0);
            terms.target = l.target;
            terms.selectors = l.selectors;
            terms.argIndex = l.argIndex;
            terms.argMax = l.argMax;
            terms.gasCap = l.gasCap;
            terms.nonceFrom = l.nonceFrom;
            terms.nonceUntil = l.nonceUntil;
            remaining = l.remainingWei;
        }

        if (ctx.nonce < terms.nonceFrom || ctx.nonce >= terms.nonceUntil) {
            return (Reason.NONCE_WINDOW, install, terms, 0);
        }
        if (c.to != terms.target) return (Reason.WRONG_TARGET, install, terms, 0);
        if (c.data.length < 4 || !_selectorAllowed(terms.selectors, bytes4(c.data[:4]))) {
            return (Reason.SELECTOR, install, terms, 0);
        }
        if (terms.argIndex != NO_ARG_BOUND) {
            uint256 start = 4 + uint256(terms.argIndex) * 32;
            if (c.data.length < start + 32) return (Reason.ARG_MISSING, install, terms, 0);
            if (uint256(bytes32(c.data[start:start + 32])) > terms.argMax) {
                return (Reason.ARG_BOUND, install, terms, 0);
            }
        }
        if (ctx.gasLimit > uint256(terms.gasCap) + (install ? INSTALL_GAS_ALLOWANCE : 0)) {
            return (Reason.GAS_CAP, install, terms, 0);
        }

        reserve = uint256(ctx.gasLimit) * ctx.maxFeePerGas;
        if (reserve > remaining) return (Reason.BUDGET, install, terms, 0);
        return (Reason.OK, install, terms, reserve);
    }

    function _checkInstall(bytes calldata payerData, address caller, Leash storage l)
        internal
        view
        returns (Reason, Mandate memory m)
    {
        if (payerData.length != INSTALL_PAYER_DATA_LENGTH) return (Reason.BAD_PAYER_DATA, m);
        m = abi.decode(payerData[:384], (Mandate));
        if (
            m.principal == address(0) || m.target == address(0) || m.target == address(this)
                || m.target == address(registry) || m.selectors == bytes16(0) || m.nonceUntil <= m.nonceFrom
                || m.gasCap == 0 || m.budgetWei == 0
        ) return (Reason.BAD_MANDATE, m);
        if (m.agent != caller) return (Reason.WRONG_AGENT, m);
        if (m.seq <= l.seq) return (Reason.STALE_SEQ, m);

        bytes32 r = bytes32(payerData[384:416]);
        bytes32 s = bytes32(payerData[416:448]);
        uint8 v = uint8(payerData[448]);
        if (v < 27) v += 27;
        if (uint256(s) > HALF_N || (v != 27 && v != 28)) return (Reason.BAD_SIGNATURE, m);
        address signer = ecrecover(mandateDigest(m), v, r, s);
        if (signer == address(0) || signer != m.principal) return (Reason.BAD_SIGNATURE, m);

        uint256 available = principalAllowanceWei[m.principal];
        if (l.active && l.principal == m.principal) available = _satAdd(available, l.remainingWei);
        if (available < m.budgetWei) return (Reason.NO_ALLOWANCE, m);
        return (Reason.OK, m);
    }

    function _install(Mandate memory m) internal {
        Leash storage l = _leashes[m.agent];
        if (l.active && l.remainingWei != 0) _credit(l.principal, l.remainingWei);
        uint256 a = principalAllowanceWei[m.principal];
        if (a != type(uint256).max) principalAllowanceWei[m.principal] = a - m.budgetWei; // max = unlimited

        l.principal = m.principal;
        l.seq = m.seq;
        l.active = true;
        l.argIndex = m.argIndex;
        l.target = m.target;
        l.gasCap = m.gasCap;
        l.guardian = m.guardian;
        l.nonceFrom = m.nonceFrom;
        l.selectors = m.selectors;
        l.remainingWei = m.budgetWei;
        l.nonceUntil = m.nonceUntil;
        l.argMax = m.argMax;

        emit MandateInstalled(m.agent, m.principal, m.seq, mandateDigest(m), m.budgetWei);
    }

    function _credit(address principal, uint256 amount) internal {
        principalAllowanceWei[principal] = _satAdd(principalAllowanceWei[principal], amount);
    }

    function _satAdd(uint256 a, uint256 b) internal pure returns (uint256) {
        unchecked {
            uint256 c = a + b;
            return c < a ? type(uint256).max : c;
        }
    }

    function _selectorAllowed(bytes16 set, bytes4 sel) internal pure returns (bool) {
        if (sel == bytes4(0)) return false;
        for (uint256 i; i < 4; ++i) {
            if (bytes4(set << (i * 32)) == sel) return true;
        }
        return false;
    }
}
