/**
 * Event Routes
 * 
 * Handles scheduled events like Coins for Change.
 * 
 * Endpoints:
 * - GET  /event/v1/cfc        - Get CFC donations (GetCFCDonationsOperation)
 * - POST /event/v1/cfc/:coins - Make CFC donation (PostCFCDonationOperation)
 */

import { positiveCount, NOT_ENOUGH_COINS } from "../utils/counts.ts";
import express from "express";
const router = express.Router();
import * as db from "../database.ts";

// ServerAddedReward_1_CFCDonation: the emote packs every donor gets once
const CFC_DONATION_EMOTE_PACKS = ['Coin', 'EarthHeart', 'CrierBell'];

/**
 * GET /event/v1/cfc
 * Get Coins for Change donation stats
 * 
 * Response: CFCDonations { cfcTotal, contribution }
 */
router.get('/event/v1/cfc', (req, res) => {
    const { swid, username } = req.player;
    
    console.log(`[EVENT] ${username} fetching CFC donations`);
    
    // Get player's contribution
    const contribution = db.getCFCContribution(username);
    
    // Response: CFCDonations
    res.json({
        cfcTotal: db.getCFCTotal(),
        contribution: contribution
    });
});

/**
 * POST /event/v1/cfc/:coins
 * Make a Coins for Change donation
 * 
 * Response: DonationResult { cfcTotal, remainingCoinBalance, reward }
 */
router.post('/event/v1/cfc/:coins', (req, res) => {
    const { swid, username } = req.player;
    const coins = positiveCount(req.params.coins, 1_000_000);
    if (coins === null) return res.status(400).json({ code: 'BAD_COUNT' });
    if (db.getPlayerCoins(username) < coins) return res.status(400).json({ code: NOT_ENOUGH_COINS });
    
    console.log(`[EVENT] ${username} donating ${coins} coins to CFC`);
    
    // Deduct coins from player
    db.addPlayerCoins(username, -coins);
    
    // Track player's contribution
    db.addCFCContribution(username, coins);
    
    // Get remaining balance
    const remainingCoinBalance = db.getPlayerCoins(username);
    
    // Grant the donor emote packs the player doesn't have yet
    const newEmotePacks = CFC_DONATION_EMOTE_PACKS.filter(e => !db.hasEmotePack(username, e));
    newEmotePacks.forEach(e => db.addEmotePack(username, e));
    const reward = newEmotePacks.length > 0
        ? { coins: 0, iglooSlots: 0, emotePacks: newEmotePacks }
        : null;
    if (reward) console.log(`[EVENT] ${username} received CFC donation reward: ${newEmotePacks.join(', ')}`);
    
    // Response: DonationResult
    res.json({
        cfcTotal: db.getCFCTotal(),
        remainingCoinBalance: remainingCoinBalance,
        reward: reward
    });
});

export default router;
