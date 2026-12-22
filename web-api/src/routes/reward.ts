/**
 * Reward Routes
 * 
 * Handles all reward operations including claiming, daily spin, and server-added rewards.
 * 
 * Endpoints:
 * - PUT  /reward/v1                       - Add rewards from game server (AddRewardOperation)
 * - POST /reward/v1/room                  - Add in-room rewards (AddRoomRewardsOperation)
 * - PUT  /reward/v1/claim/:type           - Claim a reward by type/ID (ClaimRewardOperation)
 * - GET  /reward/v1/preregistration       - Claim preregistration rewards (ClaimPreregistrationRewardOperation)
 * - POST /reward/v1/claimServerAdded      - Claim server-added rewards (ClaimServerAddedRewardsOperation)
 * - POST /reward/v1/claimDailySpin        - Claim daily spin reward (ClaimDailySpinRewardOperation)
 * - POST /reward/v1/claimQuickNotification - Claim quick notification reward (ClaimQuickNotificationRewardOperation)
 * - POST /reward/v1/exchangeall           - Exchange items for coins (ExchangeAllForCoinsOperation)
 * - GET  /reward/v1/calculateexchangeall  - Calculate exchange value (CalculateExchangeForCoinsOperation)
 */

import { logSafe } from "../utils/logSafe.ts";
import express from "express";
const router = express.Router();
import * as db from "../database.ts";
import { checkResponse } from "../utils/signedResponse.ts";
import config from "../config.ts";
import { addXpToInternal, getMascotFromQuestId } from "../utils/xp.ts";
import { generateEquipmentId } from "../utils/session.ts";
import { isEventActive } from "../utils/eventDates.ts";

// ========== HELPER FUNCTIONS ==========

/**
 * Apply rewards to player and update assets
 */
function applyRewards(username, reward) {
    if (reward.coins) db.addPlayerCoins(username, reward.coins);
    
    if (reward.mascotXP) {
        for (const [mascot, rawXp] of Object.entries(reward.mascotXP)) {
            const currentXp = db.getMascotXP(username)[mascot] || 0;
            const newXp = addXpToInternal(mascot, rawXp, currentXp);
            db.setMascotXP(username, mascot, newXp);
        }
    }
    
    if (reward.equipmentTemplates) reward.equipmentTemplates.forEach(t => db.addEquipmentTemplate(username, t));

    // Each instance gets its database id, so the caller can show it to the player.
    const equipmentInstances = [];
    for (const item of reward.equipmentInstances || []) {
        if (item.definitionId) {
            db.addEquipmentTemplate(username, item.definitionId);
            equipmentInstances.push(db.addEquipmentInstance(username, item.definitionId, item.parts || []));
        }
    }

    if (reward.decals) reward.decals.forEach(d => db.addDecal(username, d));
    if (reward.fabrics) reward.fabrics.forEach(f => db.addFabric(username, f));
    if (reward.durables) reward.durables.forEach(d => db.addDurable(username, d));
    if (reward.tubes) reward.tubes.forEach(t => db.addTube(username, t));
    if (reward.emotePacks) reward.emotePacks.forEach(e => db.addEmotePack(username, e));
    if (reward.colourPacks) reward.colourPacks.forEach(c => db.addColourPack(username, c));
    if (reward.sizzleClips) reward.sizzleClips.forEach(s => db.addSizzleClip(username, s));
    
    if (reward.collectibleCurrencies) {
        for (const [currency, amount] of Object.entries(reward.collectibleCurrencies)) {
            db.addCollectibleCurrency(username, currency, amount);
        }
    }

    return { ...reward, equipmentInstances };
}

// ========== REWARD ENDPOINTS ==========

/**
 * PUT /reward/v1
 * Add rewards from game server events
 * 
 * Request: SignedResponse<RewardedUserCollectionJsonHelper> { rewards: { sessionId: RewardJsonReader } }
 * Response: RewardGrantedResponse { assets }
 */
