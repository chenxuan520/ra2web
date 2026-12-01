import { UnitData, Vector2, ZoneType } from "../../../../game-api";
import { MissionContext, SupabotContext } from "../../common/context";
import { isObservedLivingUnit } from "../../common/observedUnit";
import { DebugLogger } from "../../common/utils";
import { BASE_RESERVE_CONSCRIPT_PRIORITY, getBasicInfantryBudget } from "../../../strategy/basicInfantryBudget";
import { Mission, noop, requestUnits } from "../mission";
import { MissionController } from "../missionController";
import { CombatSquad } from "./squads/combatSquad";

const CAPTURE_WARNING_DISTANCE = 4; // Tiles from the building's footprint.

/** A small standing infantry reserve buys time for the first miners and tanks. */
export class BaseReserveMission extends Mission {
    private squad?: CombatSquad;

    constructor(logger: DebugLogger) { super("baseReserve", logger); }

    _onAiUpdate(context: MissionContext) {
        const { game, player, matchAwareness } = context;
        const start = game.getPlayerData(player.name).startLocation;
        const forward = matchAwareness.getMainRallyPoint().clone().sub(start);
        if (forward.length() > 4) forward.multiplyScalar(4 / forward.length());
        const rally = start.clone().add(forward);
        rally.set(Math.round(rally.x), Math.round(rally.y));

        const anchors = game.getVisibleUnits(player.name, "self", rules => rules.constructionYard || rules.refinery || rules.weaponsFactory)
            .map(id => game.getUnitData(id)).filter((unit): unit is UnitData => !!unit);
        const visibleEnemies = game.getVisibleUnits(player.name, "enemy").map(id => game.getUnitData(id));
        const homeThreats = visibleEnemies.filter((unit): unit is UnitData =>
            !!unit && unit.rules.isSelectableCombatant && !unit.rules.harvester &&
            (anchors.some(anchor => new Vector2(unit.tile.rx, unit.tile.ry).distanceTo(new Vector2(anchor.tile.rx, anchor.tile.ry)) <= 22) ||
             new Vector2(unit.tile.rx, unit.tile.ry).distanceTo(start) <= 22));
        const nearestThreat = homeThreats.length ? [...homeThreats].sort((a, b) =>
            new Vector2(a.tile.rx, a.tile.ry).distanceTo(rally) - new Vector2(b.tile.rx, b.tile.ry).distanceTo(rally) || a.id - b.id)[0] : undefined;

        this.squad ??= new CombatSquad(rally, rally, 8, true);
        if (nearestThreat) {
            this.squad.setAttackArea(new Vector2(nearestThreat.tile.rx, nearestThreat.tile.ry));
            this.squad.setDefensiveRadius(22);
        } else {
            this.squad.setAttackArea(rally);
            this.squad.setDefensiveRadius(8);
        }
        const captureThreats = context.difficulty === "brutal" && this.getUnitIds().length > 0
            ? visibleEnemies.filter(isObservedLivingUnit).filter(unit =>
                unit.rules.engineer && unit.zone === ZoneType.Ground && !unit.onBridge &&
                anchors.some(anchor => {
                    if (!isObservedLivingUnit(anchor) || !anchor.rules.capturable ||
                        !(anchor.rules.constructionYard || anchor.rules.weaponsFactory)) return false;
                    const dx = Math.max(anchor.tile.rx - unit.tile.rx, unit.tile.rx - anchor.tile.rx - anchor.foundation.width + 1, 0);
                    const dy = Math.max(anchor.tile.ry - unit.tile.ry, unit.tile.ry - anchor.tile.ry - anchor.foundation.height + 1, 0);
                    return dx * dx + dy * dy <= CAPTURE_WARNING_DISTANCE ** 2;
                })).sort((a, b) => a.id - b.id)
            : undefined;
        this.squad.onAiUpdate(context, this, this.logger, undefined, captureThreats);
        const factories = game.getVisibleUnits(player.name, "self", rules => rules.weaponsFactory).length;
        const core = game.getVisibleUnits(player.name, "self", rules => ["HTNK", "MTNK", "MGTK", "APOC", "SREF"].includes(rules.name)).length;
        if (context.difficulty === "brutal" && (factories === 0 || core < 1) && homeThreats.length === 0) {
            return noop();
        }
        const available = context.player.production.getAvailableObjects();
        const infantry = available.find(rules => rules.name === "E1" || rules.name === "E2");
        if (!infantry) return noop();
        const desired = getBasicInfantryBudget(infantry.name, context.difficulty).reserve;
        if (this.getUnitIds().length >= desired) return noop();
        const owned = game.getVisibleUnits(player.name, "self", rules => rules.name === infantry.name).length;
        // Other defensive missions may temporarily borrow this reserve. Do not
        // replace borrowed soldiers with an unbounded stream of reinforcements.
        if (this.getMissingUnits(game, { [infantry.name]: desired }).length && owned < desired) {
            return requestUnits({ [infantry.name]: infantry.name === "E2" ? BASE_RESERVE_CONSCRIPT_PRIORITY : 12 });
        }
        return requestUnits({ [infantry.name]: 1 });
    }

    isUnitsLocked() { return true; }
    getPriority() { return 12; }
    getGlobalDebugText() { return this.squad?.getGlobalDebugText() ?? "base reserve"; }
}

export function ensureBaseReserve(context: SupabotContext, missions: MissionController, logger: DebugLogger) {
    if (context.difficulty === "brutal") missions.addMission(new BaseReserveMission(logger));
}
