// Permissions table: role ordering, extras, owner-only actions, deny by default.
import { makeChecker } from "../../tools/lib/harness.ts";
import { ACTIONS, can, isRole, IN_GAME_ROLE, ROLE_RANK } from "../shared/permissions.ts";

const { check, finish } = makeChecker();

check(can("moderator", [], "dashboard.view") === true, "moderator can view the dashboard");
check(can("moderator", [], "audit.view") === false, "moderator can't view the audit log");
check(can("moderator", ["audit.view"], "audit.view") === true, "an extra grants audit.view to a moderator");
check(can("admin", ["staff.edit"], "staff.edit") === false, "extras can't grant owner-only actions");
check(can("owner", [], "staff.edit") === true, "owner can edit staff");
check(can("owner", [], "nope.unknown") === false, "unknown action is denied, even for owner");
check(can("owner", ["nope.unknown"], "nope.unknown") === false, "an extra can't create an unknown action");
check(can("admin", [], "toString") === false && can("owner", [], "__proto__") === false, "prototype keys are not actions");
check(IN_GAME_ROLE.owner === "admin" && IN_GAME_ROLE.admin === "admin" && IN_GAME_ROLE.moderator === "moderator", "in-game role mapping");
check(ROLE_RANK.moderator < ROLE_RANK.admin && ROLE_RANK.admin < ROLE_RANK.owner, "role ordering");
check(isRole("admin") && !isRole("player") && !isRole("toString") && !isRole(undefined), "isRole");
check(Object.keys(ACTIONS).sort().join() === "audit.verify,audit.view,cdn.edit,cdn.view,dashboard.view,role.sync,staff.edit,staff.view", "exactly the core actions");
check(ACTIONS["staff.edit"]!.destructive && ACTIONS["role.sync"]!.destructive && !ACTIONS["dashboard.view"]!.destructive, "destructive flags");
check(can("admin", [], "cdn.view") && !can("moderator", [], "cdn.view") && !can("admin", [], "cdn.edit") && !can("admin", ["cdn.edit"], "cdn.edit") && can("owner", [], "cdn.edit") && ACTIONS["cdn.edit"]!.destructive, "cdn.view is admin, cdn.edit is owner-only and destructive");

finish();
