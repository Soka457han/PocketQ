# PocketQ security audit

A source-only security audit of this repository, run by AI agents (Claude Code) on 1 December 2026 against commit `07a25d7`. It followed a structured audit workflow: reconnaissance, coverage-led hunting, a final coverage critic, and a fresh verifier who tried to refute every candidate. The machine-readable records (`findings.json`, `coverage-ledger.json`) were validated against the workflow's schema. This file combines the run's report and its open leads.

> **Fixed after the audit (1 December 2026).** Lead 2, `api.mjs:handleChat/outOfGas-single-check-no-reservation`, is fixed. On the public site the gas floor is now checked right before every paid chat action, not only once per message (`chat.mjs` `runTool` and the `beforeSpend` hook from `api.mjs`). An unreadable balance now refuses the action (fails closed) instead of letting it through. A regression check is in `test/chat.test.mjs`. What remains: parallel Vercel instances can still overshoot the floor by a few fees, because nothing reserves fees atomically. Lead 1 (phone revocation) is unchanged. The text below is the audit as it was run against `07a25d7`.

## Run summary

- **Profile:** `quick`. This is a partial pass: one hunter wave and one final coverage critic, with no second wave.
- **Scope:** the whole repository at commit `07a25d7` (clean tree): `contracts/PocketVault.sol`, `pocketq.mjs`, `chat.mjs`, `api.mjs`, `api/*.mjs`, `server.mjs`, `parent-page.mjs`, `parent-signer.mjs`, `web/`, `vercel.json`, `package.json`, `scripts/check-proof.mjs`.
- **Budget:** 16 agent invocations; 14 spent (4 reconnaissance, 5 hunters, 1 coverage critic, 4 verifiers). One verifier result was malformed. It was discarded without repair and re-run with a fresh verifier.
- **Execution:** source and local only, under a sandboxed policy. No OS-enforced sandbox exists on the audit host (no docker, podman, bwrap or firejail; WSL has no distro), so no repository code was executed during the audit and no confirmed verdict was possible. Nothing contacted the deployed site, the testnet, the LLM provider or ntfy.
- **Validators:** the skill's validators require POSIX `O_NOFOLLOW`/`O_NONBLOCK`, which Windows lacks. Their exported checks were run unchanged on the parent-written files, after an lstat check that each file is regular and not a link. Both pass.
- **Prior runs:** none. There are no carried confirmations or changed-source revalidations.
- **Deferred coverage:** 2 units, both added by the final critic and recorded as `quick_profile_final_critic`:
  - demo-parent and relay fee accounting under concurrent Vercel invocations;
  - CLI phone provisioning (the set-up link origin and the seed file).
- **Out of scope:** none.

## Security posture

The security-critical core holds under source review:
- The vault's ML-DSA-87 command check binds domain, chain, vault, op, target, amount, key id, data hash and nonce, and fails closed.
- Purchases are bounded by spender, approved shop, freeze and the daily allowance, with effects before the external call.
- Phone keys cannot withdraw or change the allowance.
- The HTTP layer resists CSRF and DNS rebinding.
- No secrets exist in the repository or its history.

Two leads need a sandboxed check or owner-observed facts:
1. Phone-key revocation is not transitive.
2. The public chat's gas floor is check-then-act under concurrency.

Neither puts funds outside the master key's control.

## Confirmed findings

None. No candidate could reach `confirmed`, because confirmation requires a bounded local run and no sandbox was available.

## Needs validation

These are leads. They carry no severity.

