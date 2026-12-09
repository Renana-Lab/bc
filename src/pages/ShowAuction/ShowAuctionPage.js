/* eslint-env es2020 */
import { participantMessage, isInsufficientFundsError, participantText, shortIdentifier } from "../../real_ethereum/wallets/participantCopy";
import { isInvisibleWalletMode } from "../../real_ethereum/wallets/walletMode.mjs";
import {
  useReducer,
  useEffect,
  useMemo,
  useCallback,
  useState,
  useRef,
} from "react";
import { useParams, useNavigate, useLocation } from "react-router-dom";
import moment from "moment";
import { chainNowMs, useChainClockSync } from "../../real_ethereum/chainClock";
import Layout from "../../components/Layout";
import Campaign from "../../real_ethereum/campaign";
import { readWinnerData, clearWinnerDataCooldown } from "../../real_ethereum/confidentialData";
import { finalizeAuctionIfReady } from "../../real_ethereum/autoFinalize";
import {
  MAX_FINALIZE_ATTEMPTS,
  finalizeRetryDelayMs,
  isNotEndedRevert,
  notEndedError,
} from "../../real_ethereum/finalizeRetry";
import ContributeForm from "../../components/ContributeForm";
import LotteryCard from "../../components/LotteryCard";
import AuctionAdminPanel from "./AuctionAdminPanel";
import toast from "react-hot-toast";
import { readOnlyCall } from "../../real_ethereum/readOnly";
import { campaignSocket } from "../../real_ethereum/socketFactory";
import {
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  Paper,
  Typography,
  CircularProgress,
} from "@mui/material";
import {
  Gavel as GavelIcon,
  ListOutlined as ListIcon,
  KeyboardReturnOutlined as ReturnIcon,
  Close as CloseIcon,
  CheckCircleOutline as CheckIcon,
} from "@mui/icons-material";
import showPageStyles from "./show.module.scss";
import picSrc from "./medal.png";
import {
  getRemainingBudget,
  invalidateRemainingBudgetCache,
  setRemainingBudgetCache,
} from "../AuctionsList/AuctionsListPage";
import { getActiveFactoryAddress } from "../../real_ethereum/marketConfig";
import { notifyBudgetChanged } from "../../real_ethereum/budget";
import { getBotBidderNames } from "../../telemetry/botPresence";
import { markAuctionClosed } from "../../real_ethereum/activeAuctionRegistry";
import { useAdminAccess } from "../ManageBudget/useAdminAccess";
import { auctionPageReducer, retryWithBackoff } from "./fetchRetry";
import { splitAuctionText } from "../../utils/auctionText";
import {
  getEthereumAccounts,
  waitForEthereumProvider,
} from "../../real_ethereum/ethereumProvider";

const buttonStyle = {
  height: "2.5rem",
  borderRadius: "1rem",
  backgroundColor: "#103090",
  color: "#D8DCF0",
  fontWeight: "600",
  // border: "1px solid #002884",
};

// Every action button of the auction page has the same width (never wider than the column).
const actionButtonSize = { width: "24rem", maxWidth: "100%" };

const ERROR_NO_GAS =
  "Not enough funds to pay the network fee (gas). Add test funds to your wallet and try again.";
const ERROR_LOCKED = "Your wallet is locked. Unlock it to finalize this auction.";

// Races (someone else finalized first) are expected and must stay silent.
const isBenignFinalizeRace = (err) =>
  /already finalized/i.test(String(err?.message || err?.data?.message || err?.cause?.message || ""));

export const describeFinalizeError = (err) => {
  const message = String(err?.message || err?.data?.message || "");
  if (/insufficient funds|gas required exceeds|not enough funds/i.test(message) || isInsufficientFundsError(err)) return participantMessage(ERROR_NO_GAS);
  if (err?.code === 4100 || /locked|unlock/i.test(message)) return participantMessage(ERROR_LOCKED);
  return "Could not finalize the auction automatically. Please try again later.";
};

const hasRealBudget = (budget) => budget !== Infinity && budget !== null && budget !== undefined;
const isBudgetExhausted = (budget) => hasRealBudget(budget) && Number(budget) === 0;

const ACTIVE_AUCTION_POLL_INTERVAL_MS = 10000;
const ENDED_AUCTION_POLL_INTERVAL_MS = 45000;