router.put('/reward/v1', (req, res) => {
    // The client echoes every reward.add it receives here. The game server
    // already granted that reward itself (/api/internal/grant-reward), so
    // applying it again would pay twice, and a modified client could send
    // anything. Only the current assets are returned.
    const { username } = req.player;
    console.log(`[REWARD] ${username} echoed a reward.add, not applied (server-granted): ${JSON.stringify(req.body).slice(0, 300)}`);
    
    // Response: RewardGrantedResponse
    res.json({ 
        assets: db.getPlayerAssets(username) 
    });
});

/**
 * POST /reward/v1/room
 * Add in-room rewards (collectibles picked up in rooms)
 * 
 * Request: SignedResponse<InRoomRewards> { room, collected: { rewardKey: timestamp } }
 * Response: RewardGrantedResponse { assets }
 */
// At most this many pickups are looked at per request.
const MAX_ROOM_PICKUPS = 200;
// Slack for the client's clock running ahead of ours.
const RESPAWN_SLACK_MS = 5000;
const ROOM_REWARD_VALID_MS = 5 * 60_000;

function respawnReady(room, path, last, now) {
    const pickupable = config.pickupables[room]?.[path];
    if (!pickupable) return true;
    const type = Object.keys(pickupable.reward?.collectibleCurrency || {})[0];
    const respawn = (type && config.collectibleRespawn[type]) || { seconds: 0, daily: true };
    return respawn.daily
        ? db.currentTaskDay(now) > db.currentTaskDay(last)
        : now - last >= respawn.seconds * 1000 - RESPAWN_SLACK_MS;
}

router.post('/reward/v1/room', (req, res) => {
    const { swid, username } = req.player;
    const checked = checkResponse('room-reward', req.body, swid, ROOM_REWARD_VALID_MS);
if (!checked.ok) {
    console.log(`[REWARD] ${username} room pickups refused: ${checked.why} | ct=${req.get('content-type')} | len=${req.get('content-length')} | enc=${req.get('content-encoding')} | te=${req.get('transfer-encoding')}`);
    return res.json({ assets: db.getPlayerAssets(username) });
}
    const inRoomRewards: any = checked.data && typeof checked.data === 'object' ? checked.data : {};
    const room = typeof inRoomRewards.room === 'string' ? inRoomRewards.room : '';
    const collected = inRoomRewards.collected && typeof inRoomRewards.collected === 'object' ? inRoomRewards.collected : {};
    const roomPickupables = Object.hasOwn(config.pickupables, room) ? config.pickupables[room] : {};

    console.log(`[REWARD] room=${logSafe(room)} known=${Object.hasOwn(config.pickupables, room)} paths=${Object.keys(collected).length}`);


    // Each pickup pays once per respawn, timed by our clock; the times the
    // client sends are ignored. Paths not in the room's pickupables pay
    // nothing.
    const now = Date.now();
    let totalCoins = 0;
    const currencies = {};
    for (const rewardPath of Object.keys(collected).slice(0, MAX_ROOM_PICKUPS)) {
        if (!Object.hasOwn(roomPickupables, rewardPath)) continue;
        const pickupable = roomPickupables[rewardPath];
         const collectibleType = Object.keys(pickupable.reward?.collectibleCurrency || {})[0];
        const respawn = (collectibleType && config.collectibleRespawn[collectibleType]) || { seconds: 0, daily: true };        
        const last = db.getRoomCollectedAt(username, room, rewardPath);
        if (last !== null) {
            const ready = respawn.daily
                ? db.currentTaskDay(now) > db.currentTaskDay(last)
                : now - last >= respawn.seconds * 1000 - RESPAWN_SLACK_MS;
            if (!ready) continue;
        }
        db.setRoomCollectedAt(username, room, rewardPath, now);
        const reward = pickupable.reward || {};
        if (reward.coins > 0) totalCoins += reward.coins;
        for (const [currencyType, amount] of Object.entries(reward.collectibleCurrency || {})) {
            if (typeof amount === 'number' && amount > 0) currencies[currencyType] = (currencies[currencyType] || 0) + amount;
        }
    }

    for (const [currencyType, amount] of Object.entries(currencies)) db.addCollectibleCurrency(username, currencyType, amount);
    if (totalCoins > 0) db.addPlayerCoins(username, totalCoins);
    if (totalCoins > 0 || Object.keys(currencies).length > 0) {
        console.log(`[REWARD] ${username} room pickups in ${logSafe(room)}: ${totalCoins} coins, ${JSON.stringify(currencies)}`);
    }

    // Response: RewardGrantedResponse
    res.json({
        assets: db.getPlayerAssets(username)
    });
});

