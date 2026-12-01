import { Router } from "express";
import { body, param, query } from "express-validator";
import * as StellarSdk from "@stellar/stellar-sdk";
import { config } from "../config";
import { assertValidRequest, rejectUnknownBodyFields } from "../middleware/requestValidation";
import { GlobeWalletContract } from "../services/contracts/globeWallet";
import { jwtAuth } from "../middleware/jwtAuth";
import { ActorField, assertSignedXdrAccountMatch, requireAccountMatch } from "../middleware/requireAccountMatch";
import { baseAccountId } from "../services/transactionEnvelope";
import { deprecated } from "../middleware/deprecated";
import { isGAddress, publicKeyMessage } from "../utils/stellarAddress";
import { fromStroops, toStroops } from "../utils/stroops";
import { isValidAccountId } from "../validation/historyQuery";
import { getUpgradeWatcherStatus } from "../services/upgradeWatcher";
import { shutdownManager } from "../services/shutdown";

const U32_MAX = 4_294_967_295;

/** Largest value a Soroban i128 can hold. */
const I128_MAX = 2n ** 127n - 1n;

/** Positive integer stroop amount that fits an i128 — checked as BigInt so it never loses precision. */
function isValidSpendAmount(value: unknown): boolean {
  return typeof value === "string" && /^[1-9]\d*$/.test(value) && BigInt(value) <= I128_MAX;
}

/** Decimal asset amount; zero clears the limit and therefore means unlimited. */
function isValidSpendLimit(value: unknown): boolean {
  if (typeof value !== "string" || value.length > 40 || !/^\d+(?:\.\d{1,7})?$/.test(value)) {
    return false;
  }
  return toStroops(value) <= I128_MAX;
}

/** Contract routes that name two accounts, and the one that acts (signs). */
export const CONTRACT_ROUTE_ACTORS: ReadonlyArray<[RegExp, ActorField]> = [
  [/^\/wallet\/guardians\/(?:add|remove)\/build$/, "admin"],
  [/^\/wallet\/guardians\/change\/cancel\/build$/, "admin"],
  [/^\/wallet\/recovery\/initiate\/build$/, "guardian"],
  [/^\/admin\/(?:propose|cancel)$/, "currentAdmin"],
  [/^\/admin\/accept$/, "candidate"],
  [/^\/wallet\/spend-limit\/cancel\/build$/, "caller"],
  [/^\/upgrade\/propose\/build$/, "proposer"],
  [/^\/upgrade\/execute\/build$/, "executor"],
];

