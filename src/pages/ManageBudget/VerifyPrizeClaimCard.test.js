import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { Wallet } from "ethers";
import VerifyPrizeClaimCard from "./VerifyPrizeClaimCard";
import { createOwnershipProof } from "../../real_ethereum/wallets/ownershipProof.mjs";

const participant = new Wallet(`0x${"11".repeat(32)}`);
const other = new Wallet(`0x${"22".repeat(32)}`);

const verify = async (json, winner) => {
  render(<VerifyPrizeClaimCard />);
  fireEvent.click(screen.getByRole("button", { name: "Expand Verify prize claim" }));
  fireEvent.change(screen.getByTestId("proof-json"), { target: { value: json } });
  fireEvent.change(screen.getByTestId("winning-address"), { target: { value: winner } });
  fireEvent.click(screen.getByRole("button", { name: "Verify" }));
  return (await screen.findByTestId("verify-result")).textContent;
};

describe("Verify prize claim card", () => {
  test("shows Match for the participant's proof and the winning address", async () => {
    const proof = await createOwnershipProof({ signMessage: (m) => participant.signMessage(m), address: participant.address, experimentId: "Exp_1" });
    expect(await verify(JSON.stringify(proof), participant.address)).toMatch(/^Match/);
  });
  test("shows No match against a different winning address", async () => {
    const proof = await createOwnershipProof({ signMessage: (m) => participant.signMessage(m), address: participant.address, experimentId: "Exp_1" });
    const text = await verify(JSON.stringify(proof), other.address);
    expect(text).toMatch(/^No match/);
    expect(text).toContain(participant.address);
  });
  test("shows No match for unreadable input", async () => {
    expect(await verify("{oops", participant.address)).toMatch(/^No match.*valid JSON/);
  });
});
