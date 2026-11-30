# Embedded wallets on Sapphire: spike results

Branch `spike/embedded-wallets-sapphire` (local only, based on `feat/sapphire-confidential-marketplace`).
Localnet only (`ghcr.io/oasisprotocol/sapphire-localnet`, chain 23293). Nothing was pushed or sent to a public chain.

## Decision

* **Apillon** was dropped: the service shut down on 2026-01-01. No `@apillon/*` code or dependency remains.
* **Privy** was evaluated and works technically, but is **rejected because it requires an email address** and the experiment
  needs full participant anonymity. All Privy code, packages (`@privy-io/*`, `viem`, `@stripe/stripe-js`) and configuration were removed.
* **Going forward: `local` wallet only**, MetaMask stays the default. `REACT_APP_WALLET_MODE` accepts `metamask | local`;
  any other value (including `privy`, `apillon`) throws.

What the Privy evaluation showed (kept for the record; nothing of it remains in the code):

* Login, embedded wallet creation and reload (session persisted): worked.
* The signing window "Approve transaction" showed network "Oasis Sapphire Localnet" and the auction address (it cannot decode the call).
* A bid executed; the on-chain bid tx had enveloped calldata (234 chars, `isCalldataEnveloped` true, no plaintext selector).
* The SIWE "Sign message" window showed the message for `localhost:3000`, chain ID 23293; after signing, the payload was shown.
* A gas problem had to be worked around: Privy ignored the 100 gwei `gasPrice` we passed and chose its own fee, which Sapphire
  rejected ("gas price too low"). Signing with `eth_signTransaction` and broadcasting ourselves fixed it. That fix was not committed.

## How it works

`REACT_APP_WALLET_MODE` (default `metamask`, unchanged flow) selects the wallet. The wallet produces a **raw EIP-1193
provider** that is only ever reached through `getSapphireProvider()` -> `wrapForSapphire()`
(`src/real_ethereum/wallets/sapphireWrap.mjs`):

```
app (web3.js / personal_sign) -> paratime wrapper (encrypts calldata) -> guard -> raw wallet provider
```

* The Sapphire paratime wrapper encrypts `data` of `eth_sendTransaction`, `eth_call`, `eth_estimateGas`.
* The guard sits **under** the wrapper and throws if a transaction/call still carries plaintext calldata (`data` or `input`), rejects
  `eth_sendRawTransaction` with plaintext calldata, and rejects methods that can carry calldata but cannot be encrypted
  (`wallet_sendCalls`, `eth_sendUserOperation`, `eth_createAccessList`, `debug_traceCall`, `eth_simulateV1`, `eth_callMany`).
  The only plaintext call allowed is the wrapper's own public calldata-key query. The wrapper itself only encrypts `params[0].data`,
  so a caller passing `input` would have skipped encryption; the guard closes that.
* The guard checks envelope *format* (`isCalldataEnveloped`): it prevents accidental plaintext, it does not prove ciphertext quality.
* The local wallet provider applies the same check to everything it signs or forwards.
* Before a wallet session exists, public reads use the plain fallback RPC transport, like MetaMask-absent behavior; writes need a verified wallet.
* SIWE (`personal_sign` -> `factory.login` -> `getDataWithToken`) is unchanged.

## Local wallet

* A key generated in the browser, stored as an encrypted keystore (scrypt N=2^17 + AES) in IndexedDB, unlocked with a passphrase
  (12+ chars). The decrypted key is held in memory while unlocked (JS cannot zero it on lock) and is never sent anywhere or logged.
  The unlocked wallet signs without per-transaction confirmation (spike only).
* A page reload locks it again (passphrase needed). Clearing site data deletes the key unless the encrypted backup was downloaded.
* **Recovery:** "Download encrypted backup" + "Restore from backup" (same passphrase). The panel tells participants not to clear site data during the session.
* **Verified in a real browser** (`scripts/sapphire/e2e/localWalletE2E.mjs`, Playwright, localnet): create wallet, fund from a localnet
  dev account, bid through the UI, on-chain bid calldata enveloped, winner reads the payload (SIWE signed silently), loser denied,
  backup download, site data cleared (wallet gone, payload unreadable), restore (same address, payload readable again).
* Automated localnet checks without a browser: `scripts/sapphire/walletModes.test.mjs` (MetaMask-style simulated provider + real local wallet):
  encrypted calldata, SIWE read by winner only, bypass attempts refused, recovery, key hygiene (key never logged, never in backups).

## Anonymous participant code and protected faucet

* **Participant code:** the lab hands out a random code in the link, `https://<host>/?pid=K7f3QpX9mA2d` (8-24 letters/digits; generated
  codes are 16 characters, about 79 bits). The app reads it from the URL and keeps it in `sessionStorage` only (`participantId.mjs`). The
  format check rejects emails and digit-only values, but it cannot prove a code is not personal data (a name with letters would pass):
  codes are issued by the lab, the faucet honours only allowlisted codes, and the app removes `?pid=` from the address bar and shows the
  code masked. No email, phone or name is collected by the app.
* **Faucet:** an AWS Lambda + DynamoDB stack in `infrastructure/faucet/` (see its README): allowlist of code digests, a fixed
  configurable amount once per code (exactly-once even for parallel requests), per-caller and global rate limits, key only in Secrets
  Manager, log scrubbing, and a CloudWatch low-balance alarm. `scripts/faucet/` has the code generator/uploader, the secret creator and
  the deploy script. Nothing was deployed to AWS.
* **Verified:** `npm run faucet:test` (offline, fake chain and in-memory table: parallel claims, crash retry, reverted transfer, address
  hijack, RPC lag, rate limits, log hygiene, plus the DynamoDB store against a fake client) and, on localnet,
  `npm run faucet:test:flow` (5 parallel participants: code -> local wallet -> faucet payment -> bid with encrypted
  calldata -> auction ends -> winner reads, the others cannot; repeated and parallel claims for one code paid once).
  Not verified: the real DynamoDB store, CloudFormation template and Secrets Manager call (no AWS access/deployment).
