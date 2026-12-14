// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

/// @title TreasuryOps (demo target)
/// @notice A stand-in for what an operations agent might be allowed to touch. A mandate can allow
///         `rebalance` up to a bound while `sweepAll` stays out of reach. Holds no funds.
contract TreasuryOps {
    mapping(address => uint256) public rebalancedBy;
    mapping(address => uint256) public calls;

    event Rebalanced(address indexed agent, uint256 amount);
    event Swept(address indexed agent);

    error ZeroAmount();

    /// @notice In-mandate action. Reverts on zero so the "approved, then target reverts" case is easy to show.
    function rebalance(uint256 amount) external {
        if (amount == 0) revert ZeroAmount();
        rebalancedBy[msg.sender] += amount;
        calls[msg.sender] += 1;
        emit Rebalanced(msg.sender, amount);
    }

    /// @notice Out-of-mandate action an agent should never get sponsored gas for.
    function sweepAll() external {
        calls[msg.sender] += 1;
        emit Swept(msg.sender);
    }
}
