# Blockchain Data Market Platform

This is a React/Web3 marketplace for data auctions on Sepolia. Sellers open auctions, bidders compete with a contract-managed budget, winners can access the sold data after finalization, and admins can manage budgets, contracts, batch auction creation, and reporting.

This README is written as a handoff guide for the next person maintaining the project. It focuses on how the system actually works, what files matter, and the details that are easy to forget.

## Current Mental Model

- The blockchain contracts are the source of truth for auctions, bids, budgets, and finalization.
- The frontend is a Create React App application that talks directly to contracts through Web3.
- The app supports two primary markets: `real` and `dev`.
- Each market is a different `CampaignFactory` contract address.
- The Real/Dev switcher changes which factory the frontend reads from and writes to.
- Contract switching must stay factory-scoped. Do not let async reads from one factory update UI state after the user has switched to another factory.
- Admin tools are frontend convenience tools, not backend security boundaries.

## Tech Stack

- React with Create React App
- React Router
- Web3.js
- Material UI components/icons in parts of the app
- Solidity contracts compiled with `solc`
- Sepolia testnet
- Optional local indexer and scheduled keeper scripts

## Important Entry Points

| Area | File |
| --- | --- |
| Routes and app shell fallback | `src/App.js` |
| Global layout, toolbar, Real/Dev switcher | `src/components/Toolbar.js` |
| Auction list loading, sorting, search, caching | `src/pages/AuctionsList/AuctionsListPage.js` |
| Create single auction | `src/pages/NewAuction/NewAuctionPage.js` |
| Auction details, bidding, finalize/refund flows | `src/pages/ShowAuction/ShowAuctionPage.js` |
| Admin zone page | `src/pages/ManageBudget/ManageBudgetPage.js` |
| Batch auction helpers | `src/pages/ManageBudget/bulkAuctionUtils.js` |
| Report generation helpers | `src/pages/ManageBudget/reportUtils.js` |
| Contract source | `src/real_ethereum/contracts/Campaign.sol` |
| Contract compile script | `src/real_ethereum/compile.js` |
| Contract deploy script | `src/real_ethereum/deploy.js` |
| Real/Dev market config | `src/real_ethereum/marketConfig.js` |
| Active factory proxy | `src/real_ethereum/factory.js` |
| Read-only RPC provider and batching | `src/real_ethereum/readOnly.js` |
| Budget reads scoped by market | `src/real_ethereum/budget.js` |
| Websocket/event contracts | `src/real_ethereum/socketFactory.js` |
| Auto-finalizer keeper | `scripts/autoFinalizeAuctions.js` |
| Optional auction indexer API | `scripts/auctionIndexer.js` |

## Getting Started Locally

Install dependencies:

```powershell
npm install
```

Start the React app:

```powershell
npm start
```

Open:

```text
http://localhost:3000
```

You need MetaMask installed and connected to Sepolia for wallet actions such as creating auctions, bidding, finalizing, refunds, and budget reset transactions.

## Environment Variables

Local environment belongs in `.env`. It is gitignored. Do not commit private keys.

Create `.env` from this shape:

```text
REACT_APP_REAL_FACTORY_ADDRESS=0x...
REACT_APP_DEV_FACTORY_ADDRESS=0x...
REACT_APP_RPC_URLS=https://your-sepolia-rpc-1,https://your-sepolia-rpc-2
REACT_APP_WS_RPC_URL=wss://your-sepolia-websocket
REACT_APP_AUCTION_API_URL=http://localhost:8787
REACT_APP_PRESENCE_API_URL=https://your-function-url

DEPLOY_MARKET=dev
DEPLOY_PRIVATE_KEY=...
DEPLOY_RPC_URL=https://your-sepolia-rpc
```

Useful variables:

| Variable | Used by | Notes |
| --- | --- | --- |
| `REACT_APP_REAL_FACTORY_ADDRESS` | frontend | Public real market factory address, baked into production builds. |
| `REACT_APP_DEV_FACTORY_ADDRESS` | frontend | Public dev market factory address, baked into production builds. |
| `REACT_APP_TEST_FACTORY_ADDRESS` | frontend | Legacy fallback used by older config paths. Prefer the explicit dev/real keys. |
| `REACT_APP_RPC_URLS` | frontend/scripts | Comma-separated read-only RPC failover list. Use this to avoid public RPC 429s. |
| `REACT_APP_RPC_URL` | frontend/scripts | Single read-only RPC fallback. |
| `REACT_APP_RPC_TIMEOUT_MS` | frontend | Optional timeout for read-only RPC calls. |
| `REACT_APP_RPC_MAX_CONCURRENCY` | frontend | Maximum in-flight requests per HTTP endpoint. Defaults to `1` to prevent bursts. |
| `REACT_APP_RPC_MIN_INTERVAL_MS` | frontend | Minimum delay between requests sent to the same endpoint. Defaults to `180`. |
| `REACT_APP_INFURA_KEY` | frontend | Optional domain-restricted Infura key, preferred ahead of public fallbacks. |
| `REACT_APP_ALCHEMY_API_KEY` | frontend | Optional domain-restricted Alchemy key, preferred ahead of public fallbacks. |
| `REACT_APP_WS_RPC_URL` | frontend/indexer | Websocket RPC for contract events. |
| `REACT_APP_AUCTION_API_URL` | frontend | Optional local indexer URL. If absent, the auction list reads directly from chain. |
| `REACT_APP_PRESENCE_API_URL` | frontend | Serverless live-activity endpoint. Enables online user, admin, bot, auction, and session counts plus report history. |
| `DEPLOY_MARKET` | deploy script | `dev` or `real`. Defaults to `dev`. |
| `DEPLOY_PRIVATE_KEY` | deploy script | Preferred deploy key. Never expose as `REACT_APP_*`. |
| `PRIVATE_KEY` | deploy/keeper scripts | Supported fallback. Keep private. |
| `AUTO_FINALIZE_PRIVATE_KEY` | keeper/deploy fallback | Keeper wallet key. Must have Sepolia ETH for gas. |
| `DEPLOY_RPC_URL` | deploy script | Preferred deploy RPC URL. |
| `RPC_URL` | scripts | Generic RPC fallback for deploy, keeper, and indexer. |
| `INFURA_KEY` | scripts | Builds Infura Sepolia HTTP/WS URLs when direct RPC URLs are not supplied. |
| `FACTORY_ADDRESS` | keeper/indexer scripts | Important for scripts that still default to the legacy `factoryAddress.js`. |

Important: Create React App bakes `REACT_APP_*` values at build time. If a factory address changes, rebuild and redeploy the frontend.

## Available Scripts

| Command | Purpose |
| --- | --- |
| `npm start` | Run the React dev server. |
| `npm run build` | Build the production frontend into `build/`. |
| `npm test` | Start the test runner in watch mode. |
| `npm run auto-finalize` | Run one auto-finalizer cycle. |
| `npm run auto-finalize:watch` | Run the auto-finalizer continuously. |
| `npm run auction-indexer` | Start the optional local auction indexer API. |
| `npm run presence:deploy` | Deploy or update the serverless live-activity stack in AWS. |
| `node src/real_ethereum/compile.js` | Compile Solidity contracts into `src/real_ethereum/build/`. |
| `node src/real_ethereum/deploy.js` | Deploy a new factory contract. |

For CI-style local checks:

```powershell
$env:CI="true"
npm test -- --watchAll=false
npm run build
```

## Smart Contracts

The contracts live in `src/real_ethereum/contracts/Campaign.sol`.

`CampaignFactory`:

- Creates auction contracts.
- Stores deployed campaign addresses.
- Stores user budgets.
- Holds the default budget, currently `2000`.
- Allows only known campaign contracts to change budgets.
- Emits budget and auction creation events.

`Campaign`:

- Represents one auction.
- Stores seller, data description, private data payload, minimum bid, end time, highest bid, highest bidder, participants, and bid history.
- Prevents sellers from bidding on their own auctions.
- Deducts bidder budget when a valid bid is placed.
- Restores the old highest bidder budget when they are outbid.
- Finalizes after the end time and pays the seller.
- Supports refunds for losing bidders.
- Exposes list-focused read helpers such as `getListSummary()`.
- Exposes bid ledger helpers such as `getBidLedger()` and `getBidLedgerAt()`.