* The panel shows the code and a "Request test funds" button when `REACT_APP_FAUCET_URL` is set. For localnet,
  `node scripts/sapphire/faucetServer.mjs` runs the same handler with an in-memory table and a throwaway key.
* The lab can link a code to the address it funded (pseudonymous towards the lab). For unlinkability even from the lab, use blind tokens.
* Testnet and AWS test-environment preparation (not run): `docs/TEST_ENVIRONMENT.md`, `docs/SAPPHIRE_TESTNET_RUNBOOK.md`,
  `scripts/sapphire/deployTestnet.js`. Rate-limit records are in a separate salted-HMAC table with a short TTL and are never joined with codes.

## Shared link and prize-claim proof

* **Shared link:** a participant who opens the site without `?pid=` gets a random 20-character letters/digits id
  (`crypto.getRandomValues`, ~119 bits). It is stored in `localStorage` and written into the address bar with
  `history.replaceState`, so the normal pid flow (wallet scope, faucet claim in `pidMode: open`, heartbeats) runs unchanged
  and then strips it again. Reuse order: this tab's id, then this browser's last id, then the generated one. An explicit
  `?pid=` / `?PROLIFIC_PID=` always wins (even an invalid one, which is then rejected as before). Admin pages
  (`/admin*`, `/manage-budget`) and the admin key slot never get a generated id.
* **The identity and the wallet live only in this browser.** The wallet key is random per browser (IndexedDB), not
  derived from the pid. Opening the same pid on another device or browser gives a new, empty wallet, and the faucet
  refuses its claim because that pid was already paid. Participants should use one browser for the whole study and
  keep the proof file below. There is deliberately no "copy my link" button.
* **Shared lab computers:** without `?pid=`, the browser reuses the last pid it stored, so the next participant on the
  same browser profile inherits the previous one's pid and wallet (and can sign a proof for it). Clear the site data
  between participants, or hand out per-participant `?pid=` links.
* **Admins:** the admin-path skip is decided once, on the first page the browser loads. An admin who lands on `/` and
  then opens `/manage-budget` keeps the generated-pid wallet; land directly on an admin page (or use the admin key slot).
  A browser that previously had a pid-less (`default` scope) wallet moves to a new, empty generated-pid wallet.
* The passphrase panel (`REACT_APP_LOCAL_WALLET_PASSPHRASE=required`) uses the same pid generation.
* **Ownership proof:** **Prove this wallet is mine** signs the EIP-191 message
  `Renana Lab auction experiment - I own wallet <checksummed address> - <experiment id>` (experiment id: `?exp=`, else
  `REACT_APP_EXPERIMENT_ID`, else `default`) and shows and downloads `{address, message, signature}`. The panel offers it
  once per browser right after a faucet claim that actually paid (not `already_paid`), from the "Prize proof" button (bottom-left).
  An invalid `REACT_APP_EXPERIMENT_ID` (not 1-64 of `A-Z a-z 0-9 _ . ~ -`) is ignored.
  The proof file is the participant's portable evidence if the browser's data is lost. The private key is never exported.
* **Admin:** the "Verify prize claim" card on `/manage-budget` checks a pasted proof file (or address + signature +
  experiment id) with `ethers.verifyMessage` against the winning address, locally. An optional expected experiment id
  refuses proofs signed for another experiment. **The file is a bearer proof** (fixed message, no nonce): anyone holding
  a copy gets a match, so confirm the claimant another way (e.g. a fresh signature from the same browser) before paying.

## Gas / gasless feasibility (Oasis `EIP155Signer`, localnet only)

Test: `scripts/sapphire/gasless/gaslessFeasibility.test.mjs` with test-only contracts in
`scripts/sapphire/gasless/GaslessFeasibility.sol` (the marketplace contracts are untouched).

* **Works:** a contract-held keypair signs a tx (confidential view call); a participant with **zero balance** broadcasts it; the calldata
  of that signed tx is a Sapphire envelope; replaying it fails.
* **Problems for this marketplace:**
  1. `msg.sender` at the target is the proxy contract, not the participant. `Campaign.contribute()` uses `msg.sender` as the bidder and
     `getDataWithToken` authenticates an address, so every bidder would be the proxy and nobody could be the identifiable winner.
     Fixing it means changing `Campaign` (trusted-forwarder `_msgSender()` with a user signature), which was out of scope.
  2. A bid is native value. The relayer paid gas **and** the bid amount, so "no coins" also means the app funds bids.
  3. The base pattern has no per-user authorization: anyone can request a signed tx and drain the relayer within the fixed gas limit;
     a single relayer nonce (one tx per block per signer) needs a signer pool.
* **Conclusion:** not usable as-is. Use the faucet step above. Revisit gasless only together with a forwarder-aware `Campaign` and a funded-bid policy.

## Manual check (local mode, optional; the browser E2E already covers it)

`REACT_APP_NETWORK=sapphire-localnet REACT_APP_WALLET_MODE=local npm start`, open `http://localhost:3000/?pid=K7f3QpX9mA2d`:
create a wallet (passphrase 12+ chars), fund the shown address (faucet stub or a localnet dev account), bid, and after the auction
closes click "View data". Lock/Unlock, download the backup, forget, and restore.

## Known limits

* Real MetaMask was not driven in this spike; the MetaMask rows in the automated tests use a simulated provider.
* The unlocked local wallet signs without confirmations: not for real funds. XSS on the origin can spend and sign.
* The wallet check pauses while the browser tab is hidden (existing behavior).
