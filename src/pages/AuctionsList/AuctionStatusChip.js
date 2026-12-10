import React from "react";
import IconButton from "@mui/material/IconButton";
import Tooltip from "@mui/material/Tooltip";
import InfoOutlinedIcon from "@mui/icons-material/InfoOutlined";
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

// The whole row is clickable. React bubbles events from the portalled tooltip too, so both stop here.
const stopRowClick = (event) => event.stopPropagation();

// Card text: bold title, plus an info icon that reveals the description (also shown on the auction page).
export function AuctionExcerpt({ title, description }) {
  return (
    <span className={styles.excerpt}>
      <strong className={styles.excerptTitle}>{title}</strong>
      {description ? (
        <Tooltip
          describeChild
          enterTouchDelay={0}
          leaveTouchDelay={4000}
          title={<span className={styles.excerptTooltip}>{description}</span>}
          slotProps={{ popper: { onClick: stopRowClick } }}
        >
          <IconButton size="small" color="inherit" aria-label="About this item" onClick={stopRowClick}>
            <InfoOutlinedIcon fontSize="small" />
          </IconButton>
        </Tooltip>
      ) : null}
    </span>
  );
}
