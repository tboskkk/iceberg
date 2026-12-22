# Glacier Chat Commands

- [How commands work](#how-commands-work)
- [Command reference](#command-reference)
  - [Info](#info)
  - [Moderation](#moderation)
  - [Party games and minigames](#party-games-and-minigames)
  - [Economy](#economy)
  - [Parties](#parties)
  - [Server](#server)
  - [Roles](#roles)

## How commands work

Glacier has 18 staff commands, typed into in-game chat with a `:` prefix. Only moderators and admins can use them: for everyone else, `:` text is ordinary chat.

- **Format:** `:` + a name of two or more letters (hyphens allowed, e.g. `:admin-alert`), then arguments separated by spaces. Emoticons like `:)` and `:D` stay chat.
- **Roles:** player < moderator < admin. Admins can run every command; moderators only the ones marked Moderator below. Roles come from the web API and need a signed login.
- **Replies:** results appear as a system bubble over your own penguin, and errors as a system error bubble. A command you lack the role for replies "Unknown command".
- **`[user]`:** an optional username argument. Leave it out and the command targets you.
- **Logging:** every command run is written to the SmartFox server log with the account name and arguments.

Source: `smartfox-server/src/commands/` (the table is built in `index.ts`).

## Command reference

### Info

| Command | Role | What it does |
| --- | --- | --- |
| `:help` | Moderator | Lists the usage line of every command your role can run. |
| `:online` | Moderator | Shows how many players are online and their account names. |
| `:find <user>` | Moderator | Shows which room a player is in. |

### Moderation

| Command | Role | What it does |
| --- | --- | --- |
| `:kick <user>` | Moderator | Disconnects a player with the kick reason. |
| `:mute <user> [minutes]` | Moderator | Mutes a player for 1–1440 minutes (default 10). The mute is saved in the web API. If it can't be saved, it lasts until the next restart. |
| `:unmute <user>` | Moderator | Lifts a mute. Works on offline players while their mute is cached. |

You can't kick or mute yourself, or anyone whose role is equal to or higher than yours. A moderator can't lift or shorten a mute set by an admin.

### Party games and minigames

| Command | Role | What it does |
| --- | --- | --- |
| `:dancebattle` | Moderator | Opens a Dance Battle lobby in your room. It appears at the Town stage. |
| `:tuberace red\|blue` | Moderator | Opens the Red or Blue tube race lobby. Mt Blizzard only. |
| `:crateco` | Moderator | Starts Crate Co targets now. Mt Blizzard only. |

Each one fails if a lobby or game is already running in that room.

### Economy

| Command | Role | What it does |
| --- | --- | --- |
| `:ac <coins> [user]` | Admin | Gives 1–1,000,000 coins. |
| `:ai <type> <id> [user]` | Admin | Gives an item. Types: `equipment`, `durable`, `tube`, `decal`, `fabric`, `emote`, `colour`. |

The grant is saved in the web API first, then shows in the player's game as a reward. `equipment` grants an instance, so it appears in My Stuff. `emote` and `colour` take string ids, and the other types take numbers.

### Parties

| Command | Role | What it does |
| --- | --- | --- |
| `:admin-party` | Admin | Shows the current party mode and the active parties. |
| `:admin-party <party>` | Admin | Forces that party on. An unknown name lists the valid ones. |
| `:admin-party auto` | Admin | Goes back to the scheduled parties. |
| `:admin-party none` | Admin | Turns all parties off. |

### Server

| Command | Role | What it does |
| --- | --- | --- |
| `:admin-alert <text>` | Admin | Shows a popup to every player (up to 500 characters). SFS2X clients also get a chat bubble. |
| `:admin-swre-restart [seconds]` | Admin | Restarts the server after 1–86,400 seconds (default 30). It announces each whole minute, then 30, 10 and 3 seconds. Without the supervisor (`ICEBERG_SUPERVISED=1`), the server stops instead. |
| `:admin-swre-restart cancel` | Admin | Cancels a scheduled restart and tells everyone. |
| `:clear-cfc` or `:clear cfc` | Admin | Resets the Coins for Change total to 0 and replies with the old total. This also clears every player's own donated amount. |

### Roles

| Command | Role | What it does |
| --- | --- | --- |
| `:promote <user> moderator\|admin` | Admin | Sets a player's role. Works for offline players, and applies at once for online ones. |
| `:demote <user>` | Admin | Sets a player back to player. |

You can't change your own role, or that of an admin listed in `STAFF_ADMINS`.
