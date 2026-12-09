import React, { useState } from "react";
import { Button } from "@mui/material";

export const HOW_IT_WORKS_KEY = "auctions.howItWorks.dismissed";

const readDismissed = () => {
  try {
    return window.localStorage.getItem(HOW_IT_WORKS_KEY) === "1";
  } catch (_error) {
    return false; // storage blocked: just show the box
  }
};

const STEPS = [
  "Pick an auction marked OPEN.",
  "Read what data is offered.",
  "Place a bid within your virtual budget.",
  "When the auction closes, you can see who won.",
];

// Short first-visit guide at the top of the auctions list. Dismissal is remembered on this device.
export default function HowItWorks() {
  const [dismissed, setDismissed] = useState(readDismissed);
  if (dismissed) return null;

  const dismiss = () => {
    try {
      window.localStorage.setItem(HOW_IT_WORKS_KEY, "1");
    } catch (_error) {
      // not remembered, but still closed for this visit
    }
    setDismissed(true);
  };

  return (
    <section
      aria-labelledby="how-it-works-title"
      data-testid="how-it-works"
      style={{
        margin: "0 0 1rem",
        padding: "0.9rem 1.1rem",
        border: "1px solid rgba(16, 48, 144, 0.2)",
        borderRadius: 12,
        background: "#EEF2FF",
        color: "#0D0D4E",
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
        <strong id="how-it-works-title">How it works</strong>
        <Button size="small" onClick={dismiss} aria-label="Dismiss how it works">Got it</Button>
      </div>
      <ol style={{ margin: "0.4rem 0 0", paddingLeft: "1.25rem", lineHeight: 1.6 }}>
        {STEPS.map((step) => <li key={step}>{step}</li>)}
      </ol>
    </section>
  );
}
