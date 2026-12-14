// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {LeashSponsor} from "../src/LeashSponsor.sol";
import {ISponsor} from "../src/ISponsor.sol";
import {TreasuryOps} from "../src/demo/TreasuryOps.sol";

contract MockRegistry {
    mapping(address => uint256) public lockedBalanceOf;
    mapping(address => uint256) public maxGasPriceOf;
    mapping(address => uint256) public pending;

    function setMaxGasPrice(uint256 p) external { maxGasPriceOf[msg.sender] = p; }
    function lockFor(address s) external payable { lockedBalanceOf[s] += msg.value; }
    function lock() external payable { lockedBalanceOf[msg.sender] += msg.value; }
    function withdraw(uint256 a) external {
        require(a == lockedBalanceOf[msg.sender], "full exit only");
        lockedBalanceOf[msg.sender] = 0;
        pending[msg.sender] = a;
    }
    function claim() external {
        uint256 a = pending[msg.sender];
        pending[msg.sender] = 0;
        (bool ok,) = msg.sender.call{value: a}("");
        require(ok);
    }
    function withdrawalOf(address s) external view returns (uint256, uint256) { return (pending[s], 0); }
    function getWithdrawDelayBlocks() external pure returns (uint256) { return 256; }
}

contract LeashSponsorTest is Test {
    LeashSponsor leash;
    MockRegistry reg;
    TreasuryOps ops;

    uint256 constant PRINCIPAL_PK = 0xA11CE;
    uint256 constant STRANGER_PK = 0xBAD;
    address principal;
    address guardian = makeAddr("guardian");
    address agentA = makeAddr("agentA");
    address agentB = makeAddr("agentB");
    address agentC = makeAddr("agentC");

    uint256 constant GWEI = 1e9;
    uint64 constant GAS = 100_000;
    uint128 constant BUDGET = uint128(20 * GAS * GWEI); // twenty calls at 1 gwei

    bytes4 constant REBALANCE = TreasuryOps.rebalance.selector;
    bytes4 constant SWEEP = TreasuryOps.sweepAll.selector;

    function setUp() public {
        reg = new MockRegistry();
        leash = new LeashSponsor(address(reg), 2 * GWEI, 500_000);
        ops = new TreasuryOps();
        principal = vm.addr(PRINCIPAL_PK);
        leash.setPrincipalAllowance(principal, 10 * uint256(BUDGET));
    }

    // ------------------------------------------------------------ helpers

    function _mandate(address agent, uint64 seq) internal view returns (LeashSponsor.Mandate memory m) {
        m = LeashSponsor.Mandate({
            principal: principal,
            agent: agent,
            guardian: guardian,
            target: address(ops),
            selectors: bytes16(REBALANCE),
            argIndex: 0,
            argMax: 1000,
            gasCap: 150_000,
            budgetWei: BUDGET,
            nonceFrom: 0,
            nonceUntil: 100,
            seq: seq
        });
    }

    function _payerData(LeashSponsor.Mandate memory m, uint256 pk) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, leash.mandateDigest(m));
        return abi.encodePacked(abi.encode(m), r, s, v);
    }

    function _ctx(address sender, uint64 nonce, bytes memory data, bytes memory payerData)
        internal
        view
        returns (ISponsor.PaymentContext memory ctx)
    {
        ISponsor.Call[] memory calls = new ISponsor.Call[](1);
        calls[0] = ISponsor.Call({to: address(ops), value: 0, data: data});
        ctx = ISponsor.PaymentContext({
            chainId: block.chainid,
            sender: sender,
            nonce: nonce,
            gasLimit: GAS,
            maxFeePerGas: GWEI,
            effectivePriorityFeePerGas: 0,
            calls: calls,
            payerData: payerData
        });
    }

    function _rebalance(uint256 amount) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(REBALANCE, amount);
    }

    function _pay(address sender, ISponsor.PaymentContext memory ctx) internal returns (bool) {
        vm.prank(sender);
        return leash.willPay(ctx);
    }

    function _reason(address sender, ISponsor.PaymentContext memory ctx) internal view returns (LeashSponsor.Reason r) {
        (, r,,) = leash.explain(ctx, sender);
    }

    function _install(address agent) internal {
        assertTrue(_pay(agent, _ctx(agent, 0, _rebalance(5), _payerData(_mandate(agent, 1), PRINCIPAL_PK))));
    }

    // ------------------------------------------------------------ happy path

    function test_installThenSponsor() public {
        uint256 allowanceBefore = leash.principalAllowanceWei(principal);
        _install(agentA);
        LeashSponsor.Leash memory l = leash.leashOf(agentA);
        assertTrue(l.active);
        assertEq(l.principal, principal);
        assertEq(l.remainingWei, BUDGET - GAS * GWEI);
        assertEq(leash.principalAllowanceWei(principal), allowanceBefore - BUDGET);

        assertTrue(_pay(agentA, _ctx(agentA, 1, _rebalance(1000), "")));
        assertEq(leash.leashOf(agentA).remainingWei, BUDGET - 2 * GAS * GWEI);
    }

    function test_returnsCanonicalTrue() public {
        bytes memory call = abi.encodeCall(
            leash.willPay, (_ctx(agentA, 0, _rebalance(5), _payerData(_mandate(agentA, 1), PRINCIPAL_PK)))
        );
        vm.prank(agentA);
        (bool ok, bytes memory ret) = address(leash).call(call);
        assertTrue(ok);
        assertEq(ret.length, 32);
        assertEq(uint256(bytes32(ret)), 1);
    }

    function test_supportsInterfaceProbes() public view {
        assertTrue(leash.supportsInterface(0x01ffc9a7));
        assertTrue(leash.supportsInterface(0x1e0cf379));
        assertFalse(leash.supportsInterface(0xffffffff));
        assertEq(LeashSponsor.willPay.selector, bytes4(0x1e0cf379));
    }

    // ------------------------------------------------------------ identity & call isolation

    function test_declineNoMandate() public {
        assertEq(uint8(_reason(agentC, _ctx(agentC, 0, _rebalance(5), ""))), uint8(LeashSponsor.Reason.NO_MANDATE));
        assertFalse(_pay(agentC, _ctx(agentC, 0, _rebalance(5), "")));
    }

    function test_declineSpoofedSender() public {
        _install(agentA);
        // C describes A's context but the node calls as C.
        assertEq(uint8(_reason(agentC, _ctx(agentA, 1, _rebalance(5), ""))), uint8(LeashSponsor.Reason.SENDER_MISMATCH));
        assertFalse(_pay(agentC, _ctx(agentA, 1, _rebalance(5), "")));
    }

    function test_declineStolenMandate() public {
        // C replays A's signed mandate in its own payerData.
        bytes memory pd = _payerData(_mandate(agentA, 1), PRINCIPAL_PK);
        assertEq(uint8(_reason(agentC, _ctx(agentC, 0, _rebalance(5), pd))), uint8(LeashSponsor.Reason.WRONG_AGENT));
    }

    function test_declineForgedMandate() public {
        bytes memory pd = _payerData(_mandate(agentA, 1), STRANGER_PK);
        assertEq(uint8(_reason(agentA, _ctx(agentA, 0, _rebalance(5), pd))), uint8(LeashSponsor.Reason.BAD_SIGNATURE));
    }

    function test_declineHighS() public {
        LeashSponsor.Mandate memory m = _mandate(agentA, 1);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(PRINCIPAL_PK, leash.mandateDigest(m));
        uint256 n = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141;
        bytes memory pd = abi.encodePacked(abi.encode(m), r, bytes32(n - uint256(s)), v == 27 ? uint8(28) : uint8(27));
        assertEq(uint8(_reason(agentA, _ctx(agentA, 0, _rebalance(5), pd))), uint8(LeashSponsor.Reason.BAD_SIGNATURE));
    }

    function test_declineReplayedOldMandate() public {
        _install(agentA);
        bytes memory again = _payerData(_mandate(agentA, 1), PRINCIPAL_PK);
        assertEq(uint8(_reason(agentA, _ctx(agentA, 1, _rebalance(5), again))), uint8(LeashSponsor.Reason.STALE_SEQ));
    }

    function test_declineOutOfMandateSelector() public {
        _install(agentA);
        bytes memory sweep = abi.encodeWithSelector(SWEEP);
        assertEq(uint8(_reason(agentA, _ctx(agentA, 1, sweep, ""))), uint8(LeashSponsor.Reason.SELECTOR));
        assertFalse(_pay(agentA, _ctx(agentA, 1, sweep, "")));
    }

    function test_declineArgBound() public {
        _install(agentA);
        assertEq(uint8(_reason(agentA, _ctx(agentA, 1, _rebalance(1001), ""))), uint8(LeashSponsor.Reason.ARG_BOUND));
        assertEq(uint8(_reason(agentA, _ctx(agentA, 1, abi.encodePacked(REBALANCE), ""))), uint8(LeashSponsor.Reason.ARG_MISSING));
    }

    function test_declineWrongTarget() public {
        _install(agentA);
        ISponsor.PaymentContext memory ctx = _ctx(agentA, 1, _rebalance(5), "");
        ctx.calls[0].to = address(0xBEEF);
        assertEq(uint8(_reason(agentA, ctx)), uint8(LeashSponsor.Reason.WRONG_TARGET));
        ctx.calls[0].to = address(leash);
        assertEq(uint8(_reason(agentA, ctx)), uint8(LeashSponsor.Reason.SELF_TARGET));
    }

    function test_declineValueAndMultiCall() public {
        _install(agentA);
        ISponsor.PaymentContext memory ctx = _ctx(agentA, 1, _rebalance(5), "");
        ctx.calls[0].value = 1;
        assertEq(uint8(_reason(agentA, ctx)), uint8(LeashSponsor.Reason.NONZERO_VALUE));
        ctx.calls = new ISponsor.Call[](2);
        assertEq(uint8(_reason(agentA, ctx)), uint8(LeashSponsor.Reason.NOT_SINGLE_CALL));
    }

    function test_declineGasAndFeeCaps() public {
        _install(agentA);
        ISponsor.PaymentContext memory ctx = _ctx(agentA, 1, _rebalance(5), "");
        ctx.gasLimit = 150_001;
        assertEq(uint8(_reason(agentA, ctx)), uint8(LeashSponsor.Reason.GAS_CAP));
        ctx.gasLimit = 500_001;
        assertEq(uint8(_reason(agentA, ctx)), uint8(LeashSponsor.Reason.GLOBAL_GAS_CAP));
        ctx.gasLimit = GAS;
        ctx.maxFeePerGas = 2 * GWEI + 1;
        assertEq(uint8(_reason(agentA, ctx)), uint8(LeashSponsor.Reason.FEE_CAP));
    }

    function test_declineWrongChain() public {
        ISponsor.PaymentContext memory ctx = _ctx(agentA, 0, _rebalance(5), "");
        ctx.chainId = 1;
        assertEq(uint8(_reason(agentA, ctx)), uint8(LeashSponsor.Reason.WRONG_CHAIN));
    }

    function test_nonceWindowExpiry() public {
        LeashSponsor.Mandate memory m = _mandate(agentA, 1);
        m.nonceFrom = 3;
        m.nonceUntil = 5;
        bytes memory pd = _payerData(m, PRINCIPAL_PK);
        assertEq(uint8(_reason(agentA, _ctx(agentA, 2, _rebalance(5), pd))), uint8(LeashSponsor.Reason.NONCE_WINDOW));
        assertTrue(_pay(agentA, _ctx(agentA, 3, _rebalance(5), pd)));
        assertTrue(_pay(agentA, _ctx(agentA, 4, _rebalance(5), "")));
        assertEq(uint8(_reason(agentA, _ctx(agentA, 5, _rebalance(5), ""))), uint8(LeashSponsor.Reason.NONCE_WINDOW));
    }

    // ------------------------------------------------------------ budget & accounting

    function test_budgetExhaustion() public {
        _install(agentA); // call 1 of 20
        for (uint64 n = 1; n < 20; ++n) {
            assertTrue(_pay(agentA, _ctx(agentA, n, _rebalance(5), "")));
        }
        assertEq(leash.leashOf(agentA).remainingWei, 0);
        assertEq(uint8(_reason(agentA, _ctx(agentA, 20, _rebalance(5), ""))), uint8(LeashSponsor.Reason.BUDGET));
    }

    function test_noAllowance() public {
        leash.setPrincipalAllowance(principal, BUDGET - 1);
        bytes memory pd = _payerData(_mandate(agentA, 1), PRINCIPAL_PK);
        assertEq(uint8(_reason(agentA, _ctx(agentA, 0, _rebalance(5), pd))), uint8(LeashSponsor.Reason.NO_ALLOWANCE));
    }

    function test_reinstallRefundsUnspentToSamePrincipal() public {
        uint256 start = leash.principalAllowanceWei(principal);
        _install(agentA);
        bytes memory pd = _payerData(_mandate(agentA, 2), PRINCIPAL_PK);
        assertTrue(_pay(agentA, _ctx(agentA, 1, _rebalance(5), pd)));
        // Two calls spent in total; the first mandate's remainder came back before the second debit.
        assertEq(leash.principalAllowanceWei(principal) + leash.leashOf(agentA).remainingWei, start - 2 * GAS * GWEI);
    }

    function test_agentsAreIsolated() public {
        _install(agentA);
        _install(agentB);
        uint128 bBefore = leash.leashOf(agentB).remainingWei;
        for (uint64 n = 1; n < 10; ++n) _pay(agentA, _ctx(agentA, n, _rebalance(5), ""));
        assertEq(leash.leashOf(agentB).remainingWei, bBefore);
    }

    function test_approvedCallWritesOnlyAgentSlot() public {
        _install(agentA);
        vm.record();
        _pay(agentA, _ctx(agentA, 1, _rebalance(5), ""));
        (, bytes32[] memory writes) = vm.accesses(address(leash));
        assertEq(writes.length, 1, "exactly one storage write per approved call");
        // That slot belongs to agentA's Leash (remainingWei lives in the struct, base slot keyed by agentA).
        bytes32 base = keccak256(abi.encode(agentA, uint256(4)));
        assertEq(uint256(writes[0]) - uint256(base), 3, "remainingWei slot of agentA");
    }

    function test_declineWritesNothing() public {
        _install(agentA);
        vm.record();
        _pay(agentA, _ctx(agentA, 1, abi.encodeWithSelector(SWEEP), ""));
        (, bytes32[] memory writes) = vm.accesses(address(leash));
        assertEq(writes.length, 0);
    }

    // ------------------------------------------------------------ veto

    function test_vetoStopsAgentAndRefunds() public {
        _install(agentA);
        ISponsor.PaymentContext memory ctx = _ctx(agentA, 1, _rebalance(5), "");
        assertEq(uint8(_reason(agentA, ctx)), uint8(LeashSponsor.Reason.OK));
        uint256 allowance = leash.principalAllowanceWei(principal);
        uint128 remaining = leash.leashOf(agentA).remainingWei;

        vm.prank(guardian);
        leash.veto(agentA);

        assertEq(uint8(_reason(agentA, ctx)), uint8(LeashSponsor.Reason.REVOKED));
        assertFalse(_pay(agentA, ctx));
        assertEq(leash.principalAllowanceWei(principal), allowance + remaining);
        assertEq(leash.leashOf(agentA).remainingWei, 0);

        // A renewal signed before the veto is dead; only one signed after reading the new seq works.
        bytes memory presigned = _payerData(_mandate(agentA, 2), PRINCIPAL_PK);
        assertEq(uint8(_reason(agentA, _ctx(agentA, 1, _rebalance(5), presigned))), uint8(LeashSponsor.Reason.STALE_SEQ));
        uint64 next = leash.leashOf(agentA).seq + 1;
        bytes memory pd = _payerData(_mandate(agentA, next), PRINCIPAL_PK);
        assertTrue(_pay(agentA, _ctx(agentA, 1, _rebalance(5), pd)));
    }

    function test_vetoAuthorization() public {
        _install(agentA);
        vm.prank(agentA);
        vm.expectRevert(LeashSponsor.NotAuthorized.selector);
        leash.veto(agentA);
        vm.prank(principal);
        leash.veto(agentA);
        // Vetoing again (e.g. to kill renewals signed later) still works and only raises the floor.
        uint64 floor = leash.leashOf(agentA).seq;
        leash.veto(agentA);
        assertGt(leash.leashOf(agentA).seq, floor);
        vm.expectRevert(LeashSponsor.NotActive.selector);
        leash.veto(agentB); // never had a mandate
    }

    // ------------------------------------------------------------ review regressions

    /// A compromised agent holding a pre-signed renewal cannot re-arm itself after a veto.
    function test_vetoKillsPresignedRenewals() public {
        _install(agentA);
        LeashSponsor.Mandate memory renewal = _mandate(agentA, 5);
        renewal.guardian = address(0); // would also lock the guardian out if it could install
        bytes memory pd = _payerData(renewal, PRINCIPAL_PK);
        vm.prank(guardian);
        leash.veto(agentA);
        assertEq(uint8(_reason(agentA, _ctx(agentA, 1, _rebalance(5), pd))), uint8(LeashSponsor.Reason.STALE_SEQ));
        assertFalse(_pay(agentA, _ctx(agentA, 1, _rebalance(5), pd)));
    }

    /// "Unlimited" allowance must never make veto or reinstall revert.
    function test_vetoWorksWithMaxAllowance() public {
        _install(agentA);
        leash.setPrincipalAllowance(principal, type(uint256).max);
        vm.prank(guardian);
        leash.veto(agentA);
        assertFalse(leash.leashOf(agentA).active);
        assertEq(leash.principalAllowanceWei(principal), type(uint256).max);
        // and an unlimited principal can still install (allowance stays unlimited)
        uint64 next = leash.leashOf(agentA).seq + 1;
        assertTrue(_pay(agentA, _ctx(agentA, 1, _rebalance(5), _payerData(_mandate(agentA, next), PRINCIPAL_PK))));
        assertEq(leash.principalAllowanceWei(principal), type(uint256).max);
    }

    /// The install transaction may use gasCap + INSTALL_GAS_ALLOWANCE; follow-ups are held to gasCap.
    function test_installGasAllowance() public {
        LeashSponsor.Mandate memory m = _mandate(agentA, 1);
        bytes memory pd = _payerData(m, PRINCIPAL_PK);
        ISponsor.PaymentContext memory ctx = _ctx(agentA, 0, _rebalance(5), pd);
        ctx.gasLimit = m.gasCap + leash.INSTALL_GAS_ALLOWANCE();
        assertEq(uint8(_reason(agentA, ctx)), uint8(LeashSponsor.Reason.OK));
        ctx.gasLimit += 1;
        assertEq(uint8(_reason(agentA, ctx)), uint8(LeashSponsor.Reason.GAS_CAP));
    }

    /// Cold install willPay fits in what a gasCap+allowance transaction leaves after intrinsic gas.
    function test_installFitsInAllowedGas() public {
        LeashSponsor.Mandate memory m = _mandate(agentA, 1);
        bytes memory pd = _payerData(m, PRINCIPAL_PK);
        ISponsor.PaymentContext memory ctx = _ctx(agentA, 0, _rebalance(5), pd);
        uint256 txGas = uint256(m.gasCap) + leash.INSTALL_GAS_ALLOWANCE();
        ctx.gasLimit = uint64(txGas);
        // Budget: tx gas minus intrinsic (21k + calldata, generously 16 gas/byte of payerData+data)
        // minus a cold first rebalance (~70k) must still cover willPay.
        uint256 forWillPay = txGas - 21_000 - 16 * (pd.length + 36) - 80_000;
        vm.cool(address(leash));
        vm.prank(agentA);
        uint256 g0 = gasleft();
        (bool ok, bytes memory ret) = address(leash).call{gas: forWillPay}(abi.encodeCall(leash.willPay, (ctx)));
        uint256 used = g0 - gasleft();
        emit log_named_uint("install willPay gas", used);
        assertTrue(ok);
        assertEq(uint256(bytes32(ret)), 1);
    }

    function test_reinstallAcrossPrincipalsRefundsOldPrincipal() public {
        uint256 p2pk = 0xB0B;
        address p2 = vm.addr(p2pk);
        leash.setPrincipalAllowance(p2, uint256(BUDGET));
        _install(agentA);
        uint256 p1Before = leash.principalAllowanceWei(principal);
        uint128 left = leash.leashOf(agentA).remainingWei;
        LeashSponsor.Mandate memory m = _mandate(agentA, 2);
        m.principal = p2;
        assertTrue(_pay(agentA, _ctx(agentA, 1, _rebalance(5), _payerData(m, p2pk))));
        assertEq(leash.principalAllowanceWei(principal), p1Before + left);
        assertEq(leash.principalAllowanceWei(p2), 0);
        assertEq(leash.leashOf(agentA).principal, p2);
    }

    function test_multiSelectorAndNoArgBound() public {
        LeashSponsor.Mandate memory m = _mandate(agentA, 1);
        m.selectors = bytes16(abi.encodePacked(REBALANCE, SWEEP, bytes4(0), bytes4(0)));
        m.argIndex = leash.NO_ARG_BOUND();
        bytes memory pd = _payerData(m, PRINCIPAL_PK);
        assertTrue(_pay(agentA, _ctx(agentA, 0, _rebalance(10 ** 30), pd)));
        assertTrue(_pay(agentA, _ctx(agentA, 1, abi.encodeWithSelector(SWEEP), "")));
        assertFalse(_pay(agentA, _ctx(agentA, 2, abi.encodeWithSelector(bytes4(0)), "")));
    }

    function test_badPayerDataAndBadMandate() public {
        assertEq(uint8(_reason(agentA, _ctx(agentA, 0, _rebalance(5), hex"01"))), uint8(LeashSponsor.Reason.BAD_PAYER_DATA));
        LeashSponsor.Mandate memory m = _mandate(agentA, 1);
        m.nonceUntil = m.nonceFrom; // empty window
        assertEq(uint8(_reason(agentA, _ctx(agentA, 0, _rebalance(5), _payerData(m, PRINCIPAL_PK)))), uint8(LeashSponsor.Reason.BAD_MANDATE));
        m = _mandate(agentA, 1);
        m.target = address(leash);
        assertEq(uint8(_reason(agentA, _ctx(agentA, 0, _rebalance(5), _payerData(m, PRINCIPAL_PK)))), uint8(LeashSponsor.Reason.BAD_MANDATE));
    }

    function test_vZeroOneAccepted() public {
        LeashSponsor.Mandate memory m = _mandate(agentA, 1);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(PRINCIPAL_PK, leash.mandateDigest(m));
        bytes memory pd = abi.encodePacked(abi.encode(m), r, s, v - 27);
        assertEq(uint8(_reason(agentA, _ctx(agentA, 0, _rebalance(5), pd))), uint8(LeashSponsor.Reason.OK));
    }

    function test_pause() public {
        _install(agentA);
        leash.setConfig(true, 2 * GWEI, 500_000);
        assertEq(uint8(_reason(agentA, _ctx(agentA, 1, _rebalance(5), ""))), uint8(LeashSponsor.Reason.PAUSED));
    }

    function test_operatorOnly() public {
        vm.startPrank(agentA);
        vm.expectRevert(LeashSponsor.NotOperator.selector);
        leash.setPrincipalAllowance(agentA, 1 ether);
        vm.expectRevert(LeashSponsor.NotOperator.selector);
        leash.setConfig(false, 0, 0);
        vm.expectRevert(LeashSponsor.NotOperator.selector);
        leash.sweep(payable(agentA));
        vm.stopPrank();
    }

    function test_vaultLifecycle() public {
        leash.setVaultMaxGasPrice(GWEI);
        leash.fundAndLock{value: 21 ether}();
        assertEq(leash.lockedBalance(), 21 ether);
        assertEq(reg.maxGasPriceOf(address(leash)), GWEI);
        leash.requestVaultExit();
        leash.claimVaultExit();
        address payable to = payable(makeAddr("treasury"));
        leash.sweep(to);
        assertEq(to.balance, 21 ether);
    }

    // ------------------------------------------------------------ fuzz

    /// The agent can never reserve more than its budget, whatever gas/fee mix it signs.
    function testFuzz_neverExceedsBudget(uint64[8] memory gasLimits, uint8[8] memory fees) public {
        _install(agentA);
        uint256 reserved = GAS * GWEI;
        for (uint64 i; i < 8; ++i) {
            ISponsor.PaymentContext memory ctx = _ctx(agentA, i + 1, _rebalance(5), "");
            ctx.gasLimit = uint64(bound(gasLimits[i], 21_000, 150_000));
            ctx.maxFeePerGas = bound(fees[i], 1, 2) * GWEI;
            if (_pay(agentA, ctx)) reserved += uint256(ctx.gasLimit) * ctx.maxFeePerGas;
        }
        assertLe(reserved, BUDGET);
        assertEq(leash.leashOf(agentA).remainingWei, BUDGET - reserved);
    }

    /// Any calldata whose selector is not in the mandate is declined.
    function testFuzz_outOfMandateSelectorDeclined(bytes4 sel, bytes memory tail) public {
        vm.assume(sel != REBALANCE);
        _install(agentA);
        assertFalse(_pay(agentA, _ctx(agentA, 1, abi.encodePacked(sel, tail), "")));
    }

    /// Any bounded argument above argMax is declined; at or below is approved.
    function testFuzz_argBound(uint256 amount) public {
        _install(agentA);
        bool ok = _pay(agentA, _ctx(agentA, 1, _rebalance(amount), ""));
        assertEq(ok, amount <= 1000);
    }
}
