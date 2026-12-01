import React from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { verifyMessage, Wallet } from "ethers";
import PrizeBanner from "./PrizeBanner";
import { fetchPrize, PRIZE_UNKNOWN, prizeClaimMessage, submitPrizeClaim } from "./prizeClient.mjs";

const FAUCET = "https://faucet.example";
const winner = new Wallet(`0x${"11".repeat(32)}`);
const other = new Wallet(`0x${"22".repeat(32)}`);
const reply = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });
const published = { published: true, drawId: "draw-1", winnerAddress: winner.address };

// A fake faucet: GET /prize answers `prize`; POST /prize/claim checks the signer like the server does.
const makeFetch = ({ prize = published, prizeStatus = 200, claimStatus } = {}) => {
  const claims = [];
  const fetchImpl = jest.fn(async (url, init) => {
    if (url.endsWith("/prize")) return reply(prizeStatus, prizeStatus === 200 ? prize : { error: "not_found" });
    const body = JSON.parse(init.body);
    claims.push(body);
    if (claimStatus) return reply(claimStatus, { error: claimStatus === 409 ? "already_claimed" : "not_winner" });
    const signer = verifyMessage(prizeClaimMessage(prize.drawId, prize.winnerAddress, body.name, body.contact), body.signature);
    return signer === prize.winnerAddress ? reply(200, { status: "claimed", claimedAt: 1 }) : reply(403, { error: "not_winner" });
  });
  return { fetchImpl, claims };
};

const renderBanner = (wallet, fetchImpl) => render(<PrizeBanner wallet={wallet} address={wallet.address} faucetUrl={FAUCET} fetchImpl={fetchImpl} />);
beforeEach(() => window.localStorage.clear());

describe("prize client", () => {
  const instant = { sleep: async () => {} };
  test("an old faucet (404) or a malformed answer count as not published", async () => {
    expect((await fetchPrize({ faucetUrl: FAUCET, fetchImpl: async () => reply(404, { error: "not_found" }) })).published).toBe(false);
    expect((await fetchPrize({ faucetUrl: FAUCET, fetchImpl: async () => reply(200, { published: true, drawId: "d", winnerAddress: "0x12" }) })).published).toBe(false);
    expect(await fetchPrize({ faucetUrl: FAUCET, fetchImpl: async () => reply(200, published) })).toEqual(published);
  });
  test("429 (Lambda concurrency limit), network errors and 5xx are unknown, never 'not published'", async () => {
    const throttled = jest.fn(async () => reply(429, null));
    expect(await fetchPrize({ faucetUrl: FAUCET, fetchImpl: throttled, retry: instant })).toEqual(PRIZE_UNKNOWN);
    expect(throttled).toHaveBeenCalledTimes(5);
    expect(await fetchPrize({ faucetUrl: FAUCET, fetchImpl: async () => { throw new TypeError("Failed to fetch"); }, retry: instant })).toEqual(PRIZE_UNKNOWN);
    expect(await fetchPrize({ faucetUrl: FAUCET, fetchImpl: async () => reply(500, { error: "internal" }), retry: instant })).toEqual(PRIZE_UNKNOWN);
  });
  test("429 then 200: retried with backoff and the published draw is returned", async () => {
    const answers = [reply(429, null), reply(429, null), reply(200, published)];
    const delays = [];
    const result = await fetchPrize({ faucetUrl: FAUCET, fetchImpl: async () => answers.shift(), retry: { sleep: async (ms) => { delays.push(ms); }, random: () => 0 } });
    expect(result).toEqual(published);
    expect(delays).toEqual([750, 2250]);
  });
  test("a claim signed by the wrong wallet is refused with a readable message", async () => {
    const { fetchImpl } = makeFetch();
    await expect(submitPrizeClaim({ faucetUrl: FAUCET, prize: published, name: "A", contact: "a@b.co", signMessage: (m) => other.signMessage(m), fetchImpl }))
      .rejects.toThrow(/not the winning wallet/);
  });
});