/**
 * PUT /reward/v1/claim/:type
 * Claim a reward by type/ID
 * 
 * Response: ClaimRewardResponse { reward } or 410 Gone if already claimed
 */
router.put('/reward/v1/claim/:type', claimRewardHandler);

/**
 * POST /reward/v1/claim/:rewardId
 * Claim a reward by ID (alternate method used by client)
 * 
 * Response: ClaimRewardResponse { reward } or 410 Gone if already claimed
 */
router.post('/reward/v1/claim/:type', claimRewardHandler);

// POST /reward/v1 granted whatever the body named; the client never calls
// it (its AddRewardOperation is PUT, above), so there is no such route.

/**
 * Shared handler for claiming rewards by ID
 */
function claimRewardHandler(req, res) {
    const rewardId = parseInt(req.params.type);
    const { swid, username } = req.player;
    
    console.log(`[REWARD] ${username} claiming reward ID ${rewardId}`);
    
    // Check if already claimed
    const claimedRewards = db.getClaimedRewards(username);
    if (claimedRewards.includes(rewardId)) {
        console.log(`[REWARD] Reward ${rewardId} already claimed`);
        return res.status(410).json({ error: 'Reward already claimed' });
    }
    
    // ClaimableReward.json is the source of truth; ids it doesn't define fall
    // through to config.rewardDefinitions below.
    const claimable = config.claimableRewardsById[rewardId];
    if (claimable) {
        const isMember = true; // All players are members in this private server
        if (claimable.IsMemberOnly && !isMember) {
            console.log(`[REWARD] ${username} tried to claim member-only reward ${rewardId}`);
            return res.status(403).json({ error: 'Reward is for members only' });
        }
        // The window comes from ScheduledEventDates.json via DateDefinitionKey.
        if (!isEventActive(claimable.DateDefinitionKey?.Id)) {
            console.log(`[REWARD] ${username} tried to claim reward ${rewardId} outside its event dates (key ${claimable.DateDefinitionKey?.Id})`);
            return res.status(403).json({ error: 'Reward is not available' });
        }

        const reward = grantClaimableReward(username, claimable.Reward);
        db.addClaimedReward(username, rewardId);
        console.log(`[REWARD] ${username} claimed reward ${rewardId}`);

        // Response: ClaimRewardResponse
        return res.json({ reward });
    }

    // Get reward definition
    const rewardDef = config.rewardDefinitions[rewardId];
    
    // Unknown ids used to be granted as an equipment template of that id,
    // which unlocked any item.
    if (!rewardDef) {
        console.log(`[REWARD] ${username} tried to claim unknown reward ${logSafe(req.params.type)}`);
        return res.status(404).json({ error: 'Unknown reward' });
    }

    // Build reward response object
    const reward = {};
    
    // Apply equipment templates
    if (rewardDef.equipmentTemplates && rewardDef.equipmentTemplates.length > 0) {
        reward.equipmentTemplates = rewardDef.equipmentTemplates;
        rewardDef.equipmentTemplates.forEach(templateId => db.addEquipmentTemplate(username, templateId));
    }
    
    // Apply emote packs
    if (rewardDef.emotePacks && rewardDef.emotePacks.length > 0) {
        reward.emotePacks = rewardDef.emotePacks;
        rewardDef.emotePacks.forEach(e => db.addEmotePack(username, e));
    }
    
    // Apply tubes
    if (rewardDef.tubes && rewardDef.tubes.length > 0) {
        reward.tubes = rewardDef.tubes;
        rewardDef.tubes.forEach(t => db.addTube(username, t));
        console.log(`[REWARD] ${username} granted tubes: ${rewardDef.tubes.join(', ')}`);
    }
    
    // Apply decals
    if (rewardDef.decals && rewardDef.decals.length > 0) {
        reward.decals = rewardDef.decals;
        rewardDef.decals.forEach(d => db.addDecal(username, d));
    }
    
    // Apply fabrics
    if (rewardDef.fabrics && rewardDef.fabrics.length > 0) {
        reward.fabrics = rewardDef.fabrics;
        rewardDef.fabrics.forEach(f => db.addFabric(username, f));
    }
    
    // Apply durables
    if (rewardDef.durables && rewardDef.durables.length > 0) {
        reward.durables = rewardDef.durables;
        rewardDef.durables.forEach(d => db.addDurable(username, d));
    }
    
    // Apply coins
    if (rewardDef.coins) {
        reward.coins = rewardDef.coins;
        db.addPlayerCoins(username, rewardDef.coins);
    }
    
    db.addClaimedReward(username, rewardId);
    
    console.log(`[REWARD] ${username} claimed reward ${rewardId}`);
    
    // Response: ClaimRewardResponse
    res.json({ reward });
}

