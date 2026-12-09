// Reads from the chain fail now and then (an RPC node behind, a freshly created auction that is not readable yet).
// One failure must not become an error screen, so a read is retried a few times with a short backoff first.
// `retrySettings` is shared and mutable only so tests can shorten the waits.
export const retrySettings = { attempts: 4, delaysMs: [500, 1000, 2000] };

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const retryWithBackoff = async (task, {
  attempts = retrySettings.attempts,
  delaysMs = retrySettings.delaysMs,
  sleep = wait,
  shouldStop = () => false,
} = {}) => {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await task(attempt);
    } catch (error) {
      lastError = error;
      if (attempt === attempts || shouldStop() || error?.permanent) break; // permanent: waiting will not help
      await sleep(delaysMs[Math.min(attempt - 1, delaysMs.length - 1)] ?? 0);
      if (shouldStop()) break;
    }
  }
  throw lastError;
};

// Pure state transitions of the auction page. Any successful read clears a previous error, and a new
// attempt ("Try again") clears it too, so a stale error can never hide data that did load.
export const auctionPageReducer = (state, action) => {
  switch (action.type) {
    case "SET_AUCTION_DATA":
      return { ...state, ...action.payload, loading: false, error: null, warning: null };
    case "SET_LOADING":
      return { ...state, loading: true, error: null, warning: null };
    case "SET_ERROR":
      return { ...state, error: action.payload, loading: false };
    // A refresh failed while the page already shows data: keep the data, flag the problem.
    case "SET_WARNING":
      return { ...state, warning: action.payload };
    case "TOGGLE_DIALOG":
      return { ...state, dialogOpen: !state.dialogOpen };
    case "TOGGLE_BIDDING_DIALOG":
      return { ...state, displayBiddingDialog: !state.displayBiddingDialog };
    default:
      return state;
  }
};
