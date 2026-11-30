import { isObservedLivingUnit } from "../../common/observedUnit";
import { ObjectType, OrderType, QueueType, UnitData, Vector2, ZoneType } from "../../../../game-api";
import { MissionContext, SupabotContext } from "../../common/context";
import { DebugLogger, isOwnedByNeutral } from "../../common/utils";
import { BatchableAction } from "../actionBatcher";
import { Mission, MissionAction, noop, requestUnits } from "../mission";
import { MissionController } from "../missionController";
import { estimatedDefenseRange, isArmedEnemyStructure } from "../../common/enemyIntel";
import { isSovietCountry } from "../../../strategy/basicInfantryBudget";

const posOf = (u: { tile: { rx: number; ry: number } }) => new Vector2(u.tile.rx, u.tile.ry);

/**
 * Soviet Terror Drone (`TERROR`) surgical hunter:
 * Strictly capped at 1 active drone after core tank & harvester economy are established (`core >= 3, miners >= 2`),
 * max 2 drones total per match so we never starve Rhino production.
 * Hunts exposed enemy harvesters, isolated siege vehicles (`V3`, `SREF`), and enemy scout dogs.
 */
export class TerrorDroneMission extends Mission {
    private lastCheckTick = -Infinity;
    private lastOrders = new Map<number, { targetId?: number; tick: number }>();
    private totalProduced = 0;
    private hadDrone = false;

    constructor(logger: DebugLogger) {
        super("terrorDroneHunter", logger);
    }

    getPriority(): number {
        return 34;
    }

    isUnitsLocked(): boolean {
        return true;
    }

    getGlobalDebugText(): string {
        return "terror drone harvester hunter";
    }

    _onAiUpdate(context: MissionContext): MissionAction {
        if (context.difficulty !== "brutal") return noop();
        const { game, player, matchAwareness, actionBatcher } = context;
        const playerData = game.getPlayerData(player.name);
        if (!isSovietCountry(playerData.country?.name)) return noop();

        const tick = game.getCurrentTick();
        const drones = this.getUnitsOfTypes(game, "TERROR").filter((u) => u.hitPoints > 0 && !u.isWarpedOut);
        if (drones.length > 0 && !this.hadDrone) {
            this.hadDrone = true;
            this.totalProduced++;
        } else if (drones.length === 0 && this.hadDrone) {
            this.hadDrone = false;
        }

        if (drones.length > 0 && tick >= this.lastCheckTick + 12) {
            this.lastCheckTick = tick;
            const enemies = game
                .getVisibleUnits(player.name, "enemy")
                .map((id) => game.getUnitData(id))
                .filter((u): u is UnitData => isObservedLivingUnit(u) && !isOwnedByNeutral(u));

            const towers = enemies.filter((e) => isArmedEnemyStructure(e));
            const towerRisk = (pt: Vector2): number => {
                let risk = 0;
                for (const t of towers) {
                    const r = estimatedDefenseRange(t, game);
                    const d = pt.distanceTo(posOf(t));
                    if (r > 0 && d <= r + 2) risk += 100;
                }
                return risk;
            };

            for (const drone of drones) {
                const origin = posOf(drone);
                // Priority 1: Kill nearby enemy dogs/engineers/spies near home
                // Priority 2: Infect isolated enemy harvesters (especially non-chrono HARV, or CMIN far from depot)
                // Priority 3: Infect isolated V3 / Prism / Tank outside tower cover
                const target = enemies
                    .filter((e) => {
                        if (e.zone === ZoneType.Air || (e.type as any) === ObjectType.Building) return false;
                        if ((e.type as any) === ObjectType.Infantry) {
                            return ["DOG", "ADOG", "ENGINEER", "SENGINEER", "SPY"].includes(e.name) && origin.distanceTo(posOf(e)) <= 18;
                        }
                        return towerRisk(posOf(e)) === 0;
                    })
                    .map((e) => {
                        const pt = posOf(e);
                        let score = 0;
                        if (e.name === "HARV") score += 320;
                        else if (e.rules.harvester) score += 230;
                        else if (["V3", "SREF", "MGTK"].includes(e.name)) score += 250;
                        else if (["ENGINEER", "SENGINEER", "SPY"].includes(e.name)) score += 260;
                        else if (["DOG", "ADOG"].includes(e.name)) score += 160;
                        else score += 110;

                        // Penalize targets clustered with >= 3 enemy infantry that shoot the drone
                        const nearbyInf = enemies.filter(
                            (other) => (other.type as any) === ObjectType.Infantry && posOf(other).distanceTo(pt) <= 5,
                        ).length;
                        score -= nearbyInf * 45;
                        score -= origin.distanceTo(pt) * 1.5;
                        return { e, score };
                    })
                    .filter((x) => x.score > 20)
                    .sort((a, b) => b.score - a.score || a.e.id - b.e.id)[0]?.e;

                if (target) {
                    const prev = this.lastOrders.get(drone.id);
                    if (!prev || prev.targetId !== target.id || (drone.isIdle && tick >= prev.tick + 30)) {
                        actionBatcher.push(BatchableAction.toTargetId(drone.id, OrderType.Attack, target.id));
                        this.lastOrders.set(drone.id, { targetId: target.id, tick });
                    }
                } else {
                    const rally = matchAwareness.getMainRallyPoint();
                    if (origin.distanceTo(rally) > 6 && drone.isIdle) {
                        actionBatcher.push(BatchableAction.toPoint(drone.id, OrderType.Move, rally));
                        this.lastOrders.set(drone.id, { targetId: undefined, tick });
                    }
                }
            }
            return noop();
        }

        if (drones.length > 0 || this.totalProduced >= 2) return noop();

        const available = player.production.getAvailableObjects(QueueType.Vehicles);
        const droneRule = available.find((r) => r.name === "TERROR");
        if (!droneRule) return noop();

        const harvesters = game.getVisibleUnits(player.name, "self", (r) => r.harvester).length;
        const core = game.getVisibleUnits(player.name, "self", (r) => ["HTNK", "APOC"].includes(r.name)).length;
        const hasTargets = game
            .getVisibleUnits(player.name, "enemy")
            .map((id) => game.getUnitData(id))
            .some(
                (e) =>
                    !!e &&
                    (e.rules?.harvester || ((e.type as any) === ObjectType.Vehicle && e.rules?.isSelectableCombatant)),
            );

        const committed = player.production.getQueueData(QueueType.Vehicles).items.some((i) => i.rules.name === "TERROR");
        if (committed || (harvesters >= 3 && core >= 5 && hasTargets && playerData.credits >= 1000)) {
            return requestUnits({ TERROR: 52 });
        }
        return noop();
    }
}

export function ensureTerrorDrone(context: SupabotContext, missions: MissionController, logger: DebugLogger): void {
    if (context.difficulty === "brutal") {
        missions.addMission(new TerrorDroneMission(logger));
    }
}