// Reward fields granted through database.ts helpers of these names. A helper
// that doesn't exist yet is logged and skipped, so the rest of the reward
// still pays.
const OPTIONAL_REWARD_GRANTS = {
    musicTracks: 'addMusicTrack',
    decorationPurchaseRights: 'addDecorationPurchaseRight',
    structurePurchaseRights: 'addStructurePurchaseRight'
};

/**
 * Grant a ClaimableReward.json reward and return it as the client shows it.
 */
function grantClaimableReward(username, definition) {
    // Clothing the player already owns isn't handed out again; overlapping
    // packs (Holiday 2017 and Holiday 2026) would otherwise add a second copy.
    const owned = new Set(db.getEquipment(username).map(e => e.definitionId));
    const reward = {
        ...definition,
        equipmentInstances: (definition.equipmentInstances || []).filter(i => !owned.has(i.definitionId))
    };
    const granted = applyRewards(username, reward);

    for (const [type, quantity] of Object.entries(definition.consumables || {})) {
        db.addConsumable(username, type, quantity);
    }

    for (const [field, helper] of Object.entries(OPTIONAL_REWARD_GRANTS)) {
        const ids = definition[field];
        if (!Array.isArray(ids) || ids.length === 0) continue;
        if (typeof db[helper] !== 'function') {
            console.warn(`[REWARD] ${field} not granted: db.${helper} does not exist`);
            continue;
        }
        ids.forEach(id => db[helper](username, id));
    }

    return granted;
}

/**
 * GET /reward/v1/preregistration
 * Claim preregistration rewards
 * 
 * Response: ClaimPreregistrationRewardResponse { reward, wsEvents[] }
 */
router.get('/reward/v1/preregistration', (req, res) => {
    const { swid, username } = req.player;
    console.log(`[REWARD] ${username} requesting preregistration reward`);
    
    // Response: ClaimPreregistrationRewardResponse
    res.json({ 
        reward: {}, 
        wsEvents: [] 
    });
});

/**
 * POST /reward/v1/claimServerAdded
 * Claim server-added rewards (referral rewards)
 * Only gives rewards if the player has a pending referral reward
 * 
 * Response: ClaimServerAddedRewardsResponse { claimedRewards[] }
 */
router.post('/reward/v1/claimServerAdded', (req, res) => {
    const { swid, username } = req.player;
    console.log(`[REWARD] ${username} claiming server added rewards`);
    
    // Check if user has a pending referral reward
    const hasReferralReward = db.hasReferralReward(username);
    
    if (!hasReferralReward) {
        console.log(`[REWARD] ${username} has no pending referral rewards`);
        return res.json({ claimedRewards: [] });
    }
    
    // Clear the pending reward flag
    db.clearReferralReward(username);
    
    // Referral reward: consumables (matching the reference implementation)
    const referralReward = {
        consumables: {
            'GlowStickRainbowNonMember': 3,
            'HotChocolateGroupNonMember': 3,
            'PizzaGroupNonMember': 5,
            'SuperFireworkNonMember': 3
        }
    };
    
    // Apply consumable rewards
    for (const [consumableType, count] of Object.entries(referralReward.consumables)) {
        db.addConsumable(username, consumableType, count);
    }
    
    console.log(`[REWARD] ${username} granted referral reward: consumables`);
    
    // Response: ClaimServerAddedRewardsResponse
    res.json({
        claimedRewards: [{
            rewardId: { definitionId: 0, instanceId: username },
            reward: referralReward
        }]
    });
});