The bid ledger records the bidder budget at the exact moment of the bid:

- `value`: amount sent in that transaction.
- `cumulativeBid`: bidder's total bid in the auction after the transaction.
- `budgetBefore`: bidder budget before the contract budget change.
- `budgetAfter`: bidder budget after the contract budget change.
- `previousHighestBidder`: highest bidder before this bid.
- `previousHighestBid`: highest bid before this bid.
- `time`: block timestamp for the bid.

These fields are used by the auction reports. Old auctions deployed from older bytecode may not have every helper method. Report and list code should keep graceful fallbacks.

## Compile And Deploy Contracts

Compile:

```powershell
node src/real_ethereum/compile.js
```

Deploy the dev market:

```powershell
$env:DEPLOY_MARKET="dev"
node src/real_ethereum/deploy.js
```

Deploy the real market:

```powershell
$env:DEPLOY_MARKET="real"
node src/real_ethereum/deploy.js
```

The deploy script requires a deploy key and an RPC URL. Use one of these key sources:

- `DEPLOY_PRIVATE_KEY`
- `PRIVATE_KEY`
- `AUTO_FINALIZE_PRIVATE_KEY`
- `DEPLOY_MNEMONIC`
- `MNEMONIC`

Use one of these RPC sources:

- `DEPLOY_RPC_URL`
- `RPC_URL`
- `INFURA_KEY`

After a successful deploy, `deploy.js` updates `.env`:

- `REACT_APP_DEV_FACTORY_ADDRESS` when `DEPLOY_MARKET=dev`
- `REACT_APP_REAL_FACTORY_ADDRESS` when `DEPLOY_MARKET=real`

Then restart the dev server or rebuild production.

Important: deploying a new factory only affects new auctions created through that factory. Existing auction contracts keep their old bytecode forever.

## Real And Dev Markets

Real/Dev market configuration is centralized in `src/real_ethereum/marketConfig.js`.

The frontend address priority is:

1. Browser localStorage override from the Admin Contract Manager.
2. `REACT_APP_REAL_FACTORY_ADDRESS` or `REACT_APP_DEV_FACTORY_ADDRESS`.
3. Hardcoded fallback addresses in `marketConfig.js`.

LocalStorage keys:

- `data-market:active-factory`
- `data-market:real-factory-address`
- `data-market:dev-factory-address`

The Admin Contract Manager can save addresses in the browser. This is useful for testing, but remember that browser-saved addresses are local to that browser and do not update the deployed site for other users. For production, update env values and rebuild.

## Auction List Reliability Rules

The auction list has had issues with rate limits, stale reads, and mixed Real/Dev state. Preserve these rules when editing it:

- Capture the active factory address at the start of each async load.
- Scope cache entries by factory address.
- Ignore stale responses if the active factory changed while the request was in flight.
- Never let a failed read remove a previously loaded auction from the visible list.
- Prefer newest auctions first, then older auctions.
- Keep placeholders lightweight and animated, but do not make loading rows look like real auction data.
- Avoid aggressive parallel reads against public RPCs. They return 429 quickly.
- Prefer MetaMask/injected provider for user-facing chain context, but do not spam it with hundreds of reads at once.

If the list becomes slow or unstable, first check RPC rate limits, active factory address, and stale request guards.

### Bot RPC and Active-Auction Registry

The browser bot runner must not scan every deployed auction for every bot. The shared registry in `src/real_ethereum/activeAuctionRegistry.js` maintains a factory-scoped list of active auctions:

- The auction list publishes data it has already read.
- The headless Admin Zone runner refreshes the registry when the list is absent or stale.
- Common summaries are read once per scheduler round and shared by all bots.
- Each bot performs only account-specific bid and budget reads before sending a transaction.
- A per-round reservation prevents concurrent bots from targeting the same auction simultaneously.
- Newly created auctions are registered from their transaction receipt immediately; a list reload is not required.
- After bootstrap, new addresses are discovered incrementally from `AuctionCreatedDetailed` using a persisted block cursor.
- Active, ended-but-finalizable, and closed auctions have separate lifecycle handling. Finalized auctions are removed immediately.
- Normal refreshes reread only active, recently ended, and newly discovered auctions. Closed history is not part of a normal bot cycle.
- Historical coverage is repaired in bounded rolling pages instead of a burst scan of the whole factory.
- `BroadcastChannel`, `localStorage`, and expiring leases share snapshots and elect one bot scheduler across tabs on the same browser profile.
- Rate-limited or plan-incompatible RPC endpoints are cooled down instead of repeatedly failing every bot.