describe("participant prize banner", () => {
  test("a throttled page load (429, then 200) still shows the result, never 'not published'", async () => {
    const answers = [reply(429, null), reply(429, null), reply(200, published)];
    const fetchImpl = jest.fn(async () => answers.shift());
    render(<PrizeBanner wallet={other} address={other.address} faucetUrl={FAUCET} fetchImpl={fetchImpl} retry={{ sleep: async () => {} }} />);
    expect(await screen.findByText(/you did not win this time/)).toBeTruthy();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  test("still unknown after the retries: shows nothing, then checks again later", async () => {
    let throttle = true;
    const fetchImpl = jest.fn(async () => (throttle ? reply(429, null) : reply(200, published)));
    render(<PrizeBanner wallet={winner} address={winner.address} faucetUrl={FAUCET} fetchImpl={fetchImpl} retry={{ sleep: async () => {} }} recheckMs={20} />);
    await waitFor(() => expect(fetchImpl.mock.calls.length).toBeGreaterThanOrEqual(5));
    expect(screen.queryByTestId("prize-banner")).toBeNull();
    throttle = false;
    expect(await screen.findByText("You won!")).toBeTruthy();
  });

  test("draws nothing while the draw is not published (including a 404 from an older faucet)", async () => {
    const { fetchImpl } = makeFetch({ prizeStatus: 404 });
    renderBanner(winner, fetchImpl);
    await act(async () => {});
    expect(fetchImpl).toHaveBeenCalled();
    expect(screen.queryByTestId("prize-banner")).toBeNull();
  });

  test("no match: says the participant did not win, and can be dismissed for good", async () => {
    const { fetchImpl } = makeFetch();
    const view = renderBanner(other, fetchImpl);
    expect(await screen.findByText(/The draw is done, you did not win this time, thanks for taking part/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByTestId("prize-banner")).toBeNull();
    view.unmount();
    renderBanner(other, fetchImpl);
    await act(async () => {});
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId("prize-banner")).toBeNull();
  });

  test("an unsent winner form minimizes to a small button that reopens it with the typed values kept", async () => {
    const { fetchImpl, claims } = makeFetch();
    const view = renderBanner(winner, fetchImpl);
    await screen.findByText("You won!");
    expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull(); // a winner cannot lose the form by accident
    fireEvent.change(screen.getByTestId("prize-name"), { target: { value: "Dana" } });
    fireEvent.change(screen.getByTestId("prize-contact"), { target: { value: "dana@example.org" } });
    fireEvent.click(screen.getByRole("button", { name: "Minimize" }));
    expect(screen.queryByTestId("prize-banner")).toBeNull();
    const reopen = screen.getByTestId("prize-reopen");
    expect(reopen.textContent).toBe("You won! Claim prize");
    expect(document.activeElement).toBe(reopen);
    fireEvent.click(reopen);
    expect(screen.getByRole("region", { name: "Prize" })).toBe(document.activeElement);
    expect(screen.getByTestId("prize-name").value).toBe("Dana");
    expect(screen.getByTestId("prize-contact").value).toBe("dana@example.org");
    expect(screen.queryByTestId("prize-reopen")).toBeNull();
    expect(claims).toHaveLength(0);
    view.unmount();
    renderBanner(winner, fetchImpl); // a reload shows the full form again
    expect(await screen.findByText("You won!")).toBeTruthy();
  });

  test("minimize is disabled while the claim is being sent", async () => {
    let release;
    const { fetchImpl: base } = makeFetch();
    const fetchImpl = jest.fn((url, init) => (url.endsWith("/prize") ? base(url, init) : new Promise((resolve) => { release = () => resolve(base(url, init)); })));
    renderBanner(winner, fetchImpl);
    await screen.findByText("You won!");
    fireEvent.change(screen.getByTestId("prize-name"), { target: { value: "Dana" } });
    fireEvent.change(screen.getByTestId("prize-contact"), { target: { value: "dana@example.org" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(release).toBeDefined());
    expect(screen.getByRole("button", { name: "Minimize" }).disabled).toBe(true);
    release();
    expect(await screen.findByText("Thanks, we will contact you.")).toBeTruthy();
  });

  test("the claimed message can be dismissed for good", async () => {
    const { fetchImpl } = makeFetch();
    window.localStorage.setItem("data-market:prize-claimed", `draw-1:${winner.address.toLowerCase()}`);
    const view = renderBanner(winner, fetchImpl);
    await screen.findByText("Thanks, we will contact you.");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByTestId("prize-banner")).toBeNull();
    expect(window.localStorage.getItem("data-market:prize-dismissed")).toBe(`draw-1:${winner.address.toLowerCase()}`);
    view.unmount();
    // Control: with the flag cleared, a fresh mount does show the claimed message, so the check below waits on a loaded draw.
    window.localStorage.removeItem("data-market:prize-dismissed");
    const control = renderBanner(winner, fetchImpl);
    await screen.findByText("Thanks, we will contact you.");
    control.unmount();
    window.localStorage.setItem("data-market:prize-dismissed", `draw-1:${winner.address.toLowerCase()}`);
    renderBanner(winner, fetchImpl);
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(3));
    await act(async () => {});
    expect(screen.queryByTestId("prize-banner")).toBeNull();
  });

  test("a failed send stays visible on the minimized button and the error is kept on reopen", async () => {
    const { fetchImpl } = makeFetch({ claimStatus: 403 });
    renderBanner(winner, fetchImpl);
    await screen.findByText("You won!");
    fireEvent.change(screen.getByTestId("prize-name"), { target: { value: "Dana" } });
    fireEvent.change(screen.getByTestId("prize-contact"), { target: { value: "dana@example.org" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByRole("alert");
    fireEvent.click(screen.getByRole("button", { name: "Minimize" }));
    expect(screen.getByTestId("prize-reopen").textContent).toBe("You won! Claim prize (not sent yet)");
    fireEvent.click(screen.getByTestId("prize-reopen"));
    expect(screen.getByRole("alert").textContent).toMatch(/not the winning wallet/);
  });

  test("match: You won!, the form signs silently with the embedded wallet and posts the claim, then thanks", async () => {
    const { fetchImpl, claims } = makeFetch();
    const signMessage = jest.fn((message) => winner.signMessage(message));
    render(<PrizeBanner wallet={{ signMessage }} address={winner.address.toLowerCase()} faucetUrl={FAUCET} fetchImpl={fetchImpl} />);
    expect(await screen.findByText("You won!")).toBeTruthy();
    fireEvent.change(screen.getByTestId("prize-name"), { target: { value: " Dana " } });
    fireEvent.change(screen.getByTestId("prize-contact"), { target: { value: "dana@example.org" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByText("Thanks, we will contact you.")).toBeTruthy();
    expect(signMessage).toHaveBeenCalledWith(prizeClaimMessage("draw-1", winner.address, "Dana", "dana@example.org"));
    expect(claims).toHaveLength(1);
    expect(claims[0]).toMatchObject({ name: "Dana", contact: "dana@example.org" });
    expect(verifyMessage(prizeClaimMessage("draw-1", winner.address, "Dana", "dana@example.org"), claims[0].signature)).toBe(winner.address);
  });

  test("a claim the server already has shows the thanks message too", async () => {
    const { fetchImpl } = makeFetch({ claimStatus: 409 });
    renderBanner(winner, fetchImpl);
    await screen.findByText("You won!");
    fireEvent.change(screen.getByTestId("prize-name"), { target: { value: "Dana" } });
    fireEvent.change(screen.getByTestId("prize-contact"), { target: { value: "+972 50 123 4567" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByText("Thanks, we will contact you.")).toBeTruthy();
  });

  test("a refused claim shows the error and keeps the form", async () => {
    const { fetchImpl } = makeFetch({ claimStatus: 403 });
    renderBanner(winner, fetchImpl);
    await screen.findByText("You won!");
    fireEvent.change(screen.getByTestId("prize-name"), { target: { value: "Dana" } });
    fireEvent.change(screen.getByTestId("prize-contact"), { target: { value: "dana@example.org" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/not the winning wallet/);
    expect(screen.getByTestId("prize-name")).toBeTruthy();
  });
});