/**
 * POST /reward/v1/claimDailySpin
 * Claim daily spin reward using DailySpin.json configuration
 * 
 * Response: ClaimDailySpinRewardResponse { spinOutcomeId, reward, chestReward? }
 */
router.post('/reward/v1/claimDailySpin', (req, res) => {
    const { swid, username } = req.player;
    console.log(`[REWARD] ${username} claiming daily spin`);
    
    const spinData = db.getDailySpinData(username);
    const dailySpinConfig = config.dailySpinConfig;
    const isMember = true; // All players are members in this private server
    
    if (!dailySpinConfig) {
        console.error(`[REWARD] DailySpin.json not loaded!`);
        return res.status(500).json({ error: 'Daily spin configuration not available' });
    }
    
    // Check if this is the first time spin
    // The first-time reward shares the respin's outcome id, so the client offers
    // a respin after it and the day stays open (time stays 0) for that respin.
    // A stored flag stops the first-time reward from repeating.
    const isFirstTimeSpin = spinData.timeOfLastSpinInMilliseconds === 0 && !db.hasHadFirstSpin(username);
    // One spin per day, as the client's CheckLastSpinTime allows; a respin
    // outcome doesn't count as the day's spin (it leaves the time alone).
    if (!isFirstTimeSpin && db.currentTaskDay() <= db.currentTaskDay(spinData.timeOfLastSpinInMilliseconds)) {
        return res.status(400).json({ code: 'ALREADY_SPUN_TODAY' });
    }
    
    let spinOutcomeId;
    let reward;
    // Whether this spin leaves the day open for one more spin: a won respin,
    // or the first-time spin (its outcome is the respin's, and the client
    // re-enables the wheel for it).
    let wonRespin = false;
    
    if (isFirstTimeSpin && dailySpinConfig.FirstTimeSpinReward) {
        // First time spin - give the special first time reward
        spinOutcomeId = dailySpinConfig.FirstTimeSpinReward.SpinOutcomeId;
        reward = { ...dailySpinConfig.FirstTimeSpinReward.Reward };
        wonRespin = spinOutcomeId === dailySpinConfig.RespinSpinOutcomeId;
        console.log(`[REWARD] ${username} first time spin, outcome: ${spinOutcomeId}`);
    } else {
        // Calculate weights for regular spin
        const chestWeight = dailySpinConfig.InitialChestWeight + 
            (spinData.numSpinsSinceReceivedChest || 0) * dailySpinConfig.ChestWeightIncreasePerSpin;
        const respinWeight = dailySpinConfig.InitialRespinWeight +
            (spinData.numSpinsSinceRespin || 0) * dailySpinConfig.RespinWeightIncreasePerSpin;
        
        const spinRewards = dailySpinConfig.SpinRewards || [];
        const totalRegularWeight = spinRewards.reduce((sum, sr) => sum + sr.Weight, 0);
        const totalWeight = totalRegularWeight + chestWeight + respinWeight;
        
        let roll = Math.random() * totalWeight;
        
        if (roll < chestWeight) {
            // Won a chest via spin (ChestSpinOutcomeId = 0)
            spinOutcomeId = dailySpinConfig.ChestSpinOutcomeId;
            reward = dailySpinConfig.DefaultReward ? { ...dailySpinConfig.DefaultReward } : { coins: 0, iglooSlots: 0 };
            spinData.numSpinsSinceReceivedChest = 0;
            spinData.numSpinsSinceRespin = (spinData.numSpinsSinceRespin || 0) + 1;
            console.log(`[REWARD] ${username} won chest via spin`);
        } else if (roll < chestWeight + respinWeight) {
            // Won a respin (free spin)
            spinOutcomeId = dailySpinConfig.RespinSpinOutcomeId;
            wonRespin = true;
            reward = dailySpinConfig.RespinReward ? { ...dailySpinConfig.RespinReward } : { coins: 50, iglooSlots: 0 };
            spinData.numSpinsSinceRespin = 0;
            spinData.numSpinsSinceReceivedChest = (spinData.numSpinsSinceReceivedChest || 0) + 1;
            console.log(`[REWARD] ${username} won respin`);
        } else {
            // Regular spin outcome
            roll -= (chestWeight + respinWeight);
            let selectedReward = null;
            
            for (const sr of spinRewards) {
                roll -= sr.Weight;
                if (roll <= 0) {
                    selectedReward = sr;
                    break;
                }
            }
            
            // Fallback to last reward if nothing selected
            if (!selectedReward && spinRewards.length > 0) {
                selectedReward = spinRewards[spinRewards.length - 1];
            }
            
            if (selectedReward) {
                spinOutcomeId = selectedReward.SpinOutcomeId;
                reward = { ...selectedReward.Reward };
            } else {
                // Ultimate fallback
                spinOutcomeId = 6;
                reward = { coins: 25, iglooSlots: 0 };
            }
            
            spinData.numSpinsSinceReceivedChest = (spinData.numSpinsSinceReceivedChest || 0) + 1;
            spinData.numSpinsSinceRespin = (spinData.numSpinsSinceRespin || 0) + 1;
        }
    }
    
    // Apply spin reward to player
    applyDailySpinReward(username, reward);
    
    // Update spin data
    if (!wonRespin) spinData.timeOfLastSpinInMilliseconds = Date.now();
    spinData.numPunchesOnCurrentChest = (spinData.numPunchesOnCurrentChest || 0) + 1;
    
    // Check for chest completion reward
    const currentChestId = spinData.currentChestId || 0;
    const chestDefinitions = dailySpinConfig.ChestDefinitions || [];
    const chestDef = chestDefinitions.find(c => c.ChestId === currentChestId) || 
                     chestDefinitions[Math.min(currentChestId, chestDefinitions.length - 1)];
    
    let chestReward = null;
    
    if (chestDef && spinData.numPunchesOnCurrentChest >= chestDef.NumPunchesPerChest) {
        // Player completed a chest! Determine the reward
        const numChestsReceived = spinData.numChestsReceivedOfCurrentChestId || 0;
        const nonRepeatableRewards = (chestDef.NonRepeatableChestRewards || []).filter(r => !r.IsMemberOnly || isMember);
        const repeatableRewards = (chestDef.RepeatableChestRewards || []).filter(r => !r.IsMemberOnly || isMember);
        
        // Check if player should get first time reward for this chest level
        const isFirstChestOfLevel = numChestsReceived === 0;
        
        if (isFirstChestOfLevel && chestDef.FirstTimeClaimedReward) {
            // First time opening this chest level - give first time reward
            chestReward = { ...chestDef.FirstTimeClaimedReward };
            console.log(`[REWARD] ${username} first time chest ${currentChestId} reward`);
        } else if (nonRepeatableRewards.length > numChestsReceived && numChestsReceived < nonRepeatableRewards.length) {
            // Give non-repeatable reward based on how many chests of this level opened
            const rewardEntry = nonRepeatableRewards[numChestsReceived];
            if (rewardEntry) {
                chestReward = { ...rewardEntry.Reward };
                console.log(`[REWARD] ${username} non-repeatable chest ${currentChestId} reward #${numChestsReceived}`);
            }
        } else if (repeatableRewards.length > 0) {
            // Give random repeatable reward
            const randomIndex = Math.floor(Math.random() * repeatableRewards.length);
            chestReward = { ...repeatableRewards[randomIndex].Reward };
            console.log(`[REWARD] ${username} repeatable chest ${currentChestId} reward`);
        }
        
        // Fallback if no reward found
        if (!chestReward) {
            chestReward = { coins: 100, iglooSlots: 0 };
            console.log(`[REWARD] ${username} fallback chest reward`);
        }
        
        // Apply chest reward
        applyDailySpinReward(username, chestReward);
        
        // Update chest tracking
        spinData.numPunchesOnCurrentChest = 0;
        spinData.numChestsReceivedOfCurrentChestId = numChestsReceived + 1;
        
        // Level up chest after NumChestsToNextLevel of same type
        const chestsToNextLevel = chestDef.NumChestsToNextLevel || 3;
        if (chestsToNextLevel > 0 && spinData.numChestsReceivedOfCurrentChestId >= chestsToNextLevel) {
            // Move to next chest level (max is 5 = Eternal)
            if (currentChestId < 5) {
                spinData.currentChestId = currentChestId + 1;
                spinData.numChestsReceivedOfCurrentChestId = 0;
                console.log(`[REWARD] ${username} leveled up to chest ${spinData.currentChestId}`);
            }
        }
    }
    
    db.saveDailySpinData(username, spinData);
    if (isFirstTimeSpin) db.markFirstSpinDone(username);
    
    console.log(`[REWARD] ${username} spin outcome: ${spinOutcomeId}, reward: ${JSON.stringify(reward)}`);
    
    // Response: ClaimDailySpinRewardResponse
    // Ensure reward has required fields for client
    const finalReward = normalizeRewardForClient(reward);
    const response = { spinOutcomeId, reward: finalReward };
    
    if (chestReward) {
        response.chestReward = normalizeRewardForClient(chestReward);
    }
    
    res.json(response);
});

