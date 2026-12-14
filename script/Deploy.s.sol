// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {LeashSponsor} from "../src/LeashSponsor.sol";
import {TreasuryOps} from "../src/demo/TreasuryOps.sol";

/// forge script script/Deploy.s.sol --rpc-url $PHAROS_RPC_URL --private-key $OPERATOR_KEY --broadcast --legacy
contract Deploy is Script {
    address constant REGISTRY = 0x6971878D08a820dCd2ac83a879752788aDE4F6C5;

    function run() external {
        uint256 feeCap = vm.envOr("LEASH_FEE_CAP_WEI", uint256(2 gwei));
        uint64 gasPerTx = uint64(vm.envOr("LEASH_MAX_GAS_PER_TX", uint256(600_000)));
        vm.startBroadcast();
        TreasuryOps ops = new TreasuryOps();
        LeashSponsor leash = new LeashSponsor(REGISTRY, feeCap, gasPerTx);
        vm.stopBroadcast();
        console2.log("TreasuryOps", address(ops));
        console2.log("LeashSponsor", address(leash));
    }
}
