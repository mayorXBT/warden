import {
  Asset,
  BASE_FEE,
  Horizon,
  Keypair,
  Operation,
  TransactionBuilder,
} from "@stellar/stellar-sdk";

const horizonUrl =
  process.env.STELLAR_HORIZON_URL ?? "https://horizon-testnet.stellar.org";
const networkPassphrase =
  process.env.STELLAR_NETWORK_PASSPHRASE ??
  "Test SDF Network ; September 2015";
const assetCode = process.env.TEST_ASSET_CODE ?? "WUSDC";
const issuerSecret = process.env.ISSUER_SECRET;
const adminSecret = process.env.ADMIN_SECRET;
const attackerSecret = process.env.ATTACKER_SECRET;

if (!issuerSecret || !adminSecret || !attackerSecret) {
  console.error("Missing ISSUER_SECRET, ADMIN_SECRET, or ATTACKER_SECRET");
  process.exit(1);
}

const server = new Horizon.Server(horizonUrl);
const issuer = Keypair.fromSecret(issuerSecret);
const admin = Keypair.fromSecret(adminSecret);
const attacker = Keypair.fromSecret(attackerSecret);
const asset = new Asset(assetCode, issuer.publicKey());

async function ensureTrustAndFund(target, amount) {
  const account = await server.loadAccount(target.publicKey());
  const hasLine = account.balances.some(
    (b) => b.asset_code === assetCode && b.asset_issuer === issuer.publicKey()
  );

  if (!hasLine) {
    console.log(`[fund-asset] Adding ${assetCode} trustline for ${target.publicKey()}...`);
    const trustTx = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase,
    })
      .addOperation(Operation.changeTrust({ asset }))
      .setTimeout(60)
      .build();
    trustTx.sign(target);
    await server.submitTransaction(trustTx);
  }

  const issuerAccount = await server.loadAccount(issuer.publicKey());
  console.log(`[fund-asset] Sending ${amount} ${assetCode} to ${target.publicKey()}...`);
  const payTx = new TransactionBuilder(issuerAccount, {
    fee: BASE_FEE,
    networkPassphrase,
  })
    .addOperation(
      Operation.payment({
        destination: target.publicKey(),
        asset,
        amount,
      })
    )
    .setTimeout(60)
    .build();
  payTx.sign(issuer);
  const res = await server.submitTransaction(payTx);
  console.log(`[fund-asset] Sent ${amount} ${assetCode} (tx=${res.hash})`);
}

async function main() {
  await ensureTrustAndFund(admin, "10000");
  await ensureTrustAndFund(attacker, "10000");
  console.log(`[fund-asset] Done. Asset ${assetCode}:${issuer.publicKey()}`);
}

main().catch((err) => {
  console.error("[fund-asset] Error:", err.response?.data?.extras ?? err.message);
  process.exit(1);
});