/**
 * Apply daily spin reward to player (handles the specific reward format from DailySpin.json)
 */
function applyDailySpinReward(username, reward) {
    if (!reward) return;
    
    if (reward.coins) {
        db.addPlayerCoins(username, reward.coins);
    }
    
    if (reward.mascotXP) {
        for (const [mascot, rawXp] of Object.entries(reward.mascotXP)) {
            const currentXp = db.getMascotXP(username)[mascot] || 0;
            const newXp = addXpToInternal(mascot, rawXp, currentXp);
            db.setMascotXP(username, mascot, newXp);
            console.log(`[REWARD] Daily Spin XP: ${mascot} ${rawXp} raw XP -> ${newXp} internal (was ${currentXp})`);
        }
    }
    
    if (reward.consumables) {
        for (const [consumableType, quantity] of Object.entries(reward.consumables)) {
            db.addConsumable(username, consumableType, quantity);
        }
    }
    
    if (reward.equipmentInstances) {
        for (const equipment of reward.equipmentInstances) {
            const equipmentId = generateEquipmentId();
            db.saveEquipment(username, {
                equipmentId: equipmentId,
                definitionId: equipment.definitionId,
                dateTimeCreated: Date.now(),
                parts: equipment.parts || []
            });
            db.addEquipmentTemplate(username, equipment.definitionId);
        }
    }
    
    if (reward.decorationInstances) {
        for (const [definitionId, quantity] of Object.entries(reward.decorationInstances)) {
            const decorationId = {
                definitionId: parseInt(definitionId),
                type: 0,  // Default decoration type
                customId: null
            };
            db.addDecoration(username, decorationId, quantity);
        }
    }
    
    if (reward.fabrics) {
        for (const fabricId of reward.fabrics) {
            db.addFabric(username, fabricId);
        }
    }
}

