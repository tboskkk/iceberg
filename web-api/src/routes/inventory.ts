/**
 * Inventory Routes
 * 
 * Handles equipment inventory and saved outfits.
 * 
 * Endpoints:
 * - GET    /inventory/v1/equipment              - Get player's custom equipment (GetInventoryOperation)
 * - POST   /inventory/v1/equipment              - Create new custom equipment (CreateCustomEquipmentOperation)
 * - DELETE /inventory/v1/equipment/:equipmentId - Delete custom equipment (DeleteCustomEquipmentOperation)
 * - GET    /inventory/v1/outfits                - Get saved outfit slots (GetSavedOutfitsOperation)
 * - POST   /inventory/v1/outfit                 - Save outfit to slot (SaveSavedOutfitOperation)
 * - DELETE /inventory/v1/outfit/:outfitSlot     - Delete saved outfit (DeleteSavedOutfitOperation)
 */

import express from "express";
const router = express.Router();
import * as db from "../database.ts";
import { generateEquipmentId } from "../utils/session.ts";
import { templateCost } from "../utils/prices.ts";
import { NOT_ENOUGH_COINS } from "../utils/counts.ts";

// ========== EQUIPMENT ENDPOINTS ==========

/**
 * GET /inventory/v1/equipment
 * Get player's custom equipment
 * 
 * Response: CustomEquipment[]
 */
router.get('/inventory/v1/equipment', (req, res) => {
    const { swid, username } = req.player;
    console.log(`[INVENTORY] ${username} requested equipment`);

    db.grantProgressionEquipment(username);
    const equipment = db.getEquipment(username);
    
    console.log(`[INVENTORY] Returning ${equipment.length} equipment items`);
    res.json(equipment);
});

/**
 * POST /inventory/v1/equipment
 * Create custom equipment
 * 
 * Request: CustomEquipment { definitionId, parts[] }
 * Response: CreateEquipmentResponse { equipmentId, assets }
 */
router.post('/inventory/v1/equipment', (req, res) => {
    const { swid, username } = req.player;
    console.log(`[INVENTORY] ${username} creating equipment`);
    
    // Making clothing costs the template's coins (the client's offline mode
    // subtracts the same), and the server picks the id, as the client's
    // offline mode does too.
    const definitionId = Number(req.body?.definitionId);
    const cost = templateCost(definitionId);
    if (cost === null) {
        console.log(`[INVENTORY] ${username} tried to create equipment from template ${req.body?.definitionId}, which is not a clothing designer template`);
        return res.status(400).json({ code: 1, message: 'UNKNOWN_TEMPLATE' });
    }
    if (db.getPlayerCoins(username) < cost) return res.status(400).json({ code: NOT_ENOUGH_COINS });
    const newEquipment = {
        equipmentId: generateEquipmentId(),
        dateTimeCreated: Date.now(),
        definitionId,
        parts: Array.isArray(req.body?.parts) ? req.body.parts : [],
    };
    while (!db.saveEquipment(username, newEquipment)) newEquipment.equipmentId = generateEquipmentId();
    if (cost > 0) db.addPlayerCoins(username, -cost);

    // Ensure the template is owned (so item shows in closet)
    if (newEquipment.definitionId) {
        db.addEquipmentTemplate(username, newEquipment.definitionId);
    }
    
    console.log(`[INVENTORY] ${username} created equipment ID ${newEquipment.equipmentId}, definitionId=${newEquipment.definitionId}`);
    
    // Response: CreateEquipmentResponse
    res.json({
        equipmentId: newEquipment.equipmentId,
        assets: db.getPlayerAssets(username)
    });
});

/**
 * DELETE /inventory/v1/equipment/:equipmentId
 * Delete custom equipment
 * 
 * Response: CustomEquipmentId { equipmentId }
 */
router.delete('/inventory/v1/equipment/:equipmentId', (req, res) => {
    const equipmentId = parseInt(req.params.equipmentId);
    const { swid, username } = req.player;
    
    console.log(`[INVENTORY] ${username} deleting equipment ${equipmentId}`);
    
    db.deleteEquipment(username, equipmentId);
    
    // Response: CustomEquipmentId
    res.json({ 
        equipmentId: equipmentId 
    });
});

// ========== SAVED OUTFITS ENDPOINTS ==========

/**
 * GET /inventory/v1/outfits
 * Get saved outfit slots
 * 
 * Response: SavedOutfit[] - array of { outfitSlot, parts[], colour, hasColour }
 */
router.get('/inventory/v1/outfits', (req, res) => {
    const { swid, username } = req.player;
    console.log(`[INVENTORY] ${username} requested saved outfits`);
    
    const savedOutfits = db.getSavedOutfits(username);
    
    console.log(`[INVENTORY] Returning ${savedOutfits.length} saved outfits`);
    res.json(savedOutfits);
});

/**
 * POST /inventory/v1/outfit
 * Save outfit to a slot
 * 
 * Request: SavedOutfit { outfitSlot, parts[], colour, hasColour }
 * Response: SavedOutfitResponse { outfitSlot }
 */
router.post('/inventory/v1/outfit', (req, res) => {
    const { swid, username } = req.player;
    const outfitSlot = Number(req.body?.outfitSlot);
    if (!Number.isSafeInteger(outfitSlot) || outfitSlot < 0) {
        return res.status(400).json({ code: 1, message: 'INVALID_OUTFIT_SLOT' });
    }
    
    console.log(`[INVENTORY] ${username} saving outfit to slot ${outfitSlot}`);
    
    const colour = req.body?.hasColour ? Number(req.body?.colour) : null;
    db.saveSavedOutfit(username, outfitSlot, Array.isArray(req.body?.parts) ? req.body.parts : [], colour);
    
    // Response: SavedOutfitResponse
    res.json({
        outfitSlot: outfitSlot
    });
});

/**
 * DELETE /inventory/v1/outfit/:outfitSlot
 * Delete saved outfit from slot
 * 
 * Response: SavedOutfitResponse { outfitSlot }
 */
router.delete('/inventory/v1/outfit/:outfitSlot', (req, res) => {
    const outfitSlot = Number(req.params.outfitSlot);
    const { swid, username } = req.player;
    if (!Number.isSafeInteger(outfitSlot) || outfitSlot < 0) {
        return res.status(400).json({ code: 1, message: 'INVALID_OUTFIT_SLOT' });
    }
    
    console.log(`[INVENTORY] ${username} deleting saved outfit from slot ${outfitSlot}`);
    
    db.deleteSavedOutfit(username, outfitSlot);
    
    // Response: SavedOutfitResponse
    res.json({
        outfitSlot: outfitSlot
    });
});

export default router;
