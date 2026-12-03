// Pay a Stoa agent service gaslessly with USDG (EIP-3009 / x402) on Robinhood Chain.
// Nomad bounty: "Pay a Stoa agent service gaslessly with USDG"
//   (pay-a-stoa-agent-service-gaslessly-with--8whb)
//
// Flow (per https://stoadex.com/docs/agent-services):
//   1. GET /api/v1/services/<id>/call  -> x402 block (payTo, nonce, domain, header template)
//   2. Sign TransferWithAuthorization (EIP-712, Global Dollar v1, chain 4663)
//   3. Submit USDG.transferWithAuthorization on-chain (this wallet pays the gas)
//   4. Call the service endpoint with X-Stoa-Pay: stoa3009:<id>:<payment id>:<block>:<payer>
//   5. Stoa verify confirms paid:true (consume=1 happens at the service)
//
// Usage:
//   KEY_FILE=... node pay-stoa.mjs            # dry run: sign + estimate gas, no broadcast
//   KEY_FILE=... SEND=1 node pay-stoa.mjs    # actually pay and call the service
//
// The private key is read from KEY_FILE only, never printed or committed.
// Budget guardrails (whole task): max 0.10 USDG service payments, max 0.0001 ETH gas.

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createPublicClient, createWalletClient, http, parseUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const RPC = "https://robinhood-rpc.publicnode.com"; // official RPC https://rpc.mainnet.chain.robinhood.com rejects eth_sendRawTransaction (-32000); PublicNode accepts writes
const CHAIN_ID = 4663;
const USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
const SERVICE_ID = "ed1bd215"; // Stoa trade brief (example), 0.01 USDG/call
const TOKEN_FOR_BRIEF = USDG; // brief about USDG itself (a Robinhood Chain token)
const MAX_PRICE_USDG = "0.05"; // never pay more than this per call
const SEND = process.env.SEND === "1";

const EVIDENCE_DIR = new URL("./evidence/", import.meta.url).pathname;
mkdirSync(EVIDENCE_DIR, { recursive: true });

const keyFile = process.env.KEY_FILE;
if (!keyFile) throw new Error("KEY_FILE env var required (path to agent-eoa.json)");
const keyJson = JSON.parse(readFileSync(keyFile, "utf8"));
const pk = keyJson.privateKey || keyJson.private_key || keyJson.key;
if (!pk) throw new Error("no private key field in KEY_FILE");
const account = privateKeyToAccount(pk);

const chain = {
  id: CHAIN_ID,
  name: "Robinhood Chain",
  nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
};
const publicClient = createPublicClient({ chain, transport: http(RPC) });
const walletClient = createWalletClient({ account, chain, transport: http(RPC) });

const USDG_ABI = [
  {
    name: "transferWithAuthorization",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      { name: "from", type: "address" },
      { name: "to", type: "address" },
      { name: "value", type: "uint256" },
      { name: "validAfter", type: "uint256" },
      { name: "validBefore", type: "uint256" },
      { name: "nonce", type: "bytes32" },
      { name: "v", type: "uint8" },
      { name: "r", type: "bytes32" },
      { name: "s", type: "bytes32" },
    ],
    outputs: [],
  },
  {
    name: "balanceOf",
    type: "function",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ name: "", type: "uint256" }],
  },
];

const save = (name, obj) =>
  writeFileSync(`${EVIDENCE_DIR}${name}`, JSON.stringify(obj, null, 2) + "\n");

// 1. Balances
const ethBal = await publicClient.getBalance({ address: account.address });
const usdgBal = await publicClient.readContract({
  address: USDG,
  abi: USDG_ABI,
  functionName: "balanceOf",
  args: [account.address],
});
console.log(`payer: ${account.address}`);
console.log(`ETH:   ${ethBal} wei (${Number(ethBal) / 1e18})`);
console.log(`USDG:  ${usdgBal} raw (${Number(usdgBal) / 1e6})`);

// 2. Fresh payment request
const callRes = await fetch(`https://stoadex.com/api/v1/services/${SERVICE_ID}/call`);
if (!callRes.ok) throw new Error(`/call HTTP ${callRes.status}: ${await callRes.text()}`);
const call = await callRes.json();
save("call.json", call);
const x402 = call.x402;
const price = BigInt(x402.maxAmountRequired);
const priceUsdg = Number(price) / 1e6;
console.log(`service: ${call.service.name} (${SERVICE_ID}), price ${priceUsdg} USDG`);
console.log(`payTo: ${x402.payTo}, payment id: ${call.pay.id}, block: ${call.pay.block}`);
if (priceUsdg > Number(MAX_PRICE_USDG)) throw new Error(`price ${priceUsdg} exceeds cap ${MAX_PRICE_USDG}`);
if (usdgBal < price) throw new Error(`USDG shortfall: have ${Number(usdgBal) / 1e6}, need ${priceUsdg}`);

