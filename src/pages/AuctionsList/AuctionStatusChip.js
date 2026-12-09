import React from "react";
import styles from "./auctions.module.scss";

// What a participant needs to know at a glance: can I still bid?
//   open      bidding is possible
//   ended     bidding is over, the result is not finalized yet
//   closed    bidding is over and the auction is finalized
//   cancelled the admin cancelled it
export const getAuctionStatus = ({ cancelled = false, endTime, now, closed = false }) => {
  if (cancelled) return "cancelled";
  if (Number(endTime) > Number(now)) return "open";
  return closed ? "closed" : "ended";
};

const STATUS_COPY = {
  open: { label: "OPEN", hint: "Bidding is open" },
  ended: { label: "ENDED", hint: "Bidding is over; the result is being finalized" },
  closed: { label: "CLOSED", hint: "Bidding is over" },
  cancelled: { label: "CANCELLED", hint: "This auction was cancelled" },
};

export default function AuctionStatusChip({ status }) {
  const copy = STATUS_COPY[status] || STATUS_COPY.closed;
  return (
    <span
      className={`${styles.statusChip} ${styles[`statusChip_${status}`] || ""}`}
      data-testid="auction-status-chip"
      data-status={status}
      title={copy.hint}
    >
      {copy.label}
    </span>
  );
}

// Card text: bold title, then the description clamped to two lines (full text is on the auction page).
export function AuctionExcerpt({ title, description }) {
  return (
    <span className={styles.excerpt}>
      <strong className={styles.excerptTitle}>{title}</strong>
      {description ? (
        <span className={styles.excerptBody} data-testid="auction-excerpt" title={description}>
          {description}
        </span>
      ) : null}
    </span>
  );
}