function formatCountdownTime(remainingMs) {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (value) => String(value).padStart(2, "0");

  if (days > 0) {
    return `${days}d ${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
  }

  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
}

function WeiHelp() {
  if (isInvisibleWalletMode()) return null; // market wording: no unit hint
  return (
    <span
      title="Amounts are in wei, the smallest unit of the network currency."
      aria-label="Amounts are in wei, the smallest unit of the network currency."
      style={{ cursor: "help", marginLeft: "0.35rem", fontSize: "0.8em", opacity: 0.7 }}
    >
      (?)
    </span>
  );
}

function LiveCountdown({ endTime, closed = false }) {
  const endTimeMs = Number(endTime) * 1000;
  useChainClockSync();
  const [now, setNow] = useState(() => chainNowMs());

  useEffect(() => {
    if (!Number.isFinite(endTimeMs) || endTimeMs <= 0) return undefined;

    let timeoutId;
    let intervalId;

    const tick = () => setNow(chainNowMs());
    const startAlignedTick = () => {
      tick();
      const delay = 1000 - (chainNowMs() % 1000);
      timeoutId = window.setTimeout(() => {
        tick();
        intervalId = window.setInterval(tick, 1000);
      }, delay);
    };
    const handleVisibilityChange = () => {
      if (!document.hidden) tick();
    };

    startAlignedTick();
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      window.clearTimeout(timeoutId);
      window.clearInterval(intervalId);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [endTimeMs]);

  if (!Number.isFinite(endTimeMs) || endTimeMs <= 0) {
    return "Unavailable";
  }

  const remainingMs = endTimeMs - now;
  const isEnded = closed || remainingMs <= 0;

  return (
    <span
      className={`${showPageStyles.liveCountdown} ${
        isEnded ? showPageStyles.liveCountdownEnded : ""
      }`}
      aria-live="polite"
    >
      <span className={showPageStyles.liveCountdownDot} aria-hidden="true" />
      <span>{isEnded ? participantText("countdownEnded") : formatCountdownTime(remainingMs)}</span>
    </span>
  );
}

const initialState = {
  dialogOpen: false,
  displayBiddingDialog: false,
  auction: null,
  connectedAccount: "",
  minimumContribution: 0,
  approversCount: 0,
  manager: "",
  highestBid: 0,
  dataForSell: "",
  dataDescription: "",
  endTime: 0,
  highestBidder: "",
  transactions: [],
  contributors: [],
  refundsProcessed: false,
  closed: false,
  cancelled: false,
  userBid: 0,
  loading: true,
  error: null,
  warning: null,
};

function transactionsToCSV(transactions) {
  const CSV_COLUMNS = [
    { key: "bidder", label: "Bidder Address" },
    { key: "transactionAmount", label: participantText("csvTxAmount") },
    { key: "bid", label: participantText("csvCumulativeBid") },
    { key: "time", label: "Bid Time" },
  ];
  const requiredKeys = CSV_COLUMNS.map(({ key }) => key);

  // Validation
  const isValid = transactions.every(
    (tx) => typeof tx === "object" && requiredKeys.every((key) => key in tx),
  );

  if (!isValid) {
    throw new Error("Invalid transaction structure");
  }

  // Header
  const header = CSV_COLUMNS.map(({ label }) => label).join(",");

  // Rows
  const rows = transactions.map((tx) =>
    CSV_COLUMNS.map(
      ({ key }) => `"${String(tx[key]).replace(/"/g, '""')}"`,
    ).join(","),
  );

  return [header, ...rows].join("\n");
}

function downloadCSV(transactions, filename = "transactions.csv") {
  const csv = transactionsToCSV(transactions);

  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);

  const link = document.createElement("a");
  link.href = url;
  link.download = filename;

  document.body.appendChild(link);
  link.click();

  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