The defaults are intentionally conservative: a 15-second snapshot TTL, 2,000-block event windows, 15-call browser batches, 40-address rolling reconciliation pages, a five-minute reconciliation interval, and a 20-second scheduler lease. They can be tuned with `REACT_APP_ACTIVE_AUCTION_TTL_MS`, `REACT_APP_ACTIVE_AUCTION_EVENT_BLOCK_WINDOW`, `REACT_APP_ACTIVE_AUCTION_BATCH_SIZE`, `REACT_APP_ACTIVE_AUCTION_RECONCILE_PAGE_SIZE`, `REACT_APP_ACTIVE_AUCTION_FULL_RECONCILE_MS`, and `REACT_APP_BOT_COORDINATOR_LEASE_MS`.

Both bot runners use the shared deterministic planner in `src/botnet/cyclePlanner.mjs`. One scheduler round creates one immutable active-auction snapshot, pins account reads to one block, assigns distinct auctions across all due bots, and gives every bid slot one reserve candidate. Budget reads are batched together, followed only by bid-state reads for assigned candidates. Different wallets can write concurrently, but each wallet has a serial queue and the whole runner has a small write semaphore to prevent nonce races and provider overload.

`MAX_BIDS_PER_CYCLE` defaults to `1` for existing and new bots and is clamped to `1-5`. The Command Center stepper shows an estimated maximum write rate per hour. More than one bid per cycle or an interval below 30 seconds is intentionally flagged as elevated usage. A stopped bot immediately abandons queued work; a transaction already submitted to the chain remains pending normally.

The Node runner persists its discovery cursor and active set in `botnet-data/active-auctions.json` by default. Relevant controls are `BOTNET_AUCTION_TTL_MS`, `BOTNET_EVENT_BLOCK_WINDOW`, `BOTNET_READ_BATCH_SIZE`, `BOTNET_RECONCILE_PAGE_SIZE`, `BOTNET_FULL_RECONCILE_MS`, `BOTNET_MAX_CONCURRENT_WRITES`, `BOTNET_FINALIZE_INTERVAL_MS`, and `BOTNET_SCHEDULER_TICK_MS`. Finalization uses a separate slower queue and does not rescan auction history.

Command Center round metrics are operational diagnostics:

- `duration`: wall-clock time for the coordinated round.
- `snapshot age`: age of the active-auction index used for decisions.
- `active`: number of open auctions considered.
- `reads` and `batches`: logical calls and actual JSON-RPC batches.
- `candidates`: planner eligibility checks, not chain calls.
- `attempted` and `sent`: transaction attempts and successful receipts.
- `cache hits`: reused active-index snapshots.
- `skipped reason`: the first actionable reason no bid was sent.

This coordination is deliberately browser-local and does not introduce a classic backend. Tabs in the same browser profile cooperate; separate computers do not share a leader lease. The chain remains authoritative, and rolling reconciliation repairs stale browser state.

`publicnode.com` is an anonymous RPC service operated by Allnodes; it is not part of the contracts. Anonymous RPC endpoints are acceptable as emergency fallbacks, but reliable experiments should set `REACT_APP_RPC_URLS` to one or more authenticated Sepolia endpoints. The browser runner only operates while the site is open; unattended 24/7 operation requires the repository bot service or another hosted worker.

### MetaMask Agent Wallet Bot

When four bots are configured, the command center reserves exactly one bot as `MetaMask Wallet Agent`; the other three remain private-key bots. The Agent Wallet bot never falls back to its old private key. It signs contract calls through the official `mm` CLI in `scripts/botnet/metamaskAgentWallet.js`, so it runs on the Node automation worker rather than inside the browser sandbox.

Local runner setup requires Node 22.18 or newer and the official CLI:

```powershell
npm install --global @metamask/agent-wallet@6.0.0
mm login
mm init --wallet server-wallet --mode guard
mm doctor --json
npm run botnet:agent:test
npm run botnet:cycle
```

`mm doctor --json` must report both `authenticated: true` and `initialized: true`. GitHub Actions also needs an `MM_CLI_TOKEN` secret in the `cliToken:cliRefreshToken` format. Add `METAMASK_AGENT_EXPECTED_ADDRESS` as a second GitHub secret to pin the funded Agent Wallet address. The workflow logs in, asks MetaMask to sync the account's existing remote wallets, and initializes a server wallet only when the runner is not already initialized. A mismatched address stops that bot before it can sign anything. If Agent Wallet preparation fails, the three private-key bots still run and the Agent Wallet bot records a clear readiness error.

The Agent Wallet bot uses Sepolia chain ID `11155111`. `METAMASK_AGENT_WALLET_CLI`, `METAMASK_AGENT_CHAIN_ID`, `METAMASK_AGENT_TIMEOUT_MS`, and `METAMASK_AGENT_EXPECTED_ADDRESS` can override the executable, chain, wallet-job timeout, and pinned signer address. On Windows, the adapter discovers a normal global npm `mm.cmd` installation automatically. Never put `MM_CLI_TOKEN` in Git or expose it through a `REACT_APP_*` variable.

## Live Experiment Activity

The Admin Zone includes a shared activity monitor for experiments. It reports unique online users, authenticated admin sessions, running browser bots, active auctions, and raw browser-session count. Auction reports can include the same minute-by-minute data in the optional `Site Activity` tab.

This feature does not use a conventional application server. It deploys a small AWS Lambda Function URL and two encrypted, on-demand DynamoDB tables from `infrastructure/live-presence/`:

- Browser heartbeats are sent every 15 seconds.
- Presence expires after 60 seconds, so closed or sleeping tabs disappear automatically.
- Human and bot counts are deduplicated by one-way wallet hashes; wallet addresses and private keys are never stored.
- Admin takes precedence when the same wallet has both user and admin tabs open.
- One-minute aggregate samples are retained for 400 days for experiment reports.
- Telemetry failures are isolated from wallet access, auctions, bidding, and bot execution.

Deploy the stack after authenticating the AWS CLI:

```powershell
npm run presence:deploy -- --region us-east-1
```

Copy the printed Function URL into `REACT_APP_PRESENCE_API_URL` in the AWS Amplify environment for each branch, then rebuild and redeploy the frontend. See `infrastructure/live-presence/README.md` for deployment, privacy, and metric definitions.

## Admin Zone

The admin page is at:

```text
/manage-budget
```

Main tools:

- Global budget manager.
- Contract manager for Real/Dev addresses.
- Batch Auction Studio.
- Auction Reports builder.

The admin password is frontend-only and should not be treated as real security. It is useful for demo/project control, not for protecting blockchain actions. Wallet permissions and contract rules are the real enforcement layer.

### Global Budget

The contract default budget is `2000`. The Reset action should reset budgets to `2000`.

Budget transactions still require MetaMask because they modify contract state.

### Batch Auction Studio

The Batch Auction Studio helps prepare and create multiple auctions more quickly. It is designed for opening around 10 experiment auctions without manually filling the same form repeatedly.

Important details:

- Each auction creation is still its own blockchain transaction.
- MetaMask must stay open and connected.
- Failures should be shown per row, not treated as a total batch failure.
- The UI is collapsible by default in the admin page.

### Auction Reports

Auction Reports creates exports for selected auctions and date ranges. It can include:

- README sheet with human explanations.
- Auction summary.
- All bids.
- Timeline.
- Payment review.
- Participant analysis.
- Review flags.
- Leaderboards.
- Raw data.

The user can choose report tabs and diagnostic rules before download. The reports should include auctions with zero bids. Zero-bid auctions are important data, not missing data.

Date selection is expected before loading reports unless the user explicitly chooses to export every auction in the contract.

The README sheet inside generated Excel reports should explain terms such as:

- ISO time.
- Auction end time.
- Bid time.
- Highest bid.
- Number of bidders.
- Budget before bid.
- Budget after bid.
- Review flags.
- Payment/reconciliation status.

