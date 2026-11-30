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

const verifyManual = async ({ address, signature, experimentId = "" }, winner) => {
  render(<VerifyPrizeClaimCard />);
  fireEvent.click(screen.getByRole("button", { name: "Expand Verify prize claim" }));
  fireEvent.change(screen.getByTestId("manual-address"), { target: { value: address } });
  fireEvent.change(screen.getByTestId("manual-signature"), { target: { value: signature } });
  fireEvent.change(screen.getByTestId("manual-experiment"), { target: { value: experimentId } });
  fireEvent.change(screen.getByTestId("winning-address"), { target: { value: winner } });
  fireEvent.click(screen.getByRole("button", { name: "Verify" }));
  return (await screen.findByTestId("verify-result")).textContent;
};

describe("Verify prize claim card", () => {
  test("manual address + signature: Match with the right experiment id", async () => {
    const proof = await createOwnershipProof({ signMessage: (m) => participant.signMessage(m), address: participant.address, experimentId: "Exp_1" });
    expect(await verifyManual({ ...proof, experimentId: "Exp_1" }, participant.address)).toMatch(/^Match/);
  });
  test("manual path with the wrong experiment id says so", async () => {
    const proof = await createOwnershipProof({ signMessage: (m) => participant.signMessage(m), address: participant.address, experimentId: "Exp_1" });
    expect(await verifyManual({ ...proof, experimentId: "Exp_2" }, participant.address)).toMatch(/^No match.*experiment id "Exp_2"/);
  });
  test("an expected experiment id refuses a JSON proof from another experiment", async () => {
    const proof = await createOwnershipProof({ signMessage: (m) => participant.signMessage(m), address: participant.address, experimentId: "Pilot" });
    render(<VerifyPrizeClaimCard />);
    fireEvent.click(screen.getByRole("button", { name: "Expand Verify prize claim" }));
    fireEvent.change(screen.getByTestId("proof-json"), { target: { value: JSON.stringify(proof) } });
    fireEvent.change(screen.getByTestId("expected-experiment"), { target: { value: "Exp_1" } });
    fireEvent.change(screen.getByTestId("winning-address"), { target: { value: participant.address } });
    fireEvent.click(screen.getByRole("button", { name: "Verify" }));
    expect((await screen.findByTestId("verify-result")).textContent).toMatch(/^No match.*"Pilot", not "Exp_1"/);
  });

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