function AuctionPageContent() {
  // Admin = wallet on the public allowlist that signed the Admin Zone gate this session (UI only).
  const { isAdmin: isAdminViewer } = useAdminAccess();
  const [exportingCsv, setExportingCsv] = useState(false);
  const [finalizingPayment, setFinalizingPayment] = useState(false);
  const [state, dispatch] = useReducer(auctionPageReducer, initialState);
  const fetchInFlightRef = useRef(false);
  const hasLoadedRef = useRef(false);
  const refetchRequestedRef = useRef(false);
  const finalizeRecordsRef = useRef(new Map());
  const runFinalizeRef = useRef(null);
  const unmountedRef = useRef(false);
  const refundAttemptedRef = useRef(new Set());
  const [autoFinalize, setAutoFinalize] = useState({ status: "idle", error: "" });
  const [autoRefund, setAutoRefund] = useState({ status: "idle", error: "" });
  const [winnerData, setWinnerData] = useState({ status: "idle", error: "" });
  const eventRefreshTimerRef = useRef(null);
  const { address } = useParams();
  // Kept here, not in the bid form: the form is removed when the auction ends.
  const [lotteryBid, setLotteryBid] = useState({ account: "", number: 0 });
  const handleBidConfirmed = useCallback(
    (account) => setLotteryBid((previous) => ({ account, number: previous.number + 1 })),
    [],
  );
  const navigate = useNavigate();
  const { state: navState } = useLocation();
  const [remainingBudget, setRemainingBudget] = useState(
    navState?.remainingBudget ?? Infinity,
  );

  useEffect(() => {
    // console.log("🔁 Updated budget:", remainingBudget);
  }, [remainingBudget]);

  const handleExport = () => {
    try {
      downloadCSV(state.transactions);
    } catch (err) {
      toast.error(
        "CSV download not available: invalid transaction format found",
      );
    }
  };

  // Time-based: flips at endTime even if no refetch happens while the page is open.
  const clockSyncTick = useChainClockSync();
  const [clock, setClock] = useState(() => chainNowMs());
  useEffect(() => {
    const endMs = Number(state.endTime) * 1000;
    const wait = endMs - chainNowMs();
    if (!Number.isFinite(endMs) || endMs <= 0 || wait <= 0) return undefined;
    // setTimeout is capped at ~24.8 days; auctions last at most 30 minutes.
    const id = window.setTimeout(() => setClock(chainNowMs()), wait + 50);
    return () => window.clearTimeout(id);
  }, [state.endTime, clockSyncTick]);
  // A closed auction is never active (an admin cancel closes it before its end time).
  const isAuctionActive = useMemo(
    () => !state.closed && Number(state.endTime) * 1000 > Math.max(clock, chainNowMs()),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [state.endTime, state.closed, clock],
  );
  const isManager = useMemo(
    () =>
      state.manager?.toLowerCase() === state.connectedAccount?.toLowerCase(),
    [state.manager, state.connectedAccount],
  );
  const isHighestBidder = useMemo(
    () =>
      state.highestBidder?.toLowerCase() ===
      state.connectedAccount?.toLowerCase(),
    [state.highestBidder, state.connectedAccount],
  );
  // After a cancel the leader is just another refundable bidder.
  const isWinner = isHighestBidder && !state.cancelled;
  const hasUserBid = useMemo(
    () =>
      state.contributors.some(
        (addr) => addr.toLowerCase() === state.connectedAccount?.toLowerCase(),
      ),
    [state.contributors, state.connectedAccount],
  );

  const fetchAuctionData = useCallback(async () => {
    if (fetchInFlightRef.current) {
      refetchRequestedRef.current = true;
      return;
    }

    fetchInFlightRef.current = true;

    // One read of everything the page shows. It throws on any chain error; the caller retries.
    const readOnce = async () => {
      if (!/^0x[0-9a-fA-F]*$/.test(String(address))) {
        // A link that is not an address at all can never load: fail at once instead of after the retries.
        throw Object.assign(new Error("Invalid auction address"), { permanent: true });
      }
      const provider = await waitForEthereumProvider();
      if (!provider) {
        navigate("/");
        return;
      }
      const accounts = await getEthereumAccounts();
      const auctionInstance = Campaign(address); // אם סינכרוני

      const account = accounts[0] || "";

      let summary;
      let summaryIsLight = true;

      const compatibilityReadOptions = {
        preferInjected: false,
        allowInjectedFallback: false,
      };

      try {
        summary = await readOnlyCall(
          ({ campaign }) => campaign(address).methods.getListSummary(),
          undefined,
          compatibilityReadOptions,
        );
      } catch (error) {
        summaryIsLight = false;
        summary = await readOnlyCall(
          ({ campaign }) => campaign(address).methods.getSummary(),
          undefined,
          compatibilityReadOptions,
        );
      }

      const minimumContribution = summary[0];
      const approversCount = summary[2];
      const manager = summary[3];
      const highestBid = summary[4];
      // dataForSell is confidential: only the winner can fetch it (see below).
      let dataForSell = "";
      const dataDescription = summary[5];
      const highestBidder = summary[6];
      const addresses = summaryIsLight ? [] : summary[7];
      const endTime = summaryIsLight ? summary[7] : summary[8];
      const closedFromSummary = summaryIsLight ? Boolean(summary[8]) : null;
      const auctionEnded = Number(endTime) * 1000 < chainNowMs();
      const accountKey = account.toLowerCase();
      const highestBidderKey = (highestBidder || "").toLowerCase();
      const userIsHighestBidder =
        Boolean(accountKey) && accountKey === highestBidderKey;
      const userIsManager =
        Boolean(accountKey) && accountKey === String(manager || "").toLowerCase();

      const [rawTransactions, userStatus, fallbackUserBid, closed] =
        await Promise.all([
          // The seller may read the ledger (public view, no contract change) while the auction is still open.
          auctionEnded || userIsManager
            ? readOnlyCall(
                ({ campaign }) => campaign(address).methods.getTransactions(),
                undefined,
                compatibilityReadOptions,
              )
            : Promise.resolve([]),
          summaryIsLight && account
            ? readOnlyCall(
                ({ campaign }) =>
                  campaign(address).methods.getUserAuctionStatus(account),
                undefined,
                compatibilityReadOptions,
              ).catch(() => null)
            : Promise.resolve(null),
          account
            ? summaryIsLight
              ? Promise.resolve(0)
              : readOnlyCall(
                  ({ campaign }) => campaign(address).methods.getBid(account),
                  undefined,
                  compatibilityReadOptions,
                )
            : Promise.resolve(0),
          summaryIsLight
            ? Promise.resolve(closedFromSummary)
            : auctionEnded
              ? readOnlyCall(
                  ({ campaign }) => campaign(address).methods.getStatus(),
                  undefined,
                  compatibilityReadOptions,
                )
              : Promise.resolve(false),
        ]);
      // Cancelled auctions are final: no winner, no payload, the leader is refunded like everyone else.
      const cancelled = closed
        ? Boolean(
            await readOnlyCall(
              ({ campaign }) => campaign(address).methods.cancelled(),
              undefined,
              compatibilityReadOptions,
            ).catch(() => false),
          )
        : false;
      const userBid = userStatus ? userStatus[1] : fallbackUserBid;
      const userParticipated = userStatus
        ? Boolean(userStatus[0])
        : addresses.some((addr) => addr.toLowerCase() === accountKey);
      const contributors =
        summaryIsLight && userParticipated ? [account] : addresses;

      if (auctionEnded && closed && !cancelled && userIsHighestBidder && !dataForSell) {
        // Signs one SIWE message per session, then reads with a bearer token.
        setWinnerData((prev) =>
          prev.status === "ready" || prev.status === "error"
            ? prev
            : { status: "loading", error: "" },
        );
        try {
          dataForSell = await readWinnerData(address, account);
          if (dataForSell) {
            setWinnerData({ status: "ready", error: "" });
          } else {
            // Empty result (e.g. paused after a rejected signature): surface it, do not hide it.
            setWinnerData((prev) => ({
              status: "error",
              error: prev.error || "We could not read your data yet.",
            }));
          }
        } catch (err) {
          console.warn("Reading winner data failed:", err);
          setWinnerData({
            status: "error",
            error: err?.message || "We could not read your data.",
          });
        }
      }

      // rawTransactions: [{ bidderAddress, value, time }, ...]   // time in SECONDS (string/number)
      const norm = rawTransactions.map((tx, idx) => ({
        // 1) normalize each tx and remember its original index
        idx, //    keep original position to restore order later
        bidder: tx.bidderAddress, //    human-facing bidder address (as given)
        key: tx.bidderAddress.toLowerCase(), //    normalized key (lowercase) to avoid 0xAbc vs 0xabc duplicates
        value: BigInt(tx.value), //    convert bid value (wei) to BigInt for safe math
        time: BigInt(tx.time), //    convert timestamp (seconds) to BigInt for comparisons
      }));

      // Sort by time asc; if times are equal, keep original order (by idx) for stability
      const byTime = [...norm].sort(
        (
          a,
          b, // 2) make a copy and sort it (don’t mutate norm)
        ) =>
          a.time === b.time //    if same timestamp…
            ? a.idx - b.idx //    …fallback to original order (stable tie-breaker)
            : a.time < b.time
              ? -1
              : 1, //    otherwise earlier time first
      );

      const sumByBidder = new Map(); // 3) running totals per bidderKey (key → BigInt total)
      const cumIncl = Array(norm.length).fill(0n); // 4) array to hold cumulative totals INCLUDING current bid,
      //    aligned to original indices

      for (const tx of byTime) {
        // 5) walk bids in chronological order
        const prev = sumByBidder.get(tx.key) ?? 0n; //    previous total for this bidder (0n if none) — `??` handles undefined
        const next = prev + tx.value; //    add current bid → cumulative total up to and INCLUDING this bid
        sumByBidder.set(tx.key, next); //    store updated total for this bidder
        cumIncl[tx.idx] = next; //    write the result at the ORIGINAL index position
      }

      const highestBidValue = BigInt(highestBid || 0);
      const transactions = norm.map((tx, i) => ({
        // 6) build your display-friendly array in original order
        bidder: tx.bidder, //    original-cased address for display
        transactionAmount: tx.value.toString(), //    raw amount sent in this transaction, as Etherscan displays it
        bid: cumIncl[i].toString(), //    cumulative (≤ current time), BigInt → string for UI
        time: moment.unix(Number(tx.time)).format(
          //    format seconds timestamp to "DD-MM-YYYY HH:mm:ss"
          "DD-MM-YYYY HH:mm:ss",
        ),
        isHighestBid:
          Boolean(highestBidderKey) &&
          tx.key === highestBidderKey &&
          cumIncl[i] === highestBidValue,
      }));
      transactions.reverse();

      const refundsProcessed = userStatus
        ? Boolean(userStatus[2])
        : closed &&
          Boolean(accountKey) &&
          accountKey !== highestBidderKey &&
          userParticipated &&
          Number(userBid) === 0;

      dispatch({
        type: "SET_AUCTION_DATA",
        payload: {
          connectedAccount: account,
          auction: auctionInstance,
          minimumContribution,
          approversCount,
          manager,
          highestBid,
          dataForSell,
          dataDescription,
          endTime,
          highestBidder,
          transactions,
          contributors,
          refundsProcessed,
          userBid: Number(userBid),
          closed,
          cancelled,
        },
      });

      if (account && !auctionEnded) {
        const loadBudget = async () => {
          const budget = await getRemainingBudget(account.toLowerCase());
          setRemainingBudget(budget);
        };
        loadBudget(); // הפעלה בפועל
      }
      hasLoadedRef.current = true;
      return Boolean(closed);
    };

    try {
      return await retryWithBackoff(readOnce, { shouldStop: () => unmountedRef.current });
    } catch (err) {
      console.error(err);
      if (unmountedRef.current) return; // the user already left: no error state or toast for a page that is gone
      if (hasLoadedRef.current) {
        // The page already shows data: keep it and warn quietly; the next successful refresh clears the warning.
        dispatch({ type: "SET_WARNING", payload: "Connection issue, retrying..." });
      } else {
        dispatch({ type: "SET_ERROR", payload: "Error fetching auction data" });
        toast.error("Error fetching auction data");
      }
    } finally {
      fetchInFlightRef.current = false;
      if (refetchRequestedRef.current) {
        refetchRequestedRef.current = false;
        window.setTimeout(() => fetchAuctionData(), 0);
      }
    }
  }, [address, navigate]);

  const retryWinnerData = useCallback(() => {
    clearWinnerDataCooldown(address, state.connectedAccount);
    setWinnerData({ status: "loading", error: "" });
    fetchAuctionData();
  }, [address, state.connectedAccount, fetchAuctionData]);

  const finalizeAuction = useCallback(async () => {
    if (!state.auction || !state.connectedAccount) return;

    try {
      setFinalizingPayment(true);
      await state.auction.methods.finalizeAuctionIfNeeded().send({
        from: state.connectedAccount,
      });
      markAuctionClosed(
        getActiveFactoryAddress(),
        address,
        "auction-page-finalized",
      );
      toast.success("Auction finalized, seller payment sent.");
      dispatch({ type: "SET_AUCTION_DATA", payload: { closed: true } });
      await fetchAuctionData();
    } catch (err) {
      console.error("Error during finalization:", err);
      toast.error("Could not finalize payment yet.");
    } finally {
      setFinalizingPayment(false);
    }
  }, [address, state.auction, state.connectedAccount, fetchAuctionData]);

  const claimRefund = useCallback(async () => {
    if (!state.auction || !state.connectedAccount) return;

    try {
      await state.auction.methods.withdrawRefund().send({
        from: state.connectedAccount,
      });
      toast.success("Refund claimed.");
      await fetchAuctionData();
    } catch (err) {
      console.error("Error claiming refund:", err);
      toast.error("Refund is not available yet.");
    }
  }, [state.auction, state.connectedAccount, fetchAuctionData]);

  const isParticipant = isManager || isHighestBidder || hasUserBid;

  // Winner data only exists after finalize: any participant triggers it once per auction.
  // A "not ended yet" revert (chain clock slightly ahead of the block) is retried at
  // endTime + 3 s of chain time, at most MAX_FINALIZE_ATTEMPTS times in total.
  // After a refetch the auction must read as closed; if it does not, offer the Finalize button.
  const confirmClosedAfterRefetch = (closed) => {
    if (unmountedRef.current || closed !== false) return;
    setAutoFinalize({
      status: "failed",
      error: "We could not confirm that the auction is finalized yet. Press Finalize to try again.",
    });
  };

  runFinalizeRef.current = async ({ manual = false } = {}) => {
    const key = String(address).toLowerCase();
    const record = finalizeRecordsRef.current.get(key) || { attempts: 0, timer: null };
    finalizeRecordsRef.current.set(key, record);
    window.clearTimeout(record.timer);
    // A manual press is a single attempt: it never schedules further retries.
    record.attempts = manual ? MAX_FINALIZE_ATTEMPTS : record.attempts + 1;
    setAutoFinalize({ status: "pending", error: "" });
    try {
      const result = await finalizeAuctionIfReady(address, state.connectedAccount);
      // Our chain clock can run ahead of the block: treat it exactly like a not-ended revert.
      if (result?.reason === "not-ended") throw notEndedError();
      if (result?.finalized) {
        markAuctionClosed(getActiveFactoryAddress(), address, "auction-page-auto-finalized");
      }
      if (unmountedRef.current) return;
      setAutoFinalize({ status: "idle", error: "" });
      confirmClosedAfterRefetch(await fetchAuctionData());
    } catch (err) {
      if (unmountedRef.current) return;
      if (isNotEndedRevert(err)) {
        if (record.attempts < MAX_FINALIZE_ATTEMPTS) {
          record.timer = window.setTimeout(
            () => runFinalizeRef.current?.(),
            finalizeRetryDelayMs(state.endTime, record.attempts),
          );
          return; // stays "Finalizing auction..." while waiting for the retry
        }
        setAutoFinalize({
          status: "failed",
          error: "The auction is not ready to be finalized yet. Press Finalize to try again.",
        });
        return;
      }
      if (isBenignFinalizeRace(err)) {
        setAutoFinalize({ status: "idle", error: "" });
        confirmClosedAfterRefetch(await fetchAuctionData());
        return;
      }
      console.warn("Auto-finalize failed:", err);
      setAutoFinalize({ status: "failed", error: describeFinalizeError(err) });
    }
  };

  useEffect(() => {
    unmountedRef.current = false;
    const records = finalizeRecordsRef.current;
    return () => {
      unmountedRef.current = true;
      records.forEach((record) => window.clearTimeout(record.timer));
    };
  }, []);

  useEffect(() => {
    if (state.loading || state.error || !state.auction) return;
    if (isAuctionActive || state.closed) return;
    if (!(Number(state.endTime) > 0)) return;
    if (!state.connectedAccount || !isParticipant) return;
    const key = String(address).toLowerCase();
    if (finalizeRecordsRef.current.has(key)) return;
    runFinalizeRef.current();
  }, [
    address,
    isAuctionActive,
    isParticipant,
    state.auction,
    state.closed,
    state.connectedAccount,
    state.endTime,
    state.error,
    state.loading,
  ]);

  // A losing bidder's refund is claimed once automatically after finalize.
  useEffect(() => {
    if (!state.closed || !state.auction || !state.connectedAccount) return;
    if (isManager || isWinner || !hasUserBid) return;
    if (state.refundsProcessed || !(state.userBid > 0)) return;
    const key = String(address).toLowerCase();
    if (refundAttemptedRef.current.has(key)) return;
    refundAttemptedRef.current.add(key);

    setAutoRefund({ status: "pending", error: "" });
    state.auction.methods
      .withdrawRefund()
      .send({ from: state.connectedAccount })
      .then(() => {
        setAutoRefund({ status: "done", error: "" });
        return fetchAuctionData();
      })
      .catch((err) => {
        console.warn("Auto-refund failed:", err);
        setAutoRefund({
          status: "error",
          error: /insufficient funds/i.test(String(err?.message || "")) || isInsufficientFundsError(err)
            ? participantMessage(ERROR_NO_GAS)
            : "We could not claim your refund automatically. Press Claim refund now.",
        });
      });
  }, [
    address,
    fetchAuctionData,
    hasUserBid,
    isWinner,
    isManager,
    state.auction,
    state.closed,
    state.connectedAccount,
    state.refundsProcessed,
    state.userBid,
  ]);

  const scheduleEventRefresh = useCallback(() => {
    if (document.hidden) return;

    window.clearTimeout(eventRefreshTimerRef.current);
    eventRefreshTimerRef.current = window.setTimeout(() => {
      fetchAuctionData();
    }, 800);
  }, [fetchAuctionData]);

  const handleSuccessfulBid = useCallback(
    async (bidResult = {}) => {
      const account = state.connectedAccount?.toLowerCase();
      const factoryAddress = getActiveFactoryAddress();
      if (!account || !address) {
        toast.error("Missing account or campaign address");
        return;
      }

      const applyBudget = (budget) => {
        if (budget === undefined || budget === null) return;

        const nextBudget = String(budget);
        setRemainingBudget(nextBudget);
        setRemainingBudgetCache(account, nextBudget, factoryAddress);
        notifyBudgetChanged({
          userAddress: account,
          factoryAddress,
          budget: nextBudget,
        });
      };

      try {
        const hasReceiptBudget =
          bidResult.budgetAfter !== undefined && bidResult.budgetAfter !== null;

        if (hasReceiptBudget) {
          applyBudget(bidResult.budgetAfter);
        } else {
          invalidateRemainingBudgetCache(account, factoryAddress);
          notifyBudgetChanged({ userAddress: account, factoryAddress });

          const afterBudget = await getRemainingBudget(
            account,
            factoryAddress,
            {
              force: true,
            },
          );
          applyBudget(afterBudget);
        }

        await fetchAuctionData();

        if (hasReceiptBudget) {
          window.setTimeout(async () => {
            try {
              const verifiedBudget = await getRemainingBudget(
                account,
                factoryAddress,
                {
                  force: true,
                },
              );
              applyBudget(verifiedBudget);
            } catch (error) {
              console.warn("Budget verification after bid failed:", error);
            }
          }, 1200);
        }
      } catch (error) {
        toast.error("Error updating bid info: " + error.message);
      }
    },
    [address, state.connectedAccount, fetchAuctionData],
  );

  const InfoItem = ({ label, value }) => (
    <p className={showPageStyles.introductionDetail}>
      <span className={showPageStyles.introductionLabel}>{label}: </span>
      <span className={showPageStyles.introductionText}>{value}</span>
    </p>
  );

  useEffect(() => {
    fetchAuctionData();
    let interval;
    if (isAuctionActive) {
      interval = setInterval(() => {
        if (!document.hidden) fetchAuctionData();
      }, ACTIVE_AUCTION_POLL_INTERVAL_MS);
    } else if (!state.closed || state.warning) {
      interval = setInterval(() => {
        if (!document.hidden) fetchAuctionData();
      }, ENDED_AUCTION_POLL_INTERVAL_MS);
    }
    return () => interval && clearInterval(interval);
  }, [fetchAuctionData, isAuctionActive, state.closed, state.warning]);

  useEffect(() => {
    let bidEvent;
    let refundEvent;
    let sellerPaidEvent;

    try {
      const auctionEvents = campaignSocket(address);
      bidEvent = auctionEvents.events.BidAdded();
      refundEvent = auctionEvents.events.RefundProcessed();
      sellerPaidEvent = auctionEvents.events.SellerPaid();

      bidEvent.on("data", scheduleEventRefresh);
      refundEvent.on("data", scheduleEventRefresh);
      sellerPaidEvent.on("data", scheduleEventRefresh);

      bidEvent.on("error", (error) =>
        console.warn("Bid event subscription failed:", error),
      );
      refundEvent.on("error", (error) =>
        console.warn("Refund event subscription failed:", error),
      );
      sellerPaidEvent.on("error", (error) =>
        console.warn("Seller payment event subscription failed:", error),
      );
    } catch (error) {
      console.warn("Auction event subscriptions are unavailable:", error);
    }

    return () => {
      window.clearTimeout(eventRefreshTimerRef.current);
      bidEvent?.unsubscribe?.();
      refundEvent?.unsubscribe?.();
      sellerPaidEvent?.unsubscribe?.();
    };
  }, [address, scheduleEventRefresh]);

  const invisible = isInvisibleWalletMode();
  // Market wording: the identifier is shortened (full value only in the title attribute).
  const showAddress = (value) => (invisible ? <span title={value}>{shortIdentifier(value)}</span> : value);
  const bidPositionLabel =
    Number(state.highestBid) > 0 && isHighestBidder
      ? isAuctionActive
        ? "You are leading"
        : state.closed && !state.cancelled
          ? "You won"
          : ""
      : "";
  const auctionText = useMemo(() => splitAuctionText(state.dataDescription), [state.dataDescription]);
  const returnToList = () => navigate("/auctions-list", { state: { remainingBudget } });
  const tryAgain = () => {
    dispatch({ type: "SET_LOADING" });
    fetchAuctionData();
  };

  const renderAuctionInfo = () => (
    <div className={showPageStyles.infoColumn}>
      <div className={showPageStyles.campaignInfo}>
        <h2 className={showPageStyles.detailsTitle}>Auction Details</h2>
        <hr />
        <InfoItem label={participantText("sellerLabel")} value={showAddress(state.manager)} />
        <InfoItem
          label="Time left"
          value={<LiveCountdown endTime={state.endTime} closed={state.closed} />}
        />
        <InfoItem
          label={participantText("minBidLabel")}
          value={<>{state.minimumContribution}<WeiHelp /></>}
        />
        <InfoItem
          label={participantText("highestBidLabel")}
          value={
            <>
              {state.highestBid}
              <WeiHelp />
              {bidPositionLabel && (
                <span className={showPageStyles.marketBidPosition} role="status">
                  <CheckIcon fontSize="inherit" aria-hidden="true" />
                  {bidPositionLabel}
                </span>
              )}
            </>
          }
        />
        <InfoItem label="Number of bidders" value={state.approversCount} />
      </div>

      {!state.closed &&
        !isAuctionActive &&
        isManager &&
        state.transactions.length !== 0 && (
          <Button
            id="finalize-auction-button"
            variant="contained"
            disabled={finalizingPayment}
            style={{ ...buttonStyle, ...actionButtonSize, marginTop: "2rem" }}
            onClick={finalizeAuction}
          >
            {finalizingPayment ? "Finalizing payment..." : "Get your money"}
          </Button>
        )}

      {state.closed &&
        !state.cancelled &&
        !isAuctionActive &&
        isManager &&
        state.transactions.length !== 0 && (
          <div
            className={showPageStyles.finalizedPaymentBadge}
            role="status"
            aria-label="Seller payment finalized"
          >
            <span>Seller payment finalized</span>
            <small>Funds were released to the seller</small>
          </div>
        )}

      {isManager && (
        <Button
          startIcon={<ListIcon />}
          variant="contained"
          style={{ ...buttonStyle, ...actionButtonSize, marginTop: "2rem" }}
          onClick={() => dispatch({ type: "TOGGLE_DIALOG" })}
        >
          Display Bidding History
        </Button>
      )}
      {isAdminViewer && (
        <Button
          variant="outlined"
          disabled={exportingCsv}
          style={{ ...actionButtonSize, marginTop: "0.7rem" }}
          onClick={async () => {
            setExportingCsv(true);
            try {
              const { exportAuctionTransactionsCsv } = await import("../ManageBudget/reportUtils");
              const { count, note } = await exportAuctionTransactionsCsv(address);
              toast.success(`Exported ${count} transactions`);
              if (note) toast(`Transaction hashes: ${note}`, { duration: 8000 });
            } catch (error) {
              toast.error(error?.message || "Could not export transactions");
            } finally {
              setExportingCsv(false);
            }
          }}
        >
          {exportingCsv ? "Exporting..." : "Export transactions (CSV)"}
        </Button>
      )}
      <Button
        startIcon={isAuctionActive ? <GavelIcon /> : <ReturnIcon />}
        onClick={returnToList}
        style={{
          ...buttonStyle,
          ...actionButtonSize,
          marginTop: "0.7rem",
          marginBottom: "2rem",
        }}
        variant="contained"
      >
        {isAuctionActive
          ? "Return To Auctions"
          : "Return To Auctions Main Screen"}
      </Button>
    </div>
  );

  const lotteryCard = lotteryBid.account && (
    <LotteryCard address={lotteryBid.account} bidNumber={lotteryBid.number} afterBid />
  );

  if (state.loading)
    return (
      <Layout>
        <Box
          role="status"
          sx={{
            display: "flex",
            flexDirection: "column",
            justifyContent: "center",
            alignItems: "center",
            gap: 2,
            minHeight: "60vh",
            color: "#002884",
            fontSize: "1.2rem",
          }}
        >
          <CircularProgress />
          <span>Loading auction...</span>
        </Box>
      </Layout>
    );
  if (state.error)
    return (
      <Layout>
        <Box
          sx={{
            display: "flex",
            flexDirection: "column",
            justifyContent: "center",
            alignItems: "center",
            gap: 3,
            minHeight: "60vh",
            padding: "3rem 0",
          }}
        >
          <Typography role="alert" sx={{ color: "#002884", fontSize: "1.2rem", textAlign: "center" }}>
            {state.error}
          </Typography>
          {lotteryCard}
          <Button
            variant="contained"
            style={{ ...buttonStyle, ...actionButtonSize }}
            onClick={tryAgain}
          >
            Try again
          </Button>
          <Button
            variant="contained"
            startIcon={<ReturnIcon />}
            style={{ ...buttonStyle, ...actionButtonSize }}
            onClick={returnToList}
          >
            Return To Auctions Main Screen
          </Button>
        </Box>
      </Layout>
    );

  const bidderNames = getBotBidderNames();
  const bidderLabel = (wallet) => bidderNames.get(String(wallet || "").toLowerCase()) || showAddress(wallet);

  return (
    <Layout>
      {state.warning ? (
        <p role="status" data-testid="connection-warning" className={showPageStyles.connectionWarning}>{state.warning}</p>
      ) : null}
      <h1 className={showPageStyles.heading}>{auctionText.title}</h1>
      {auctionText.description ? (
        <p className={showPageStyles.description} data-testid="auction-description">{auctionText.description}</p>
      ) : null}
      <p className={showPageStyles.subtitle}>Auction # {showAddress(address)}</p>
      <div className={showPageStyles.page}>
        {renderAuctionInfo()}
        <div className={showPageStyles.sideColumn}>
        <AuctionAdminPanel
          address={address}
          account={state.connectedAccount}
          manager={state.manager}
          minimumContribution={state.minimumContribution}
          hasBids={Number(state.highestBid) > 0}
          endTimeSec={Number(state.endTime)}
          closed={state.closed}
          cancelled={state.cancelled}
          onChanged={fetchAuctionData}
        />
        {!isAuctionActive && !state.closed && autoFinalize.status === "pending" && (
          <Typography textAlign="center" role="status">
            Finalizing auction...
          </Typography>
        )}
        {autoFinalize.status === "failed" && !state.closed && (
          <Typography textAlign="center" color="error" role="alert">
            {autoFinalize.error}
          </Typography>
        )}
        {autoFinalize.status === "failed" &&
          !state.closed &&
          isParticipant &&
          (!isManager || state.transactions.length === 0) && (
            <Button
              variant="contained"
              style={{ ...buttonStyle, margin: "0.7rem auto", display: "block" }}
              onClick={() => runFinalizeRef.current({ manual: true })}
            >
              Finalize
            </Button>
          )}
        {isAuctionActive && !isManager && (
          <div className={showPageStyles.contributeForm}>
            <Typography
              variant="h6"
              textAlign="center"
              className={showPageStyles.remainingBudget}
            >
              Remaining Budget:{" "}
              {hasRealBudget(remainingBudget) ? String(remainingBudget) : "Unknown"}
              <WeiHelp />
            </Typography>
            {isBudgetExhausted(remainingBudget) && (
              <Typography textAlign="center" color="error" role="status">
                No budget left
              </Typography>
            )}
            <ContributeForm
              address={address}
              endTime={state.endTime}
              minimumContribution={state.minimumContribution}
              highestBid={state.highestBid}
              isLeader={isHighestBidder}
              noBudget={isBudgetExhausted(remainingBudget)}
              remainingBudget={remainingBudget}
              onSuccessfulBid={handleSuccessfulBid}
              onBidConfirmed={handleBidConfirmed}
              userBid={state.userBid}
            />
          </div>
        )}
        {lotteryCard}
        {!isAuctionActive && isWinner && (
          <div className={showPageStyles.contributeForm}>
            <div className={showPageStyles.centered}>
              <img alt="Auction winner medal" width="80px" src={picSrc} />
              <div className={showPageStyles.winnerTitle}>Congrats!</div>
              <div className={showPageStyles.winnerLabel}>
                {state.closed
                  ? "You won the auction and have now access to the data"
                  : "You won the auction. Your data will be available once the auction is finalized."}
              </div>
              <Button
                variant="contained"
                className={showPageStyles.viewDataButton}
                onClick={() => dispatch({ type: "TOGGLE_BIDDING_DIALOG" })}
              >
                View Data
              </Button>
            </div>
            <Dialog
              open={state.displayBiddingDialog}
              onClose={() => dispatch({ type: "TOGGLE_BIDDING_DIALOG" })}
              fullWidth
              maxWidth="sm"
              aria-labelledby="acquired-data-title"
            >
              <DialogTitle id="acquired-data-title">Data acquired</DialogTitle>
              <DialogContent>
                <InfoItem label="Title" value={auctionText.title} />
                {auctionText.description ? (
                  <InfoItem label="Description" value={<span style={{ whiteSpace: "pre-line" }}>{auctionText.description}</span>} />
                ) : null}
                {winnerData.status === "error" && !state.dataForSell ? (
                  <div role="alert">
                    <Typography color="error">{winnerData.error}</Typography>
                    <Button
                      variant="contained"
                      style={{ ...buttonStyle, marginTop: "0.7rem" }}
                      onClick={retryWinnerData}
                    >
                      Try again
                    </Button>
                  </div>
                ) : !state.closed || !state.dataForSell ? (
                  <Typography role="status">Preparing your data...</Typography>
                ) : (
                  <pre
                    style={{
                      margin: "8px 0 0",
                      whiteSpace: "pre-wrap",
                      wordBreak: "break-all",
                      fontFamily: "inherit",
                    }}
                  >
                    {state.dataForSell}
                  </pre>
                )}
              </DialogContent>
              <DialogActions>
                <Button onClick={() => dispatch({ type: "TOGGLE_BIDDING_DIALOG" })}>
                  Close
                </Button>
              </DialogActions>
            </Dialog>
          </div>
        )}
        {!isAuctionActive && !isManager && !hasUserBid && !isWinner && (
          <div className={showPageStyles.contributeForm}>
            <Typography variant="h6" textAlign="center" role="status">
              {state.cancelled
                ? "This auction was cancelled."
                : state.closed
                ? "This auction has ended."
                : "This auction has ended and is awaiting finalization."}
            </Typography>
          </div>
        )}
        {!isAuctionActive && !isManager && hasUserBid && !isWinner && (
          <div className={showPageStyles.contributeForm}>
            <Typography
              variant="h6"
              textAlign="center"
              sx={{ marginBottom: "1rem" }}
            >
              {state.cancelled
                ? state.refundsProcessed
                  ? "This auction was cancelled. Your bid has been refunded."
                  : "This auction was cancelled. Press Claim refund now to get your bid back."
                : state.refundsProcessed
                ? "You did not win the auction. Your bid has been refunded."
                : state.closed
                  ? autoRefund.status === "pending"
                    ? "You did not win the auction. Claiming your refund..."
                    : state.userBid > 0
                      ? "You did not win the auction. Your bid can be refunded. Press Claim refund now."
                      : "You did not win the auction."
                  : "You did not win the auction. Awaiting auction finalization."}
            </Typography>
            {autoRefund.status === "done" && state.refundsProcessed && (
              <Typography textAlign="center" role="status">Refund claimed</Typography>
            )}
            {autoRefund.status === "error" && !state.refundsProcessed && (
              <Typography textAlign="center" color="error" role="alert">
                {autoRefund.error}
              </Typography>
            )}
            {state.closed && !state.refundsProcessed && state.userBid > 0 && (
              <Button
                variant="contained"
                style={{ ...buttonStyle, marginTop: "1rem", width: "18rem" }}
                onClick={claimRefund}
              >
                Claim refund now
              </Button>
            )}
          </div>
        )}
        </div>
      </div>
      {isManager && (
        <Dialog
          fullWidth
          open={state.dialogOpen}
          onClose={() => dispatch({ type: "TOGGLE_DIALOG" })}
        >
          <DialogTitle>
            <Box
              display="flex"
              justifyContent="flex-start"
              flexDirection="row-reverse"
              alignItems="center"
              gap="140px"
            >
              <Button onClick={() => dispatch({ type: "TOGGLE_DIALOG" })}>
                <CloseIcon
                  sx={{
                    color: "black",
                    background: "#9090D0",
                    borderRadius: "20px",
                    padding: "4px",
                  }}
                />
              </Button>
              <p className={showPageStyles.title}>Bidding History</p>
            </Box>
            <p className={showPageStyles.subTitle}>Auction # {showAddress(address)}</p>
            <p className={showPageStyles.subTitle}>
              Highest bid: {state.highestBid}
            </p>
            <p
              className={showPageStyles.subTitle}
              style={{ wordBreak: "break-all" }}
            >
              Highest bidder: {state.highestBidder ? bidderLabel(state.highestBidder) : "None"}
            </p>
            <div style={{ display: "flex", justifyContent: "center" }}>
              <Button
                style={{ ...buttonStyle, width: "15rem" }}
                onClick={handleExport}
              >
                Export Transactions
              </Button>
            </div>
          </DialogTitle>
          <DialogContent>
            <DialogContentText>
              {state.transactions.length ? (
                <TableContainer
                  component={Paper}
                  className={showPageStyles.bidHistoryTable}
                >
                  <Table sx={{ minWidth: 650 }} aria-label="bids">
                    <TableHead>
                      <TableRow>
                        <TableCell className={showPageStyles.headerCell}>
                          Bidder Identifier
                        </TableCell>
                        <TableCell
                          className={showPageStyles.headerCell}
                          align="center"
                        >
                          Tx Amount
                        </TableCell>
                        <TableCell
                          className={showPageStyles.headerCell}
                          align="center"
                        >
                          Cumulative Bid
                        </TableCell>
                        <TableCell
                          className={showPageStyles.headerCell}
                          align="center"
                        >
                          Contract Status
                        </TableCell>
                        <TableCell
                          className={showPageStyles.headerCell}
                          align="center"
                        >
                          Bid Time
                        </TableCell>
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {state.transactions.map((row, index) => (
                        <TableRow
                          key={index}
                          sx={
                            row.isHighestBid
                              ? { backgroundColor: "#E8F5E9" }
                              : undefined
                          }
                        >
                          <TableCell align="center">{bidderLabel(row.bidder)}</TableCell>
                          <TableCell align="center">
                            {row.transactionAmount}
                          </TableCell>
                          <TableCell align="center">{row.bid}</TableCell>
                          <TableCell align="center">
                            {row.isHighestBid ? "Highest bid" : ""}
                          </TableCell>
                          <TableCell align="center">{row.time}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </TableContainer>
              ) : (
                <span>No one contributed to this auction!</span>
              )}
            </DialogContentText>
          </DialogContent>
        </Dialog>
      )}
    </Layout>
  );
}

// Keyed by address so every per-auction state (finalize, refund, winner data, reducer) is
// discarded when the route moves to another auction.
function ShowAuctionPage() {
  const { address } = useParams();
  return <AuctionPageContent key={address} />;
}

export default ShowAuctionPage;
