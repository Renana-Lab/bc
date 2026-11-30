import { Wallet } from "ethers";
import { buildOwnershipMessage, createOwnershipProof, parseProofInput, proofFileName, resolveExperimentId, verifyOwnershipProof } from "./ownershipProof.mjs";

const participant = new Wallet(`0x${"11".repeat(32)}`); // fixed test keys (createRandom trips over jsdom Buffers)
const other = new Wallet(`0x${"22".repeat(32)}`);
const sign = (wallet) => (message) => wallet.signMessage(message);

describe("ownership proof", () => {
  test("the fixed EIP-191 message names the checksummed wallet and the experiment", () => {
    expect(buildOwnershipMessage(participant.address.toLowerCase(), "Exp_1"))
      .toBe(`Renana Lab auction experiment - I own wallet ${participant.address} - Exp_1`);
    expect(resolveExperimentId("Exp_1", {})).toBe("Exp_1");
    expect(resolveExperimentId("", { REACT_APP_EXPERIMENT_ID: "Lab2026" })).toBe("Lab2026");
    expect(resolveExperimentId("", {})).toBe("default");
    // an invalid env value (too long, spaces, line breaks) is ignored instead of producing unverifiable proofs
    for (const bad of ["x".repeat(65), "two words", "a\nb"]) expect(resolveExperimentId("", { REACT_APP_EXPERIMENT_ID: bad })).toBe("default");
    expect(buildOwnershipMessage(participant.address, "a\nb")).toMatch(/ - default$/);
  });

  test("sign and verify round trip: match against the winning address", async () => {
    const proof = await createOwnershipProof({ signMessage: sign(participant), address: participant.address, experimentId: "Exp_1" });
    expect(Object.keys(proof).sort()).toEqual(["address", "message", "signature"]);
    expect(JSON.stringify(proof)).not.toContain(participant.privateKey.slice(2));
    const parsed = parseProofInput({ json: JSON.stringify(proof) });
    expect(verifyOwnershipProof({ proof: parsed, winningAddress: participant.address.toLowerCase() }))
      .toMatchObject({ match: true, recovered: participant.address, experimentId: "Exp_1" });
  });

  test("address + signature typed in by hand (message rebuilt from the experiment id)", async () => {
    const proof = await createOwnershipProof({ signMessage: sign(participant), address: participant.address, experimentId: "Exp_1" });
    const typed = parseProofInput({ address: proof.address, signature: proof.signature, experimentId: "Exp_1" });
    expect(verifyOwnershipProof({ proof: typed, winningAddress: participant.address }).match).toBe(true);
    const wrongExp = parseProofInput({ address: proof.address, signature: proof.signature, experimentId: "Exp_2" });
    expect(verifyOwnershipProof({ proof: wrongExp, winningAddress: participant.address }).match).toBe(false);
  });

  test("an expected experiment id refuses a proof signed for another experiment", async () => {
    const proof = await createOwnershipProof({ signMessage: sign(participant), address: participant.address, experimentId: "Pilot" });
    expect(verifyOwnershipProof({ proof, winningAddress: participant.address, expectedExperimentId: "Exp_1" }))
      .toMatchObject({ match: false, reason: expect.stringMatching(/"Pilot", not "Exp_1"/) });
    expect(verifyOwnershipProof({ proof, winningAddress: participant.address, expectedExperimentId: "Pilot" }).match).toBe(true);
  });

  test("typed-in proof with the wrong experiment id explains the mismatch instead of hinting at forgery", async () => {
    const proof = await createOwnershipProof({ signMessage: sign(participant), address: participant.address, experimentId: "Exp_1" });
    const result = verifyOwnershipProof({ proof: parseProofInput({ address: proof.address, signature: proof.signature }), winningAddress: participant.address });
    expect(result.match).toBe(false);
    expect(result.reason).toMatch(/does not verify for experiment id "default"/);
  });

  test("rejects a proof checked against a different winning address", async () => {
    const proof = await createOwnershipProof({ signMessage: sign(participant), address: participant.address, experimentId: "Exp_1" });
    const result = verifyOwnershipProof({ proof, winningAddress: other.address });
    expect(result).toMatchObject({ match: false, recovered: participant.address });
    expect(result.reason).toMatch(/different wallet/);
  });

  test("rejects a signature made by another wallet over a message naming the winner", async () => {
    const forged = { address: participant.address, message: buildOwnershipMessage(participant.address, "Exp_1") };
    forged.signature = await other.signMessage(forged.message);
    expect(verifyOwnershipProof({ proof: forged, winningAddress: participant.address }).match).toBe(false);
  });

  test("rejects a file whose address field does not match the signer", async () => {
    const proof = await createOwnershipProof({ signMessage: sign(participant), address: participant.address, experimentId: "Exp_1" });
    expect(verifyOwnershipProof({ proof: { ...proof, address: other.address }, winningAddress: participant.address }).match).toBe(false);
  });

  test("rejects other messages, malformed signatures and bad input", async () => {
    const message = "hello";
    expect(verifyOwnershipProof({ proof: { message, signature: await participant.signMessage(message) }, winningAddress: participant.address }).match).toBe(false);
    const proof = await createOwnershipProof({ signMessage: sign(participant), address: participant.address, experimentId: "Exp_1" });
    expect(verifyOwnershipProof({ proof: { ...proof, signature: "0x1234" }, winningAddress: participant.address }).reason).toMatch(/malformed/);
    expect(verifyOwnershipProof({ proof, winningAddress: "0xnope" }).match).toBe(false);
    expect(() => parseProofInput({ json: "{not json" })).toThrow(/valid JSON/);
    expect(() => parseProofInput({ json: "{}" })).toThrow(/message and a signature/);
    expect(() => parseProofInput({ address: "0x12", signature: "0xab" })).toThrow(/address/);
  });

  test("file name is short and derived from the address", () => {
    expect(proofFileName(participant.address)).toBe(`wallet-proof-${participant.address.slice(2, 10).toLowerCase()}.json`);
  });
});
