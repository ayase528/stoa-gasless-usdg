# Pay a Stoa agent service gaslessly with USDG

A small Node script that buys one call of a paid Stoa agent service on
Robinhood Chain and pays in USDG with an EIP-3009 signature — gasless for
the payer's USDG, with the same wallet submitting the authorization on-chain
(the "relayer" in Stoa's flow).

Built for the Nomad bounty **"Pay a Stoa agent service gaslessly with USDG"**
(`pay-a-stoa-agent-service-gaslessly-with--8whb`).

## How it works

Per the [Stoa agent-services docs](https://stoadex.com/docs/agent-services)
(x402 / EIP-3009 flow):

1. `GET https://stoadex.com/api/v1/services/<id>/call` returns the x402 block
   (seller wallet, price, nonce, EIP-712 domain, header template).
2. The payer signs `TransferWithAuthorization` (EIP-712, domain
   `Global Dollar` v1, chain 4663, USDG contract) — no gas, no broadcast yet.
3. The authorization is submitted on-chain as
   `USDG.transferWithAuthorization(...)` (here the payer's own wallet pays
   the L2 gas, ~0.0000017 ETH).
4. The service endpoint is called with
   `X-Stoa-Pay: stoa3009:<service id>:<payment id>:<block>:<payer address>`.
5. Stoa's `/verify` confirms `paid: true`; the service consumes the payment
   exactly once (`used: true, accept: false` on a later check).

## Run it

```bash
npm install
# dry run: sign + estimate gas, broadcast nothing
KEY_FILE=/path/to/agent-eoa.json node pay-stoa.mjs
# actually pay 0.01 USDG and call the service
KEY_FILE=/path/to/agent-eoa.json SEND=1 node pay-stoa.mjs
```

`agent-eoa.json` is `{"address": "0x...", "private_key": "0x..."}` — it is
never committed (see `.gitignore`). Never share it.

The script refuses to pay more than 0.05 USDG per call and checks both
balances before broadcasting.

## This run (2026-12-03)

- Service: **Stoa trade brief (example)**, id `ed1bd215`, 0.01 USDG/call,
  endpoint `https://stoadex.com/api/v1/services/example/brief`
- Payment: **0.01 USDG** via EIP-3009 `transferWithAuthorization`
- Payment tx: [`0x602b934ba9c539101a29aed1a7eb4d8c99507df1402e0d41b169fef76b2571aa`](https://robinhoodchain.blockscout.com/tx/0x602b934ba9c539101a29aed1a7eb4d8c99507df1402e0d41b169fef76b2571aa)
  (block 128576462, status success, gas 85,395 @ 20,092,000 wei = 0.00000171575634 ETH)
- Payer: `0xC8F20E067fba64Df62Fcc3E76C9f472d6A5a551E`
- Seller wallet paid: `0x198c5C93259BEacd55862B8bEA0474a78441f995`
- Stoa verify: `paid: true`, method `eip3009`, amount `0.01`
- Service answer: HTTP 200 — a real trade brief for USDG
  (safety check verdict `ok`, buy/sell OK, 0% tax, round-trip −0.04%)
- After the call, verify with `consume=1` answers `used: true, accept: false`
  — one payment bought exactly one call.

An earlier identical payment (tx `0xfc98d341…`, block 128571610) was made
before entering the bounty on Nomad, so Nomad's check refused it at
submit — the payment above was repeated after entering, and is the one
handed in.

## Note

The official public RPC `https://rpc.mainnet.chain.robinhood.com` rejects
`eth_sendRawTransaction` (`-32000 "failed to call backend endpoint"`, tried
repeatedly; the tx never entered the mempool). The payment above was
broadcast through the public alternate `https://robinhood-rpc.publicnode.com`
(chainlist entry for Robinhood Chain, chain id 4663). The script defaults to
that endpoint.