Avoid one sheet per individual auction unless someone explicitly reintroduces that feature. It made the workbook noisy.

## Optional Auction Indexer

The frontend can read directly from chain, but `scripts/auctionIndexer.js` provides an optional local API for faster auction list reads.

Run it:

```powershell
npm run auction-indexer
```

Default URL:

```text
http://localhost:8787
```

Health check:

```text
http://localhost:8787/health
```

Auction endpoint:

```text
http://localhost:8787/auctions?limit=20&q=search
```

Set the frontend to use it:

```text
REACT_APP_AUCTION_API_URL=http://localhost:8787
```

Important: the indexer still defaults to the legacy `src/real_ethereum/factoryAddress.js` if `FACTORY_ADDRESS` is not supplied. For Real/Dev support, run separate indexer processes with explicit `FACTORY_ADDRESS` values or update the script to be market-aware.

## Automatic Finalization

Seller payouts do not require the seller to confirm a MetaMask transaction. `Campaign.finalizeAuctionIfNeeded()` is public, so a keeper wallet can pay gas and finalize ended auctions.

Local one-shot run:

```powershell
npm run auto-finalize
```

Local continuous run:

```powershell
npm run auto-finalize:watch
```

The GitHub Actions workflow is:

```text
.github/workflows/auto-finalize-auctions.yml
```

It runs every 5 minutes and can be manually triggered.

Required secret:

- `AUTO_FINALIZE_PRIVATE_KEY`: keeper wallet private key with Sepolia ETH for gas.

Recommended secrets:

- `RPC_URL`
- `INFURA_KEY`
- `FACTORY_ADDRESS`

Important: `scripts/autoFinalizeAuctions.js` still defaults to `src/real_ethereum/factoryAddress.js` when `FACTORY_ADDRESS` is missing. If the active production market is controlled through `REACT_APP_REAL_FACTORY_ADDRESS`, also set `FACTORY_ADDRESS` in GitHub Actions so the keeper finalizes the correct factory.

## Testing And Build Checklist

Before uploading or deploying:

```powershell
$env:CI="true"
npm test -- --watchAll=false
npm run build
```

Manual smoke test:

- Open the app on Sepolia.
- Switch Real to Dev and back without being navigated away.
- Confirm auction list content does not mix between markets.
- Confirm global budget display remains visually stable during market switch.
- Open Admin Zone.
- Expand/collapse Batch Auction Studio and Auction Reports.
- Load report auctions by date and confirm zero-bid auctions appear.
- Create a small dev auction.
- Place a test bid from a different wallet if available.
- Confirm the auction appears in the correct market only.

## Deployment Notes

- `.env` is local and not committed.
- `.env.production` may contain public `REACT_APP_*` values for production builds.
- `REACT_APP_*` values are public in the browser bundle. Never put private keys there.
- Rebuild after changing factory addresses.
- Public Sepolia RPC endpoints often rate-limit with 429 responses. Use dedicated RPC URLs for reliable demos.
- Websocket providers may fail independently from HTTP providers. The app should continue to work with polling/fallback reads.

## Common Failure Modes

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| Dev market does not load on deployed site | Missing baked `REACT_APP_DEV_FACTORY_ADDRESS` | Add/update env and rebuild. |
| Real/Dev switch shows the wrong auctions briefly | Stale async read overwrote current state | Scope read/cache by factory and ignore stale responses. |
| Auction list hides rows after refresh | Failed RPC read treated as missing data | Preserve previous row data and surface a soft loading/error state. |
| Many `429 Too Many Requests` errors | Public RPC overload | Add private/dedicated RPC URLs to `REACT_APP_RPC_URLS` or `RPC_URLS`. |
| MetaMask `execution reverted` while reading old auctions | Calling helpers missing on old bytecode or contract require failed | Keep compatibility fallbacks around old contract methods. |
| Reports miss zero-bid auctions | Report builder filtered on bid count | Treat zero bids as a valid auction state. |
| Keeper finalizes the wrong market | `FACTORY_ADDRESS` missing and legacy fallback used | Set `FACTORY_ADDRESS` explicitly in secrets/env. |
| New contract features do not appear in old auctions | Old auctions are separate deployed contracts | Deploy a new factory and create new auctions. |
| Changed env but website still uses old address | CRA build has old env baked in | Rebuild and redeploy frontend. |
| Browser uses unexpected factory address | LocalStorage override from Contract Manager | Clear or update the saved address in Admin Zone. |

