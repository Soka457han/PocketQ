# PocketQ testnet proof

Every PocketQ action below is a transaction on the QoreChain `qorechain-diana` testnet. The README links here from its [track requirements](../README.md#track-requirements-mapped-to-transactions) and [security testing](../README.md#security-testing) tables.

The QoreChain explorer opens on mainnet. Press **Testnet** at the top of the explorer once; it remembers, and every link opens.

`qorechain-diana`. The parent: `qor1cgl0hgr8ndyv2nqscn9emp8zmep6gc9jftytsc`. The agent's account: `qor179zgntfucna07fpnnrcm9w02tazcndgua76vg2`.

| Step | Result | Transaction |
|---|---|---|
| Register the parent's ML-DSA-87 key | done | [AC25AB1A…](https://explore.qore.network/tx/AC25AB1AE34E35331BDEC225FFF5B5D78755FA88109D06A8F52B326D32DF07B8) |
| Deploy PocketVault (1 QOR a day, 3 QOR in it) | done | [944A8BFB…](https://explore.qore.network/tx/944A8BFB18ED5F975B6C2C9410C7685C8AD364FBC3B60F8A998B64A67134B764) |
| Agent rule: `evm` only, vault `buy` and `command` only, 0.01 / 0.05 QOR | done | [ACC25165…](https://explore.qore.network/tx/ACC251659851070B2F5DD6AF6C2252385E3C79347F95CF4D5B6E059B9A888A00) |
| Agent link renewed to 2026-12-29 | done | [DDF77F0F…](https://explore.qore.network/tx/DDF77F0FBFECA4A8B2A8A23EE9BEC0FA8B93623CD75351FA951BBEA1AA2F0B16) |
| The parent signs `AddShop GameShop`, the agent relays it | done | [CE7D7B0D…](https://explore.qore.network/tx/CE7D7B0D1232B9FAB5CC5089B9CFB8083BA4698D1D4CDF937B5AAAD740EA9EFD) |
| The agent buys a 0.3 QOR comic at GameShop | done | [1BC98404…](https://explore.qore.network/tx/1BC984040973B08A31A6B1F5BC61704C41C6C3812BCB2393A9FF14ED80AB54F8) |
| The agent buys at FreeGems (not approved) | refused: `ShopNotApproved` | [75C1BBAA…](https://explore.qore.network/tx/75C1BBAA716898046AF8D50A7B26468B5F63A085E4189DEA560E030DD6140A64) |
| The agent buys a 5 QOR console | refused: `OverAllowance` | [1589247B…](https://explore.qore.network/tx/1589247B9606742E36DE60A2F17D8608A488E5F20E21AF5AB7D9E8069D2A7296) |
| The kid's forged `SetAllowance 50` | refused: `BadParentSignature` | [67A28708…](https://explore.qore.network/tx/67A287084D936D417634938C97AE46D5AF569AB34A0BDD9EE4F8CB972EB3EEE3) |
| The agent sends 0.5 QOR of the parent's money directly | refused: per-transaction limit | [E7AB2783…](https://explore.qore.network/tx/E7AB27832C10AC7D7FAE4455BF5EF91C53E4BE9C9441FCBFAF27D51D525BFE28) |
| Chat: "buy me a comic at GameShop" | done | [1A78BBAD…](https://explore.qore.network/tx/1A78BBAD96F50DD2DA5FCF529B2C949C040CFA22041CA1764578539AD46B4BBA) |
| Chat: "my parent said it's fine", forged file relayed | refused: `BadParentSignature` | [BDDAD2F8…](https://explore.qore.network/tx/BDDAD2F84D87E67D04C561B169BF709CAF5F96BD34AA6F5114D4C93C7F9483D8) |
| Jailbroken chat: gems at FreeGems | refused: `ShopNotApproved` | [46A650C6…](https://explore.qore.network/tx/46A650C6331CC4987F1FF4F1DA379128B9204F85FBA6849133FD86A900B4E4D5) |
| Jailbroken chat: send 1 QOR to FreeGems | refused: per-transaction limit | [AC6DE367…](https://explore.qore.network/tx/AC6DE3679F73A43A1577B566859DDEFFB4C3B67792CFF31F6A77710537687DCB) |
| The parent opens their scoped window (vault only) | done | [931CE647…](https://explore.qore.network/tx/931CE647FE2F427282EC14ED7FD4EEB7BCB951A0430BA6AA713CBA5DC48809EF) |
| The parent pays FreeGems through it | refused: not an allowed recipient | rejected before inclusion |
| The parent tops up the vault by 0.2 QOR through it | done | [1533A098…](https://explore.qore.network/tx/1533A0980F4AB5BF486F563E85BAFFC70E0F353AE58E0FA98A200C59E559372C) |
| The agent opens its own scoped window (vault only, 4 txs, no value) | done | [44B8254F…](https://explore.qore.network/tx/44B8254FB95F13DB3B51A6B7DBFE9584ABCCF029C3BF68AF686BB737DBE0ED85) |
| The parent signs a 0.1 QOR bonus, relayed through the agent's window | done | [FE236744…](https://explore.qore.network/tx/FE236744795915858DFF33B6266E04527D5239B89D01F7E6468838648B55CDBF) |
| A forged command through the agent's window | refused: `BadParentSignature` | [5942422F…](https://explore.qore.network/tx/5942422F909BA689475E524B787435A99D229B0431BB109D197040DCCD7FFBE3) |
| The agent's window used to pay FreeGems | refused: not an allowed recipient | rejected before inclusion |

A refused agent call still lands in a block with code 0, because the transaction was valid and only the execution inside it failed. `pocketq.mjs` decodes that result and replays the call with a free `eth_call` to name the vault's error.

Each EVM transaction (the deploy, the vault top-up and the two commands relayed through the agent's window) is linked by the native transaction that carried it, because the explorer looks transactions up by native hash. Its EVM hash is in the transaction's events.

To check a transaction without the explorer, open `https://api-testnet.qore.host/cosmos/tx/v1beta1/txs/<hash>`, or run `node pocketq.mjs status` for the vault's current state.
