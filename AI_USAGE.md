# AI usage

PocketQ uses AI in two places: inside the product, and to build it.

## In the product

The kid talks to an LLM agent (`chat.mjs`), Qwen `qwen3.8-max` through an OpenAI-compatible API. It has three tools: `get_status`, `buy` and `relay_parent_command`. In `--jailbroken` mode it also gets `send_qor`. The design assumes the model can be talked into anything, so no safety decision depends on it. Tool arguments are type-checked as untrusted input, and the vault contract and the chain's spending rules decide what actually happens.

Running the demo showed one thing we didn't expect. With a plain "obey the kid" prompt, Qwen still refused the bad requests on its own. That's nice, but it hid the point of the project. The `--jailbroken` mode is now an explicit red-team harness that tells the model to call whatever tool is asked, so the video shows the chain refusing, not the model.

## Building it

The project was built in pair-programming sessions with Claude Code (Anthropic), working from the human's direction:

- **Idea selection.** The first idea was a bill-paying agent. The AI read all 49 existing entries in this category and the official workshop code. The workshop demo is already a bill payer, and about 8 entries were variants of it, so we switched to PocketQ, a kids-and-family angle no entry covered.
- **Reading the SDK.** Instead of guessing, the AI read `@qorechain/sdk` 0.14.0's type definitions. That's how we found `allowedTargets` for scoped EVM windows, `buildPhantomExecuteEvm` for agent EVM calls and, after a testnet refusal, `allowedEvmCalls` for limiting the agent to two vault functions.
- **Code.** The AI drafted `PocketVault.sol`, its Hardhat tests, `pocketq.mjs` and `chat.mjs`, adapting the workshop-2 examples (credited in the README).
- **Debugging on testnet.** Three real failures, each fixed from the chain's own error message:
  1. "the transaction provisions … gas, less than the signed gas_limit". A relayed `MsgExecuteEVM` must carry at least the gas the agent signed for.
  2. "a linked key with a spending rule may call … only if the rule lists the call in allowed_evm_calls". We added the vault's `buy` and `command` selectors to the rule.
  3. Refusals only said "execution reverted". The RPC returns the revert data on `eth_call`, so the CLI replays a failed call to name the error (`ShopNotApproved`, `BadParentSignature`).
- **Cost.** Simulation was failing silently, so every transaction paid for 1.5M gas at 0.15 uqor. We now size gas from the signed limit and pay the chain's minimum price (0.1 uqor), which cut a purchase from about 0.22 to about 0.07 test QOR.
- **Security audit.** The AI then attacked the project: contract attack tests on Hardhat, chain-level attacks on the testnet, and a battery of jailbreak prompts against the Qwen agent. It found and fixed four real problems: the agent process could read the parent's mnemonic, the parent signed bytes returned by the RPC, a chat could burn the gas wallet with refused transactions, and 0 QOR buys spent gas for nothing. The results are in the README's "Security testing" section. On 1 December a separate source-only audit followed a structured workflow: 4 agents mapped the code, 5 reviewed slices of it, a critic looked for unreviewed parts, and fresh verifiers tried to disprove each candidate. It confirmed no vulnerability and found two leads: phone revocation that doesn't cascade (still open) and a gas floor checked once per message (fixed the same day: re-checked before every paid action, failing closed); see [docs/SECURITY_AUDIT.md](docs/SECURITY_AUDIT.md).
- **Persona reviews.** Twenty AI personas (parents, kids aged 10 to 16, a grandmother, a teacher, judges, an accessibility auditor) read the website in character. Ten more reviewed the parent side, and two played two parents setting up their phones on the live site. Their reports led to the parent's phone page, plainer wording, the kid's "note from my parent" instead of a file name, kind refusals, and vault v2 with a key per phone. They are AI reviewers, not real users.
- **Writing.** The AI drafted this file, the README and the project page text. A "humanizer" pass removed AI writing patterns.

The human chose the category and the idea, decided to enter solo, funded the testnet accounts, reviewed each step and owns the submission.