## Development Guidelines

- Keep Real/Dev market state explicit. Pass the factory address through async workflows instead of re-reading global active state halfway through.
- Do not add backend/private-key behavior to frontend files.
- Use contract events and helper reads where possible, but keep old-contract fallbacks.
- Be gentle with RPC calls. Prefer small batches, concurrency limits, retries, and cached data over hundreds of parallel reads.
- Keep UI loading states stable. A refresh should not make the page jump, reset scroll, or navigate the user away.
- Preserve admin tools as collapsible, focused sections. The admin page can get large quickly.
- For reports, keep the workbook understandable: fewer meaningful tabs are better than many auction-specific sheets.
- Treat generated report documentation as part of the product. The next reader may only see the Excel file, not the app.

## Handoff Checklist For A New Developer

1. Install dependencies with `npm install`.
2. Create a local `.env` with Sepolia RPC and both factory addresses.
3. Run `npm start`.
4. Connect MetaMask to Sepolia.
5. Verify Real and Dev market switching.
6. Compile contracts with `node src/real_ethereum/compile.js`.
7. Deploy a dev factory only if contract changes are needed.
8. Update `REACT_APP_DEV_FACTORY_ADDRESS` or `REACT_APP_REAL_FACTORY_ADDRESS`.
9. Restart the dev server after env changes.
10. Run tests and production build before uploading.
11. If keeper/indexer scripts are used, set `FACTORY_ADDRESS` explicitly.

## Current Contract Addresses

Fallback addresses are currently defined in `src/real_ethereum/marketConfig.js`. Treat those as defaults, not as the only source of truth. Production builds should get explicit `REACT_APP_REAL_FACTORY_ADDRESS` and `REACT_APP_DEV_FACTORY_ADDRESS` values from env.

At the time this README was rewritten, `.env.production` included a public dev factory address. Check the actual deployed environment before assuming the live site is using the same value.

## Prize lottery

A participant who has had a bid accepted sees a **participation code** (below the bid form, and later on the Account page)
with a link to a Google Form. The code is their account's signature over the draw id, chain id and factory address: nothing
is stored on a server, and it cannot be made up for someone else's account. The existing admin "Prize draw" card and
`/prize` endpoints are not used by this lottery; leave no winner published.

> **Built-in wallet mode only.** The lottery card and the Account-page recovery work only with the built-in (invisible)
> local wallet: `REACT_APP_WALLET_MODE=local`, without `REACT_APP_LOCAL_WALLET_PASSPHRASE=required`. In MetaMask /
> external wallet mode the card is hidden, **including right after a bid**, even when the lottery settings below are set.

### 1. Create the Google Form

1. Add three required **Short answer** questions, titled exactly `Full name`, `Phone` and `Participation code`.
2. Settings -> Responses: **Collect email addresses: Verified**, and turn **Limit to 1 response** on. Leave response editing off.
3. Write the rules in the form description: one entry per person and per phone number (every copy of a repeated number or
   code is disqualified), the closing date, the winner must answer on the entered phone and show ID matching the entered
   name, otherwise another entry is drawn, and entries are deleted after the prize is delivered.
4. Get the pre-filled link: the three-dot menu -> **Get pre-filled link**, type `CODE` into `Participation code` only,
   press **Get link** and copy it. Replace `CODE` at the end with `{code}`:
   `https://docs.google.com/forms/d/e/<form id>/viewform?usp=pp_url&entry.<number>={code}`
5. Optional, after step 4: on `Participation code`, add response validation -> Regular expression -> Matches:
   `\s*L1-[A-Za-z0-9_-]{86}\s*`

### 2. Switch the card on (build settings)