export function createContractRouter(globeWallet: GlobeWalletContract): Router {
  const contractRouter = Router();

  contractRouter.get(
    "/wallet/:publicKey/assets",
    param("publicKey")
      .isLength({ min: 56, max: 56 })
      .bail()
      .custom(isGAddress)
      .withMessage(publicKeyMessage),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        const assets = await globeWallet.getAssets(req.params.publicKey);
        res.json({ assets });
      } catch (err) {
        next(err);
      }
    }
  );

  // #50 — "X of Y left today": limit, spent and remaining per whitelisted asset.
  contractRouter.get(
    "/wallet/:publicKey/spend-allowance",
    param("publicKey").custom(isGAddress).withMessage(publicKeyMessage),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        const allowances = await globeWallet.getSpendAllowances(req.params.publicKey);
        res.json({ allowances });
      } catch (err) {
        next(err);
      }
    }
  );

  // #50 — same, for one asset code (need not be on the whitelist).
  contractRouter.get(
    "/wallet/:publicKey/spend-allowance/:assetCode",
    param("publicKey").custom(isGAddress).withMessage(publicKeyMessage),
    param("assetCode")
      .matches(/^[A-Za-z0-9]{1,12}$/)
      .withMessage("must be a 1-12 character alphanumeric asset code"),
    query("issuer").optional().custom(isGAddress).withMessage(publicKeyMessage),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        const allowance = await globeWallet.getSpendAllowance(
          req.params.publicKey,
          req.params.assetCode,
          (req.query.issuer as string | undefined) ?? null
        );
        res.json(allowance);
      } catch (err) {
        next(err);
      }
    }
  );

  // Queued spend-limit increase for one asset (null when none is queued).
  contractRouter.get(
    "/wallet/:publicKey/spend-limit/pending/:assetCode",
    param("publicKey").custom(isGAddress).withMessage(publicKeyMessage),
    param("assetCode")
      .matches(/^[A-Za-z0-9]{1,12}$/)
      .withMessage("must be a 1-12 character alphanumeric asset code"),
    query("issuer").optional().custom(isGAddress).withMessage(publicKeyMessage),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        const { tokenId, pending } = await globeWallet.getPendingSpendLimit(
          req.params.publicKey,
          req.params.assetCode,
          (req.query.issuer as string | undefined) ?? null
        );
        res.json({
          assetCode: req.params.assetCode,
          tokenId,
          pending: pending && {
            limit: fromStroops(BigInt(pending.limit)),
            limitStroops: pending.limit,
            unlimited: pending.unlimited,
            effectiveAt: pending.effectiveAt,
          },
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // #175 — the queued guardian addition/removal and when it can be applied.
  contractRouter.get("/wallet/guardians/pending-change", async (_req, res, next) => {
    try {
      res.json({ change: await globeWallet.getPendingGuardianChange() });
    } catch (err) {
      next(err);
    }
  });

  // #51 — guardian set (empty array when none registered).
  contractRouter.get("/wallet/guardians", async (_req, res, next) => {
    try {
      const guardians = await globeWallet.getGuardians();
      res.json({ guardians });
    } catch (err) {
      next(err);
    }
  });

  // #51 — recovery threshold + timelock; `config: null` when not configured.
  contractRouter.get("/wallet/recovery/config", async (_req, res, next) => {
    try {
      const config = await globeWallet.getRecoveryConfig();
      res.json({ config });
    } catch (err) {
      next(err);
    }
  });

  // #51 — active proposal with approvals vs threshold and ETA; `proposal: null` when none.
  contractRouter.get("/wallet/recovery/proposal", async (_req, res, next) => {
    try {
      const proposal = await globeWallet.getRecoveryProposal();
      res.json({ proposal });
    } catch (err) {
      next(err);
    }
  });

  // #51 — convenience: guardians + config + proposal in one response.
  contractRouter.get("/wallet/recovery", async (_req, res, next) => {
    try {
      const state = await globeWallet.getRecoveryState();
      res.json(state);
    } catch (err) {
      next(err);
    }
  });

  // #191 — emergency pause status flag. Public: clients use it to explain
  // why sends fail with SENDS_PAUSED and to hide the send action meanwhile.
  contractRouter.get("/status", async (_req, res, next) => {
    try {
      res.json(await globeWallet.getContractStatus());
    } catch (err) {
      next(err);
    }
  });

  // #80 — Settings screen: read current admin and pending admin candidate (null-safe)
  contractRouter.get("/admin", async (_req, res, next) => {
    try {
      const state = await globeWallet.getAdminState();
      res.json(state);
    } catch (err) {
      next(err);
    }
  });

  // #81 — Transparency: expose contract upgrade timelock state (null-safe)
  contractRouter.get("/upgrade", async (_req, res, next) => {
    try {
      const pendingUpgrade = await globeWallet.getPendingUpgrade();
      res.json({ pendingUpgrade });
    } catch (err) {
      next(err);
    }
  });

  // #186 — public upgrade announcements: what the upgrade watcher has seen
  // (pending proposal + recent history) alongside the on-chain timelock.
  contractRouter.get("/upgrade/status", async (_req, res, next) => {
    try {
      const pendingUpgrade = await globeWallet.getPendingUpgrade();
      res.json({ pendingUpgrade, watcher: getUpgradeWatcherStatus() });
    } catch (err) {
      next(err);
    }
  });

  contractRouter.use("/wallet/spend", (req, res, next) => {
    if (req.method === "POST") {
      return deprecated("POST /api/v1/contract/wallet/spend")(req, res, next);
    }
    return next();
  });

  contractRouter.use(jwtAuth);
  // #33 — a token for account A cannot act for account B. Routes whose body
  // names two accounts declare which one acts (and signs); /wallet/submit
  // scopes itself on the signed envelope's source.
  const legacyScope = requireAccountMatch();
  const scoped = new Map(CONTRACT_ROUTE_ACTORS.map(([pattern, field]) => [pattern, requireAccountMatch(field)]));
  contractRouter.use((req, res, next) => {
    if (req.path === "/wallet/submit") return next();
    for (const [pattern, middleware] of scoped) {
      if (pattern.test(req.path)) return middleware(req, res, next);
    }
    return legacyScope(req, res, next);
  });

  // #8 — build unsigned XDR for the wallet's asset registry.
  contractRouter.post(
    "/wallet/assets/build",
    body().custom((value: unknown) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return false;
      return Object.keys(value).every((key) => key === "user" || key === "asset");
    }),
    body("user")
      .isLength({ min: 56, max: 56 })
      .bail()
      .custom(isGAddress)
      .withMessage(publicKeyMessage),
    body("asset")
      .isObject()
      .custom((asset: unknown) => {
        if (!asset || typeof asset !== "object" || Array.isArray(asset)) return false;
        const value = asset as Record<string, unknown>;
        return (
          Object.keys(value).every((key) => key === "code" || key === "issuer") &&
          typeof value.code === "string" &&
          /^[A-Za-z0-9]{1,12}$/.test(value.code) &&
          ((value.code === "XLM" && value.issuer === null) ||
            (value.code !== "XLM" &&
              typeof value.issuer === "string" &&
              isGAddress(value.issuer)))
        );
      })
      .withMessage("asset must contain a 1-12 character code and a valid issuer (null for XLM)"),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        const xdr = await globeWallet.buildAddAssetTx({
          user: req.body.user,
          asset: req.body.asset,
        });
        res.json({ xdr });
      } catch (err) {
        next(err);
      }
    }
  );

  // #8 — build unsigned XDR for removing an asset from the wallet registry.
  contractRouter.post(
    "/wallet/assets/remove/build",
    body().custom((value: unknown) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return false;
      return Object.keys(value).every((key) => key === "user" || key === "assetCode");
    }),
    body("user")
      .isLength({ min: 56, max: 56 })
      .bail()
      .custom(isGAddress)
      .withMessage(publicKeyMessage),
    body("assetCode").matches(/^[A-Za-z0-9]{1,12}$/),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        const xdr = await globeWallet.buildRemoveAssetTx({
          user: req.body.user,
          assetCode: req.body.assetCode,
        });
        res.json({ xdr });
      } catch (err) {
        next(err);
      }
    }
  );

  // #5 — build unsigned transactions for guardian management.
  contractRouter.post(
    "/wallet/guardians/add/build",
    rejectUnknownBodyFields(["admin", "guardian"]),
    body("admin").isLength({ min: 56, max: 56 }).bail().custom(isGAddress).withMessage(publicKeyMessage),
    body("guardian").isLength({ min: 56, max: 56 }).bail().custom(isGAddress).withMessage(publicKeyMessage),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        res.json(await globeWallet.buildAddGuardianTx(req.body));
      } catch (err) {
        next(err);
      }
    }
  );

  contractRouter.post(
    "/wallet/guardians/remove/build",
    rejectUnknownBodyFields(["admin", "guardian"]),
    body("admin").isLength({ min: 56, max: 56 }).bail().custom(isGAddress).withMessage(publicKeyMessage),
    body("guardian").isLength({ min: 56, max: 56 }).bail().custom(isGAddress).withMessage(publicKeyMessage),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        res.json(await globeWallet.buildRemoveGuardianTx(req.body));
      } catch (err) {
        next(err);
      }
    }
  );

  // #6 — build unsigned transactions for the complete social-recovery lifecycle.
  contractRouter.post(
    "/wallet/recovery/initiate/build",
    rejectUnknownBodyFields(["guardian", "newAdmin"]),
    body("guardian").isLength({ min: 56, max: 56 }).bail().custom(isGAddress).withMessage(publicKeyMessage),
    body("newAdmin").isLength({ min: 56, max: 56 }).bail().custom(isGAddress).withMessage(publicKeyMessage),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        res.json(await globeWallet.buildInitiateRecoveryTx(req.body));
      } catch (err) {
        next(err);
      }
    }
  );

  contractRouter.post(
    "/wallet/recovery/approve/build",
    rejectUnknownBodyFields(["guardian"]),
    body("guardian").isLength({ min: 56, max: 56 }).bail().custom(isGAddress).withMessage(publicKeyMessage),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        res.json(await globeWallet.buildApproveRecoveryTx(req.body));
      } catch (err) {
        next(err);
      }
    }
  );

  contractRouter.post(
    "/wallet/recovery/revoke-approval/build",
    rejectUnknownBodyFields(["guardian"]),
    body("guardian").isLength({ min: 56, max: 56 }).bail().custom(isGAddress).withMessage(publicKeyMessage),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        res.json(await globeWallet.buildRevokeRecoveryApprovalTx(req.body));
      } catch (err) {
        next(err);
      }
    }
  );

  contractRouter.post(
    "/wallet/recovery/execute/build",
    rejectUnknownBodyFields(["sourcePublicKey"]),
    body("sourcePublicKey").isLength({ min: 56, max: 56 }).bail().custom(isGAddress).withMessage(publicKeyMessage),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        res.json(await globeWallet.buildExecuteRecoveryTx(req.body));
      } catch (err) {
        next(err);
      }
    }
  );

  contractRouter.post(
    "/wallet/recovery/cancel/build",
    rejectUnknownBodyFields(["admin"]),
    body("admin").isLength({ min: 56, max: 56 }).bail().custom(isGAddress).withMessage(publicKeyMessage),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        res.json(await globeWallet.buildCancelRecoveryTx(req.body));
      } catch (err) {
        next(err);
      }
    }
  );

  // #7 — `limit` is a decimal asset amount; zero means unlimited in the contract.
  contractRouter.post(
    "/wallet/spend-limit/build",
    rejectUnknownBodyFields(["user", "assetCode", "assetIssuer", "limit"]),
    body("user").isLength({ min: 56, max: 56 }).bail().custom(isGAddress).withMessage(publicKeyMessage),
    body("assetCode")
      .isString()
      .matches(/^[A-Za-z0-9]{1,12}$/)
      .withMessage("must be a 1-12 character alphanumeric asset code"),
    body("assetIssuer").optional().custom(isGAddress).withMessage(publicKeyMessage),
    body("limit")
      .custom(isValidSpendLimit)
      .withMessage("limit must be a non-negative decimal string with up to 7 decimal places that fits an i128"),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        const { user, assetCode, assetIssuer, limit } = req.body;
        res.json(
          await globeWallet.buildSetSpendLimitTx({ user, assetCode, assetIssuer, limit: toStroops(limit).toString() })
        );
      } catch (err) {
        next(err);
      }
    }
  );

  // Queued spend-limit increase: read it, or build its cancellation. Raising
  // a limit is delayed by the contract, so this is the owner's (or a
  // guardian's) window to stop an increase they didn't intend.
  contractRouter.post(
    "/wallet/spend-limit/cancel/build",
    rejectUnknownBodyFields(["caller", "user", "assetCode", "assetIssuer"]),
    body("caller").custom(isGAddress).withMessage(publicKeyMessage),
    body("user").custom(isGAddress).withMessage(publicKeyMessage),
    body("assetCode")
      .isString()
      .matches(/^[A-Za-z0-9]{1,12}$/)
      .withMessage("must be a 1-12 character alphanumeric asset code"),
    body("assetIssuer").optional().custom(isGAddress).withMessage(publicKeyMessage),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        res.json(await globeWallet.buildCancelPendingSpendLimitTx(req.body));
      } catch (err) {
        next(err);
      }
    }
  );

  // #175 — apply (permissionless, once ready) or cancel (admin) a queued
  // guardian change.
  contractRouter.post(
    "/wallet/guardians/change/apply/build",
    rejectUnknownBodyFields(["sourcePublicKey"]),
    body("sourcePublicKey").custom(isGAddress).withMessage(publicKeyMessage),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        res.json(await globeWallet.buildApplyGuardianChangeTx(req.body));
      } catch (err) {
        next(err);
      }
    }
  );

  contractRouter.post(
    "/wallet/guardians/change/cancel/build",
    rejectUnknownBodyFields(["admin"]),
    body("admin").custom(isGAddress).withMessage(publicKeyMessage),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        res.json(await globeWallet.buildCancelGuardianChangeTx(req.body));
      } catch (err) {
        next(err);
      }
    }
  );

  // Recovery quorum (approvals needed) and timelock (ledgers between quorum
  // and execution). The contract checks threshold against the guardian count.
  contractRouter.post(
    "/wallet/recovery/config/build",
    rejectUnknownBodyFields(["admin", "threshold", "delayInLedgers"]),
    body("admin").custom(isGAddress).withMessage(publicKeyMessage),
    body("threshold").isInt({ min: 1, max: 100 }).withMessage("threshold must be an integer from 1 to 100").toInt(),
    body("delayInLedgers")
      .isInt({ min: 0, max: U32_MAX })
      .withMessage("delayInLedgers must be a non-negative 32-bit integer")
      .toInt(),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        res.json(await globeWallet.buildSetRecoveryConfigTx(req.body));
      } catch (err) {
        next(err);
      }
    }
  );

  // Timelocked contract upgrade (#186), for holders of the Upgrader role.
  contractRouter.post(
    "/upgrade/propose/build",
    rejectUnknownBodyFields(["proposer", "wasmHash", "delayInLedgers"]),
    body("proposer").custom(isGAddress).withMessage(publicKeyMessage),
    body("wasmHash").matches(/^[0-9a-fA-F]{64}$/).withMessage("wasmHash must be a 64-character hex hash"),
    body("delayInLedgers")
      .isInt({ min: 0, max: U32_MAX })
      .withMessage("delayInLedgers must be a non-negative 32-bit integer")
      .toInt(),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        res.json(await globeWallet.buildProposeUpgradeTx(req.body));
      } catch (err) {
        next(err);
      }
    }
  );

  contractRouter.post(
    "/upgrade/execute/build",
    rejectUnknownBodyFields(["executor", "wasmHash"]),
    body("executor").custom(isGAddress).withMessage(publicKeyMessage),
    body("wasmHash").matches(/^[0-9a-fA-F]{64}$/).withMessage("wasmHash must be a 64-character hex hash"),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        res.json(await globeWallet.buildExecuteUpgradeTx(req.body));
      } catch (err) {
        next(err);
      }
    }
  );

  // #80 — Build unsigned transaction XDR for admin propose
  contractRouter.post(
    "/admin/propose",
    body("currentAdmin").custom(isGAddress).withMessage(publicKeyMessage),
    body("candidate").custom(isGAddress).withMessage(publicKeyMessage),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        const { currentAdmin, candidate } = req.body;
        const xdr = await globeWallet.buildProposeAdminTx({ currentAdmin, candidate });
        res.json({ xdr });
      } catch (err) {
        next(err);
      }
    }
  );

  // #80 — Build unsigned transaction XDR for admin accept
  contractRouter.post(
    "/admin/accept",
    body("candidate").custom(isGAddress).withMessage(publicKeyMessage),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        const { candidate } = req.body;
        const xdr = await globeWallet.buildAcceptAdminTx({ candidate });
        res.json({ xdr });
      } catch (err) {
        next(err);
      }
    }
  );

  // #80 — Build unsigned transaction XDR for admin transfer cancel
  contractRouter.post(
    "/admin/cancel",
    body("currentAdmin").custom(isGAddress).withMessage(publicKeyMessage),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        const { currentAdmin } = req.body;
        const xdr = await globeWallet.buildCancelAdminTransferTx({ currentAdmin });
        res.json({ xdr });
      } catch (err) {
        next(err);
      }
    }
  );

  contractRouter.post(
    "/wallet/spend",
    body("userSecretKey").isLength({ min: 56, max: 56 }),
    body("assetCode").isString().isLength({ min: 1, max: 12 }),
    body("amount").isNumeric(),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        const { userSecretKey, assetCode, amount } = req.body;
        const result = await globeWallet.recordSpend({ userSecretKey, assetCode, amount });
        res.json({ hash: result.hash, ledger: result.ledger, successful: true });
      } catch (err) {
        next(err);
      }
    }
  );

  // #4 — non-custodial record_spend: simulates the call and returns the
  // assembled XDR (footprint, resource fee, auth entries) for the user to
  // sign, instead of taking `userSecretKey` like POST /wallet/spend.
  contractRouter.post(
    "/wallet/spend/build",
    rejectUnknownBodyFields(["userPublicKey", "assetCode", "assetIssuer", "amount"]),
    body("userPublicKey").custom(isValidAccountId).withMessage(publicKeyMessage),
    body("assetCode")
      .isString()
      .matches(/^[A-Za-z0-9]{1,12}$/)
      .withMessage("must be a 1-12 character alphanumeric asset code"),
    body("assetIssuer").optional().custom(isGAddress).withMessage(publicKeyMessage),
    body("amount")
      .custom(isValidSpendAmount)
      .withMessage("amount must be a positive integer string in the asset's smallest unit (stroops)"),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        const { userPublicKey, assetCode, assetIssuer, amount } = req.body;
        res.json(await globeWallet.buildRecordSpend({ userPublicKey, assetCode, assetIssuer, amount }));
      } catch (err) {
        next(err);
      }
    }
  );

  // #4 — submit the signed XDR from any contract build route and wait for the
  // final status. 202 with the hash if the network hasn't decided in time.
  contractRouter.post(
    "/wallet/submit",
    rejectUnknownBodyFields(["signedXdr"]),
    body("signedXdr").isString().isLength({ min: 1, max: 64 * 1024 }),
    async (req, res, next) => {
      try {
        assertValidRequest(req);
        // #233 — enforce account scoping on the signed XDR's source account when
        // authenticated as a specific Stellar account (G...). Malformed XDR falls
        // through to `globeWallet.submitSigned` so it returns 400 INVALID_TRANSACTION.
        const sub = req.user?.sub;
        if (sub && StellarSdk.StrKey.isValidEd25519PublicKey(sub)) {
          let tx: StellarSdk.Transaction | StellarSdk.FeeBumpTransaction | undefined;
          try {
            tx = StellarSdk.TransactionBuilder.fromXDR(
              req.body.signedXdr,
              config.SOROBAN_NETWORK_PASSPHRASE
            );
          } catch {
            tx = undefined;
          }
          if (tx) {
            const inner = "innerTransaction" in tx ? tx.innerTransaction : tx;
            const feeSource =
              "innerTransaction" in tx ? baseAccountId(tx.feeSource) : undefined;
            assertSignedXdrAccountMatch(sub, baseAccountId(inner.source), feeSource);
          }
        }
        const result = await shutdownManager.trackSubmission(() =>
          globeWallet.submitSigned(req.body.signedXdr)
        );
        res.status("status" in result ? 202 : 200).json(result);
      } catch (err) {
        next(err);
      }
    }
  );

  return contractRouter;
}