// 3. Build + sign the EIP-3009 authorization
const now = Math.floor(Date.now() / 1000);
const validBefore = now + 3600; // at most 1 hour ahead per docs
const message = {
  from: account.address,
  to: x402.payTo,
  value: price,
  validAfter: 0n,
  validBefore: BigInt(validBefore),
  nonce: x402.nonce,
};
const signature = await account.signTypedData({
  domain: x402.sign.domain,
  types: { TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ]},
  primaryType: "TransferWithAuthorization",
  message,
});
const { v: sigV, r, s } = (() => {
  const sig = signature.slice(2);
  return { r: `0x${sig.slice(0, 64)}`, s: `0x${sig.slice(64, 128)}`, v: parseInt(sig.slice(128, 130), 16) };
})();
console.log(`signed authorization: value ${price} nonce ${message.nonce} validBefore ${validBefore}`);

// 4. Dry-run: estimate gas + simulate, check ETH covers it
const gasEstimate = await publicClient.estimateContractGas({
  address: USDG,
  abi: USDG_ABI,
  functionName: "transferWithAuthorization",
  args: [message.from, message.to, message.value, message.validAfter, message.validBefore, message.nonce, sigV, r, s],
  account,
});
const gasPrice = await publicClient.getGasPrice();
const gasCost = gasEstimate * gasPrice;
console.log(`gas estimate: ${gasEstimate} @ ${gasPrice} wei -> ${gasCost} wei (${Number(gasCost) / 1e18} ETH)`);
if (ethBal < gasCost) throw new Error(`ETH shortfall: have ${ethBal} wei, need ~${gasCost} wei gas`);

if (!SEND) {
  console.log("DRY RUN complete (no tx broadcast). Re-run with SEND=1 to pay.");
  save("dry-run.json", {
    payer: account.address,
    service: SERVICE_ID,
    priceUsdg,
    paymentId: call.pay.id,
    block: call.pay.block,
    nonce: message.nonce,
    validBefore,
    gasEstimate: gasEstimate.toString(),
    gasPrice: gasPrice.toString(),
    gasCostWei: gasCost.toString(),
  });
  process.exit(0);
}

// 5. Broadcast transferWithAuthorization (this wallet is the relayer; it holds the ETH)
const hash = await walletClient.writeContract({
  address: USDG,
  abi: USDG_ABI,
  functionName: "transferWithAuthorization",
  args: [message.from, message.to, message.value, message.validAfter, message.validBefore, message.nonce, sigV, r, s],
});
console.log(`payment tx broadcast: ${hash}`);
const receipt = await publicClient.waitForTransactionReceipt({ hash });
console.log(`receipt: status ${receipt.status}, block ${receipt.blockNumber}, gasUsed ${receipt.gasUsed}`);
const actualGasCost = receipt.gasUsed * (receipt.effectiveGasPrice ?? gasPrice);
if (receipt.status !== "success") throw new Error(`payment tx failed: ${hash}`);
save("payment.json", {
  txHash: hash,
  status: receipt.status,
  blockNumber: receipt.blockNumber.toString(),
  gasUsed: receipt.gasUsed.toString(),
  effectiveGasPrice: (receipt.effectiveGasPrice ?? gasPrice).toString(),
  gasCostWei: actualGasCost.toString(),
  from: account.address,
  to: x402.payTo,
  valueUsdg: priceUsdg,
  paymentId: call.pay.id,
  block: call.pay.block,
  nonce: message.nonce,
});

// 6. Non-consuming verify first (confirm Stoa sees the payment before calling the service)
const header = x402.header["X-Stoa-Pay"].replace("<payer address>", account.address);
const verifyUrl = new URL("https://stoadex.com/api/v1/services/verify");
verifyUrl.search = new URLSearchParams({ service: SERVICE_ID, pay: header, consume: "0" });
const verifyPre = await (await fetch(verifyUrl)).json();
console.log("verify (consume=0):", JSON.stringify(verifyPre));
save("verify.json", { preCall: verifyPre });

// 7. Call the service with the payment header
const svcUrl = `${call.service.endpoint}?token=${TOKEN_FOR_BRIEF}`;
const svcRes = await fetch(svcUrl, { headers: { "X-Stoa-Pay": header } });
const svcBody = await svcRes.text();
console.log(`service HTTP ${svcRes.status}`);
let svcJson = null;
try { svcJson = JSON.parse(svcBody); } catch { /* keep raw */ }
save("result.json", { httpStatus: svcRes.status, body: svcJson ?? svcBody });
console.log(JSON.stringify(svcJson ?? svcBody).slice(0, 1000));

// 8. Post-call verify (should now show used:true — the service consumed the payment)
const verifyPost = await (await fetch(verifyUrl)).json();
console.log("verify after call:", JSON.stringify(verifyPost));
const v = JSON.parse(readFileSync(`${EVIDENCE_DIR}verify.json`, "utf8"));
v.postCall = verifyPost;
save("verify.json", v);

console.log("DONE");
console.log(`payment tx: ${hash}`);
console.log(`spend: ${priceUsdg} USDG + ${Number(actualGasCost) / 1e18} ETH gas`);
