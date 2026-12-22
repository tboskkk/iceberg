# Signed Responses

Every `SignedResponse` the web API and the SmartFox server send now carries a real signature instead of a placeholder (`mock_signature`, `server_signature`, `server_signature_<time>` or `""`).

## Format

```json
{
  "goodUntil": 1797260000000,
  "signature": "<nonce>.<mac>",
  "swid": "{player swid}",
  "data": { }
}
```

| Field | Meaning |
|---|---|
| `goodUntil` | Expiry, in Unix milliseconds |
| `signature` | A random 16-byte nonce, a `.`, then an HMAC-SHA256, both base64url |
| `swid` | The player the response was issued to (`""` if there is none) |
| `data` | The payload |

The MAC is taken over:

```
JSON.stringify([purpose, swid, goodUntil, nonce, canonicalJson(data)])
```

- **`purpose`** says what the response is for (see the table below), so a signature made for one kind of response can't be passed off as another.
- **`canonicalJson`** writes object keys in sorted order and leaves out `undefined` values. A response still checks out after the client re-serializes it with LitJson in a different key order. Non-finite numbers can't be signed.
- **The key** is `HMAC-SHA256(signingKey(), "iceberg signed response v1")`. `signingKey()` is the key both servers already share for join signatures (`JOIN_SIGNING_KEY` / `INTERNAL_SECRET`), so there's no new setting.

## Code

The two files below contain the same code apart from their import path. They must stay identical, or signatures made by one server won't check out on the other.

| Server | File |
|---|---|
| web-api | `web-api/src/utils/signedResponse.ts` |
| smartfox-server | `smartfox-server/src/signed-response.ts` |

Both export:

- `signResponse(purpose, swid, data, validMs = 1h)` returns the signed object.
- `checkResponse(purpose, signed, swid, maxValidMs = 1h)` returns `{ ok: true, data }` or `{ ok: false, why }`. `why` is one of:
  - `no signature`
  - `not the player's swid`
  - `bad goodUntil`
  - `bad signature`
  - `expired`

  The MAC is compared in constant time. Clocks may differ by up to 30 seconds. A `goodUntil` further ahead than `maxValidMs` is refused.
- `canonicalJson(value)`.

## Where it's used

| Purpose | Signed by | Where | Checked |
|---|---|---|---|
| `api` | web-api | `utils/response.ts` `signedResponse()`: quests, tasks, player, igloo, minigame, Disney Store, tube, consumable routes | No, it only goes to the client |
| `room-reward` | SmartFox | `handlers/pickup.ts` (`reward.room`), valid for 5 minutes | **Yes**: `web-api/src/routes/reward.ts` `POST /reward/v1/room` |
| `reward` | SmartFox | `reward-push.ts`, `handlers/quest.ts` (starter pack), `handlers/consumables.ts` (world-object coins) | No, it only goes to the client |
| `quest-objectives` | SmartFox | `handlers/quest.ts` | No, it only goes to the client |
| `transient` | SmartFox | `transient-data.ts` (`zone.transfer`) | No. Login restores this state from the server's own saved copy. |
| `in-world-state` | SmartFox | `handlers/validation.ts` (`validate.state`), valid for 5 minutes | No, it only goes to the client |

These existing signatures are unchanged and still use their own modules:

- Join room data (`joinSignature.ts` / `join-signature.ts`)
- Chat (`chatSignature.ts` / `chat-signature.ts`)
- Consumables (`consumableSignature.ts` / `consumable-signature.ts`)

### Room pickups

1. A player picks up coins or collectibles, and SmartFox sends `reward.room` with a `room-reward` signed response for the player's SWID.
2. The client (`RewardService.onRoomRewardsReceived` → `AddRoomRewardsOperation`) posts that object unchanged to `/reward/v1/room`.
3. web-api calls `checkResponse("room-reward", req.body, req.player.swid, 5 min)`. If the check fails, it logs why and returns the player's current assets without granting anything. If it passes, the existing pickup checks run as before: known room, known paths, respawn cooldowns.

A modified client can no longer claim pickups in a room it was never in, because only SmartFox can produce a valid `room-reward` signature.

## Other changes in this update

- The seven copies of `signedResponse()` in the route files (`chat`, `game`, `consumable`, `disneystore`, `igloo`, `minigame`, `tube`) were removed in favour of the shared one in `utils/response.ts`.
- The debug line in `/reward/v1/room` that logged raw request bodies was removed.

## Deploying

- **Update both servers together.** web-api refuses room pickups from an older SmartFox server that still sends `signature: ""`.
- **Unsigned dev logins:** with `SFS_ALLOW_UNSIGNED_LOGIN` on, sessions may not have a real SWID, so their room pickups are refused.
- **Adding a new signed response:** pick a new `purpose` (lowercase letters and `-`, up to 32 characters), sign with `signResponse`, and check with `checkResponse` using the same purpose wherever a server reads it back.
