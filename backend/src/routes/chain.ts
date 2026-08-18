import { randomUUID } from "crypto";
import { Router } from "express";
import { z } from "zod";
import {
  acquireLicenseOnChain,
  buildAcquireTxRequest,
  buildListTxRequest,
  chainConfig,
  getChainStatus,
  getOnChainListing,
  listModelOnChain,
} from "../chain/marketplace";
import { findModel, store } from "../data/store";
import { optionalAuth, type AuthedRequest } from "../middleware/auth";

export const chainRouter = Router();

chainRouter.get("/status", async (_req, res) => {
  const status = await getChainStatus();
  res.json({
    ...status,
    config: {
      marketplace: chainConfig.marketplace,
      chainId: chainConfig.chainId,
      rpcUrl: chainConfig.rpcUrl,
    },
  });
});

chainRouter.get("/config", (_req, res) => {
  res.json({
    marketplace: chainConfig.marketplace,
    chainId: chainConfig.chainId,
    rpcUrl: chainConfig.rpcUrl,
    abi: chainConfig.abi,
  });
});

chainRouter.get("/listing/:slug", async (req, res) => {
  try {
    const listing = await getOnChainListing(req.params.slug);
    if (!listing) {
      res.status(404).json({ error: "NotFound", message: "No on-chain listing" });
      return;
    }
    res.json({ listing });
  } catch (error) {
    res.status(503).json({
      error: "ChainUnavailable",
      message: error instanceof Error ? error.message : "RPC error",
    });
  }
});

const listSchema = z.object({
  mode: z.enum(["relay", "tx", "confirm"]).default("relay"),
  txHash: z.string().optional(),
  walletAddress: z.string().optional(),
});

chainRouter.post("/list/:slug", optionalAuth, async (req: AuthedRequest, res) => {
  const model = findModel(req.params.slug);
  if (!model) {
    res.status(404).json({ error: "NotFound", message: "Model not found in API" });
    return;
  }

  const parsed = listSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: "ValidationError", details: parsed.error.flatten() });
    return;
  }

  const mode = parsed.data.mode || (req.query.mode === "tx" ? "tx" : "relay");

  try {
    if (mode === "tx") {
      const tx = buildListTxRequest({
        slug: model.slug,
        metadataURI: `https://NuvyraHub.local/metadata/${model.slug}.json`,
        priceEth: model.priceEth,
        royaltyBps: 500,
      });
      res.json({ mode: "tx", tx, model });
      return;
    }

    if (mode === "confirm") {
      const { txHash, walletAddress } = parsed.data;
      if (!txHash) {
        res.status(400).json({ error: "ValidationError", message: "txHash required" });
        return;
      }
      model.creatorWalletAddress = walletAddress;
      if (walletAddress) {
        model.creator = walletAddress;
      }
      if (req.user && walletAddress) {
        req.user.walletAddress = walletAddress;
      }
      let listing = null;
      try {
        const { getOnChainListing } = await import("../chain/marketplace");
        listing = await getOnChainListing(model.slug);
      } catch (error) {
        console.warn(`[Confirm Listing] Failed to retrieve on-chain listing for slug=${model.slug}:`, error);
      }
      res.status(201).json({ mode: "confirm", listing, model, txHash });
      return;
    }

    const result = await listModelOnChain({
      slug: model.slug,
      metadataURI: `https://NuvyraHub.local/metadata/${model.slug}.json`,
      priceEth: model.priceEth,
      royaltyBps: 500,
    });
    res.status(201).json({ mode: "relay", ...result, model });
  } catch (error) {
    res.status(500).json({
      error: "ListFailed",
      message: error instanceof Error ? error.message : "List failed",
    });
  }
});

const acquireSchema = z.object({
  mode: z.enum(["relay", "tx", "confirm"]).default("relay"),
  txHash: z.string().optional(),
  walletAddress: z.string().optional(),
});

chainRouter.post("/acquire/:slug", optionalAuth, async (req: AuthedRequest, res) => {
  const model = findModel(req.params.slug);
  if (!model) {
    res.status(404).json({ error: "NotFound", message: "Model not found" });
    return;
  }

  const parsed = acquireSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: "ValidationError", details: parsed.error.flatten() });
    return;
  }

  try {
    const listing = await getOnChainListing(model.slug);
    if (!listing) {
      res.status(404).json({
        error: "NotListedOnChain",
        message: "Model is not listed on-chain yet. Call POST /api/chain/list/:slug first.",
      });
      return;
    }

    if (parsed.data.mode === "tx") {
      res.json({
        mode: "tx",
        listing,
        tx: buildAcquireTxRequest(listing),
      });
      return;
    }

    if (parsed.data.mode === "confirm") {
      if (!parsed.data.txHash) {
        res.status(400).json({ error: "ValidationError", message: "txHash required" });
        return;
      }
      const acquisition = {
        id: randomUUID(),
        modelSlug: model.slug,
        userId: req.user?.id || "wallet-user",
        walletAddress: parsed.data.walletAddress || "unknown",
        priceEth: model.priceEth,
        txHash: parsed.data.txHash,
        createdAt: new Date().toISOString(),
        onChain: true,
      };
      store.acquisitions.push(acquisition);
      res.status(201).json({ mode: "confirm", acquisition, listing, model });
      return;
    }

    // relay: backend signer pays/acquires (demo)
    const result = await acquireLicenseOnChain(model.slug);
    const acquisition = {
      id: randomUUID(),
      modelSlug: model.slug,
      userId: req.user?.id || "relay-buyer",
      walletAddress: result.buyer,
      priceEth: model.priceEth,
      txHash: result.txHash || `already-owned:${result.buyer}`,
      createdAt: new Date().toISOString(),
      onChain: true,
    };
    store.acquisitions.push(acquisition);
    model.downloadsCount += result.alreadyOwned ? 0 : 1;
    res.status(201).json({
      mode: "relay",
      ...result,
      acquisition,
      model,
      message: result.alreadyOwned
        ? "Wallet already holds license"
        : "License acquired on-chain",
    });
  } catch (error) {
    res.status(500).json({
      error: "AcquireFailed",
      message: error instanceof Error ? error.message : "Acquire failed",
    });
  }
});