| Variable | Value |
|---|---|
| `REACT_APP_LOTTERY_FORM_URL` | the `https://` link from step 4, containing `{code}` |
| `REACT_APP_LOTTERY_DRAW_ID` | an id for this draw: letters, digits, `. _ ~ -`, up to 64 (use a new one for each draw) |

Set them for the branch build and rebuild. The card is hidden if either is missing or invalid. Remove them (and close the
form) when entries close. The browser remembers an accepted bid; when it has no such note (a bid made before this build,
or cleared site data) the Account page asks the chain, and shows nothing if it cannot get an answer.

### 3. Run the draw

Keep everything with names or phone numbers in `lottery-data/` (ignored by git):

1. In the form: Responses -> Download responses (.csv), unzip, and save it as `lottery-data/entries.csv`. Do not re-save
   the file in a spreadsheet.
2. List the lab's, bots' and testers' wallet addresses in `lottery-data/exclude.txt`, one per line (`#` starts a comment).
   Include the seller bot addresses (`SELLER_BOT_ADDRESSES`) and every bot or test wallet that has bid. The factory owner
   and admins are excluded automatically.
3. Run (no keys, no AWS; read-only on chain):

```powershell
npm run lottery:draw -- --csv lottery-data/entries.csv --draw-id <draw id> --factory <factory address> --country-code 972 --exclude lottery-data/exclude.txt --seed <public value>
```

`--draw-id` and `--factory` must be the ones of the build participants used, or no code will match (the script warns when
most codes match no bidder). `--country-code` is used to compare local and international forms of one phone number. Other
options: `--block <number>`, `--network sapphire-localnet`, `--rpc-url`, `--out <folder>`, and `--name-column` /
`--phone-column` / `--code-column` / `--email-column` if the form uses other titles (a Hebrew form or export does). The
email column is optional.

An entry is rejected for: a missing name, an unusable phone, a repeated wallet, a code that is not valid for this draw, a
wallet with no bid on any auction of that factory, or an excluded wallet. A repeated phone rejects every entry that has
it, counting only entries whose code stands (valid, bid, not excluded), so a junk entry cannot knock someone out. Row
numbers are line numbers of the CSV file. The winner is picked at random from the rest, and their name, phone and email
are printed.

Each run writes a record to `lottery-data/results/` with no names or contacts: the time, the block every chain read used,
the SHA-256 of the export and of the exclusion list, rejected and eligible row numbers, the SHA-256 of the eligible
addresses, the seed, the chosen index, and the winning row and address.

### Making the draw reproducible (`--seed`)

Without `--seed` the pick is a fresh random number that nobody can repeat. With it:

- `eligibleListHash` = SHA-256 of the eligible addresses in lower case, sorted, joined with a newline (no final newline)
- `chosenIndex` = SHA-256(seed + eligibleListHash), read as a number, modulo the number of eligible entries
- the winner is the address at that position (from 0) in the sorted list

Use a value that nobody controls and that does not exist yet when entries close, for example the `randomness` of a future
[drand](https://drand.love) round:

1. Before entries close, announce the round: for a time after closing, it is
   `floor((unix time - 1595431050) / 30) + 1`.

```powershell
[math]::Floor(([DateTimeOffset]::Parse('2027-01-15T12:00:00Z').ToUnixTimeSeconds() - 1595431050) / 30) + 1
```

2. After closing and **before that round's time**, download the CSV, finish the exclusion list and publish both hashes, so
   the list cannot be adjusted once the value is known:

```powershell
Get-FileHash lottery-data/entries.csv, lottery-data/exclude.txt
```

3. After that time, take the value and pass it as `--seed`:

```powershell
(Invoke-RestMethod https://api.drand.sh/public/<round>).randomness
```

Anyone given the record can check the index from `seed`, `eligibleAddressesSha256` and the number of `eligibleRows`.
Checking that the list itself is right needs the export; rerun with the same files, `--seed` and `--block` (an RPC may not
keep old blocks forever).

If the winner fails the ID or phone check, run it again with the same seed and `--disqualify-row <row>` (repeat the option
for each earlier winner). Every run writes a new record, so redraws stay visible. After delivery, delete the form
responses, any linked sheet and everything in `lottery-data/` except the records.

Tests: `npm run lottery:test` and `npm test -- --watchAll=false LotteryCard`.