| Lead | Repository trace | Blocker | Bounded local next step | Owner-observed check |
|---|---|---|---|---|
| RemovePhone does not cut off a stolen phone key that already added a key of its own (`PocketVault.sol:command:phone-revocation-not-transitive`) | `contracts/PocketVault.sol:156` command → `:149` signerKey → `:161` master-only limits → `:187` join proof → `:177` RemovePhone → `:189` added key stays active | No sandbox for the Hardhat check; chain ordering for the nonce race | One Hardhat test: a stolen phone adds a key, the master removes the stolen phone, then the added key Unfreezes and approves a shop that `buy` pays | Read `phoneList()` and `PhoneAdded(byKeyId)` events; list active phones added by another phone, and confirm whether the demo website's key is an active phone |
| Public chat gas floor is checked once per request, so concurrent jailbroken chats may push the gas wallet below the 0.2 QOR Unfreeze reserve (`api.mjs:handleChat/outOfGas-single-check-no-reservation`) | `api/chat.mjs:7` → `api.mjs:102` one check → `api.mjs:34` no reservation → `chat.mjs:53` no preflight in jailbroken mode → `pocketq.mjs:180` broadcast | No sandbox; Vercel concurrency setting; whether the chain charges colliding or rule-refused broadcasts | Stubbed harness: 10 concurrent jailbroken `handleChat` calls against a shared fake balance starting at 1.01 QOR | Check Fluid compute and concurrency for `api/chat.mjs`; on a throwaway gas wallet, count how many simultaneous broadcasts are charged per block |

## Hardening notes (not findings)

- **Contract:**
  - `signerKey` ignores `pqcKeyStatus`'s algorithm id and the phone key length.
  - `phoneList()` loops over every phone ever added.
  - A phone bonus is checked against the allowance in force when it was granted.
- **Public site cost:**
  - The chain-call cap is a module-global counter (verified as no meaningful impact; recorded as `rejected`).
  - A 1-wei buy costs a fee like a 0 QOR buy.
  - `outOfGas` lets a request through when the balance read throws.
  - No-op demo commands still pay a fee.
  - The LLM fetch has no timeout.
- **Command files:** `parentCommand` leaves a signed file in `commands/` if the relay fails, and signed files never expire.
- **Local server:** `server.mjs:29` parses the Host header before `allowed()`, so a malformed Host from a local process crashes the local server.
- **Browser:**
  - The kid page and the parent signer share one origin with no CSP or SRI.
  - `index.html`'s `esc` does not escape `"`.
  - A 6-digit PIN is searchable offline by anyone holding the localStorage record.
  - The set-up fragment replaces an unlocked seed without a prompt.
- **Repository and operations:**
  - Broaden `.gitignore` (`.env*`, `*.pem`, `*.key`, `phones/`).
  - LLM provider error bodies and untruncated tool errors reach visitors.
  - Anyone can publish to the public ntfy topic, not only read it.
  - No Content-Security-Policy header is set.

## Positive patterns

- Messages are built locally before signing; only the nonce comes from the RPC.
- There is a free dry run before every relayed command.
- Phone keys are added with two signatures and proof of possession.
- Server-side, the demo parent is limited to an allowlist on top of the vault's own limits.
- Phone seeds are encrypted at rest with AES-GCM and kept out of server requests by the URL fragment.
- `.env` and the key files are kept outside the repository.
- The lockfile has integrity hashes, and deploys run `npm ci --omit=dev`.

## Coverage

| State | Units |
|---|---|
| Covered | 11 |
| Candidate (verified) | 2 |
| Blocked | 0 |
| Deferred (final critic, quick profile) | 2 |

The final critic proposed 2 missing units and no reassignments. Both were accepted as deferred. This run does not claim complete coverage.

---

# Open leads in detail

These are prioritized leads, with no severity attached. Each one was traced in source and independently re-checked by a verifier who did not find it. Each is blocked on a specific fact: no sandbox was available to run the bounded local check, and some depend on deployment or chain behaviour that source cannot show.

## 1. RemovePhone does not cut off a stolen phone key that has already added a key of its own

Fingerprint: `PocketVault.sol:command:phone-revocation-not-transitive`

**Boundary.** A holder of one active phone key, such as a stolen and unlocked phone, against the documented recovery. README's threat model says that for a lost or stolen phone, another parent or the master key signs `RemovePhone` and "the vault stops accepting that key at once".

