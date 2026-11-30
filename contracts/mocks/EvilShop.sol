// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IVault {
    function buy(address payable shop, uint256 amount, string calldata item) external;
    function command(uint8 op, address shop, uint256 amount, uint256 keyId, bytes calldata pubkey, bytes calldata sig, bytes calldata data) external;
}

/// Test-only attacker: an approved shop that tries to re-enter the vault when paid,
/// or refuses payment outright.
contract EvilShop {
    IVault public vault;
    uint256 public reentered;
    bool public refuse;

    constructor(IVault v) { vault = v; }
    function setRefuse(bool r) external { refuse = r; }

    receive() external payable {
        if (refuse) revert("no thanks");
        if (reentered++ == 0) vault.buy(payable(address(this)), msg.value, "again");
    }
}