/**
 * Normalize reward object to ensure all expected client fields exist
 * Only includes fields that have values - JSON.stringify will omit undefined fields anyway
 */
function normalizeRewardForClient(reward) {
    if (!reward) return { coins: 0, iglooSlots: 0 };
    
    const normalized = {
        coins: reward.coins || 0,
        iglooSlots: reward.iglooSlots || 0
    };
    
    // Only add optional fields if they have values
    if (reward.mascotXP && Object.keys(reward.mascotXP).length > 0) {
        normalized.mascotXP = reward.mascotXP;
    }
    if (reward.consumables && Object.keys(reward.consumables).length > 0) {
        normalized.consumables = reward.consumables;
    }
    if (reward.equipmentInstances && reward.equipmentInstances.length > 0) {
        normalized.equipmentInstances = reward.equipmentInstances;
    }
    if (reward.decorationInstances && Object.keys(reward.decorationInstances).length > 0) {
        normalized.decorationInstances = reward.decorationInstances;
    }
    if (reward.fabrics && reward.fabrics.length > 0) {
        normalized.fabrics = reward.fabrics;
    }
    
    return normalized;
}

/**
 * POST /reward/v1/claimQuickNotification
 * Claim quick notification reward
 * 
 * Response: ClaimRewardResponse { reward }
 */
