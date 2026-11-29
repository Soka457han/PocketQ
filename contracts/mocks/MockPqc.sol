// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// Test-only stand-in for the QoreChain precompiles, which Hardhat's local EVM
/// lacks. Its runtime code is copied to 0x..0a01 and 0x..0a02 in the tests.
/// A signature is "valid" when it equals keccak256("ok", key, message).
/// Storage slot 0 = 1 means "no key registered", slot 1 = 1 means "not proven".
contract MockPqc {
    uint256 internal unregistered;
    uint256 internal unproven;

    function pqcVerify(bytes calldata pubkey, bytes calldata signature, bytes calldata message)
        external pure returns (bool)
    {
        return keccak256(signature) == keccak256(abi.encodePacked(keccak256(abi.encodePacked("ok", pubkey, message))));
    }

    function pqcKeyStatus(address) external view returns (bool, uint8, bytes memory, bool) {
        bool registered = unregistered == 0;
        return (registered, 1, registered ? bytes(hex"c0ffee") : bytes(""), unproven == 0);
    }
}
