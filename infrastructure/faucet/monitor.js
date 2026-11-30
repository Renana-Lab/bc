"use strict";
// Scheduled Lambda (every 5 minutes): publishes the faucet balance as a CloudWatch metric.
// The CloudWatch alarm in the stack fires when the balance is below the threshold OR when this
// metric stops arriving (TreatMissingData = breaching), so a broken monitor also alerts.
// It only needs the faucet's PUBLIC address (FAUCET_ADDRESS); it has no access to the key.
const { JsonRpcProvider, formatEther, isAddress } = require("ethers");

const publishBalance = async ({ balanceWei, putMetric, namespace = "BcFaucet" }) => {
  await putMetric({
    Namespace: namespace,
    MetricData: [{ MetricName: "FaucetBalance", Unit: "None", Value: Number(formatEther(balanceWei)) }],
  });
};

// Lowest native balance across the seller bot addresses (public, from SELLER_BOT_ADDRESSES). null when none are configured.
const publishSellerBalance = async ({ balancesWei, putMetric, namespace = "BcFaucet" }) => {
  if (!balancesWei.length) return;
  const lowest = balancesWei.reduce((min, value) => (value < min ? value : min));
  await putMetric({ Namespace: namespace, MetricData: [{ MetricName: "SellerBotMinBalance", Unit: "None", Value: Number(formatEther(lowest)) }] });
};

// SELLER_BOT_ADDRESSES entries that are valid addresses. An invalid entry is skipped (and counted in the log), so one typo
// cannot make every run throw and leave the faucet's own balance alarm without data.
const parseSellerAddresses = (value) => {
  const entries = String(value || "").split(",").map((entry) => entry.trim()).filter(Boolean);
  const valid = entries.filter((entry) => isAddress(entry));
  return { valid, invalid: entries.length - valid.length };
};

const handler = async () => {
  const provider = new JsonRpcProvider(process.env.RPC_URL, Number(process.env.CHAIN_ID), { staticNetwork: true, batchMaxCount: 1 });
  const { CloudWatchClient, PutMetricDataCommand } = require("@aws-sdk/client-cloudwatch");
  const cloudwatch = new CloudWatchClient({});
  const balanceWei = await provider.getBalance(process.env.FAUCET_ADDRESS);
  await publishBalance({ balanceWei, putMetric: (input) => cloudwatch.send(new PutMetricDataCommand(input)) });
  const { valid: sellerAddresses, invalid } = parseSellerAddresses(process.env.SELLER_BOT_ADDRESSES);
  if (invalid) console.log(JSON.stringify({ event: "seller_addresses_invalid", count: invalid }));
  if (sellerAddresses.length) {
    const balancesWei = await Promise.all(sellerAddresses.map((address) => provider.getBalance(address)));
    await publishSellerBalance({ balancesWei, putMetric: (input) => cloudwatch.send(new PutMetricDataCommand(input)) });
  }
  console.log(JSON.stringify({ event: "balance_published", sellerBots: sellerAddresses.length }));
};

module.exports = { handler, publishBalance, publishSellerBalance, parseSellerAddresses };