router.post('/reward/v1/claimQuickNotification', (req, res) => {
    const { swid, username } = req.player;
    console.log(`[REWARD] ${username} claiming quick notification reward`);
    
    // Default quick notification reward, once a day.
    if (!db.claimDaily(username, 'quickNotification')) {
        return res.json({ reward: {} });
    }
    const reward = {
        coins: 25,
        mascotXP: { AuntArctic: 10 }
    };
    
    applyRewards(username, reward);
    
    console.log(`[REWARD] ${username} granted quick notification reward`);
    
    // Response: ClaimRewardResponse
    res.json({ reward });
});

/**
 * POST /reward/v1/exchangeall
 * Exchange all collectible currencies for coins
 * 
 * Response: RewardGrantedResponse { assets }
 */
router.post('/reward/v1/exchangeall', (req, res) => {
    const { swid, username } = req.player;
    console.log(`[REWARD] ${username} exchanging all collectibles for coins`);
    
    const assets = db.getPlayerAssets(username);
    const collectibles = assets.collectibleCurrencies || {};
    const exchangeRates = config.collectibleExchangeRates || {};
    
    // Calculate total coins using exchange rates
    let totalCoins = 0;
    for (const [currency, amount] of Object.entries(collectibles)) {
        const exchangeRate = exchangeRates[currency] || 1.0;
        const coinsForThisCurrency = Math.ceil(exchangeRate * amount);
        totalCoins += coinsForThisCurrency;
        console.log(`[REWARD] ${currency}: ${amount} × ${exchangeRate} = ${coinsForThisCurrency} coins`);
        // Clear the collectible currency
        db.addCollectibleCurrency(username, currency, -amount);
    }
    
    if (totalCoins > 0) {
        db.addPlayerCoins(username, totalCoins);
        console.log(`[REWARD] ${username} exchanged collectibles for ${totalCoins} coins`);
    }
    
    // Response: RewardGrantedResponse
    res.json({ 
        assets: db.getPlayerAssets(username) 
    });
});

/**
 * GET /reward/v1/calculateexchangeall
 * Calculate exchange value for all collectibles
 * 
 * Response: RewardCalculatedResponse { coins }
 */
router.get('/reward/v1/calculateexchangeall', (req, res) => {
    const { swid, username } = req.player;
    console.log(`[REWARD] ${username} calculating exchange value`);
    
    const assets = db.getPlayerAssets(username);
    const collectibles = assets.collectibleCurrencies || {};
    const exchangeRates = config.collectibleExchangeRates || {};
    
    // Calculate total coins using exchange rates
    let totalCoins = 0;
    for (const [currency, amount] of Object.entries(collectibles)) {
        const exchangeRate = exchangeRates[currency] || 1.0;
        const coinsForThisCurrency = Math.ceil(exchangeRate * amount);
        totalCoins += coinsForThisCurrency;
        console.log(`[REWARD] ${currency}: ${amount} × ${exchangeRate} = ${coinsForThisCurrency} coins`);
    }
    
    console.log(`[REWARD] Exchange value: ${totalCoins} coins`);
    
    // Response: RewardCalculatedResponse
    res.json({ 
        coins: totalCoins 
    });
});

// applyRewards is also used by server.ts's /api/internal/grant-reward.
export default router;
export { applyRewards, respawnReady };
