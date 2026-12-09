import { memo } from "react";
import { useSharedClock } from "../../performance/sharedClock";
import { chainNowMs, getChainClockOffsetMs } from "../../real_ethereum/chainClock";

// After the end it reads "Ended" until the auction is finalized, then "Closed" (matches the status chip).
export const formatTimeLeft = (endTime, now = chainNowMs(), closed = false) => {
  if (!Number(endTime)) return "";

  const millisecondsLeft = Number(endTime) - now;
  if (millisecondsLeft <= 0) return closed ? "Closed" : "Ended";

  const totalSeconds = Math.max(0, Math.floor(millisecondsLeft / 1000));
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (value) => String(value).padStart(2, "0");

  return days > 0
    ? `${days}d ${pad(hours)}:${pad(minutes)}:${pad(seconds)}`
    : `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
};

export const formatLastUpdated = (updatedAt, now = Date.now()) => {
  if (!updatedAt) return "Waiting for first sync";

  const secondsAgo = Math.max(0, Math.floor((now - Number(updatedAt)) / 1000));
  if (secondsAgo < 5) return "Updated now";
  if (secondsAgo < 60) return `Updated ${secondsAgo}s ago`;
  return `Updated ${Math.floor(secondsAgo / 60)}m ago`;
};

export const AuctionCountdown = memo(function AuctionCountdown({ endTime, closed = false }) {
  const now = useSharedClock();
  // The shared clock ticks in device time; shift it onto chain time.
  return formatTimeLeft(endTime, now + getChainClockOffsetMs(), closed);
});

export const LastUpdatedLabel = memo(function LastUpdatedLabel({ updatedAt }) {
  const now = useSharedClock();
  return formatLastUpdated(updatedAt, now);
});
