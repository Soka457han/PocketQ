import hardhatToolboxViemPlugin from "@nomicfoundation/hardhat-toolbox-viem";
import { defineConfig } from "hardhat/config";

// Local tests only. Deploys go through scripts that use the QoreChain SDK,
// because every EVM transaction on QoreChain needs an EVM window first.
export default defineConfig({
  plugins: [hardhatToolboxViemPlugin],
  solidity: { version: "0.8.28", settings: { optimizer: { enabled: true, runs: 200 } } },
});