**Trace:**
1. `contracts/PocketVault.sol:156` (`command`). Any relayer can submit a command signed by an active phone key.
2. `:149` (`signerKey`). Every active phone whose key hash matches is accepted, and phones are peers.
3. `:161`. Only `SetAllowance` and `Withdraw` (plus a bonus above one day's allowance) are master-only.
4. `:187` (`_addPhone`). The join proof is a signature by the new key, which the thief can generate.
5. `:177` (`RemovePhone`). Any key can deactivate any phone id, but only one id at a time.
6. `:189`. The added key is stored with no link to the key that added it, so it stays active after the stolen phone is removed.

**Evidence and correction.** Phones cannot undo the master key's fund containment: `SetAllowance` to 0, a `Bonus` of 0, or `Withdraw` (`:161`, `:168-174`). Until those land, a thief-added key can:
- remove the other parent's phone;
- `Unfreeze` after a freeze;
- approve its own address as a shop, which the agent's `buy` accepts by raw address (`pocketq.mjs:108`), up to the day's limit.

The nonce is global and anyone can relay (`:157`, `:163`), so a pending master command can be invalidated by landing any command first.

**Blockers:**
- No OS-enforced sandbox on the audit host.
- Transaction ordering on qorechain-diana decides whether the nonce race is practical.

**Local plan.** In a sandbox with no network, add one Hardhat test to `test/PocketVault.ts`:
1. Add Mum and Dad.
2. Mum's key adds key 3.
3. Key 3 removes Dad.
4. The master removes Mum and freezes.
5. Assert that key 3 can still `Unfreeze` and `AddShop` a scammer address, and that `buy` pays the scammer.

As calibration, also assert that a master `SetAllowance` of 0 makes key 3's `Bonus` revert with `BonusTooBig`.

**Owner check (read-only).** Read `phoneList()` and the `PhoneAdded(byKeyId)` events. List the active phones that another phone added, and confirm whether the demo website's server-held key is an active phone.

**Fix direction.** Give the master key a membership override, such as a key epoch bumped by a master-only `ResetPhones`. Or restrict adding and removing other phones to key 0. Or store `addedBy` and cascade revocation.

## 2. Public chat gas floor is checked once per request

Fingerprint: `api.mjs:handleChat/outOfGas-single-check-no-reservation`

**Boundary.** Anonymous visitors on the public site, against the operator-funded gas wallet and the 0.2 QOR reserve that keeps a frozen shared vault unfreezable (`api.mjs:31-35`).

**Trace:**
1. `api/chat.mjs:7`. An anonymous same-origin POST, with no lock.
2. `api.mjs:102`. One balance check per request.
3. `api.mjs:34`. Nothing is reserved for fees still in flight.
4. `chat.mjs:53`. Jailbroken mode, chosen by the visitor, skips the free dry run.
5. `pocketq.mjs:180`. A fee-paying broadcast of about 0.05 to 0.16 QOR, with no balance re-check before it.

**Narrowed impact.** One message spends at most about 0.48 QOR from at least 1 QOR, so a breach needs several requests in flight at once. The worst outcome is a drained testnet gas wallet and a demo vault that stays frozen until the operator refills the wallet. A failed balance read (non-200) returns 0, which fails closed. Only a thrown network error lets the request continue.

**Blockers:**
- No sandbox.
- Whether Vercel runs `/api/chat` invocations concurrently.
- Whether the chain charges for colliding same-sequence broadcasts, or for calls the spending rule refuses.

**Local plan.** In a sandbox with no network:
1. Stub `pocketq.mjs` so the balance is a shared counter starting at 1.01 QOR and each broadcast subtracts 0.16 QOR.
2. Stub the LLM to return three tool calls.
3. Run 10 concurrent jailbroken `handleChat` calls.
4. Check whether the counter ends below 0.2.

Regression check: with a per-broadcast re-check or an atomic fee reservation, the counter never drops below the floor.

**Owner check.** In Vercel's settings, check concurrency (Fluid compute) for `api/chat.mjs`. On a throwaway gas wallet only, never on the public site, count how many simultaneous broadcasts are charged per block.

**Fix direction.** Re-check the balance before each broadcast, or reserve fees atomically. Add a per-instance lock for paid actions on the public site. Treat a thrown balance read as out of gas.
