import { isObservedLivingUnit } from "../../common/observedUnit";
import { GameApi, GameMath, ObjectType, OrderType, PlayerData, QueueType, SpeedType, Tile, UnitData, Vector2, ZoneType } from "../../../../game-api";
import { MissionContext, SupabotContext } from "../../common/context";
import { DebugLogger, isOwnedByNeutral } from "../../common/utils";
import { BatchableAction } from "../actionBatcher";
import { Mission, MissionAction, noop, requestSpecificUnits, requestUnits } from "../mission";
import { MissionController } from "../missionController";
import { estimatedDefenseRange, getKnownEnemyBuildings, isArmedEnemyStructure } from "../../common/enemyIntel";
import { evaluateCorridorPotential, sampleBattlefieldAt } from "../../common/battlefieldField";
import { getKnownEnemyDirections } from "../../common/knownEnemyDirections";
import { isSovietCountry } from "../../../strategy/basicInfantryBudget";
import { getCombatWeapon } from "./squads/tacticalTargeting";

const posOf = (u: { tile: { rx: number; ry: number } }) => new Vector2(u.tile.rx, u.tile.ry);

function facingToMapVec(angleDeg: number): Vector2 {
    const rad = (-(angleDeg + 90) * Math.PI) / 180;
    return new Vector2(GameMath.cos(rad), GameMath.sin(rad));
}

export function computeSpiderBlindArcCutInPoint(
    game: GameApi,
    drone: UnitData,
    target: UnitData,
): Vector2 | undefined {
    const isArmedVehicle =
        ((target.type as any) === ObjectType.Vehicle || target.rules?.type === ObjectType.Vehicle) &&
        Boolean(target.rules?.primary || target.rules?.secondary);
    if (!isArmedVehicle) return undefined;

    const dronePos = posOf(drone);
    const targetPos = posOf(target);
    const dist = dronePos.distanceTo(targetPos);
    if (dist <= 3.2 || dist > 10.5) return undefined;

    const rawFacing = target.turretFacing ?? target.direction;
    if (typeof rawFacing !== "number" || !Number.isFinite(rawFacing)) return undefined;

    const gunDir = facingToMapVec(rawFacing);
    const toSpider = dronePos.clone().sub(targetPos).multiplyScalar(1 / dist);
    const frontAlignment = gunDir.x * toSpider.x + gunDir.y * toSpider.y;
    if (frontAlignment <= 0.37) return undefined;

    const perpL = new Vector2(-gunDir.y, gunDir.x);
    const perpR = new Vector2(gunDir.y, -gunDir.x);
    const candA = targetPos.clone().sub(gunDir.clone().multiplyScalar(2.1)).add(perpL.clone().multiplyScalar(2.5));
    const candB = targetPos.clone().sub(gunDir.clone().multiplyScalar(2.1)).add(perpR.clone().multiplyScalar(2.5));
    const ordered = candA.distanceTo(dronePos) <= candB.distanceTo(dronePos) ? [candA, candB] : [candB, candA];

    for (const raw of ordered) {
        const tile = findPassableSpiderTile(game, Math.round(raw.x), Math.round(raw.y), 2);
        if (tile) return new Vector2(tile.rx, tile.ry);
    }
    return undefined;
}

function findPassableSpiderTile(game: GameApi, rx: number, ry: number, maxR = 6): Tile | undefined {
    if (!game.mapApi?.getTile || !game.mapApi?.isPassableTile) return undefined;
    for (let r = 0; r <= maxR; r++) {
        for (let dx = -r; dx <= r; dx++) {
            for (let dy = -r; dy <= r; dy++) {
                if (r > 0 && Math.abs(dx) !== r && Math.abs(dy) !== r) continue;
                const t = game.mapApi.getTile(rx + dx, ry + dy);
                if (!t || game.mapApi.hasBridgeOnTile?.(t)) continue;
                if (game.mapApi.isPassableTile(t, SpeedType.Track, false, false)) return t;
            }
        }
    }
    return undefined;
}

/**
 * Expected Disruption Return-on-Investment (`ROI_spider`) for Soviet Terror Drone (`TERROR`):
 * - Peaks in the early opening window (`totalProduced === 0`, right after Rhino #1 stabilizes home)
 *   when the opponent has 0 Service Depots (`GADEPT`/`NADEPT`) so any `$500` spider infection on a
 *   `$1400` Harvester or `$900` Tank is a guaranteed 100% lethal kill!
 * - Automatically shuts off when the opponent establishes Service Depot + dense point-defense towers.
 */
export function evaluateTerrorDroneProductionPriority(
    game: GameApi,
    playerData: PlayerData,
    totalProduced: number,
    activeDrones: number,
    committed: boolean,
): number {
    if (!isSovietCountry(playerData.country?.name)) return 0;
    // Cap strictly to 1 surgical Opening/Early-Mid Spider per match so we never dilute Rhino tank mass in mirrors!
    if (activeDrones > 0 || totalProduced >= 1) return 0;

    const tick = game.getCurrentTick();
    const refineries = game.getVisibleUnits(playerData.name, "self", (r) => r.refinery).length;
    const harvesters = game.getVisibleUnits(playerData.name, "self", (r) => r.harvester).length;
    const core = game.getVisibleUnits(playerData.name, "self", (r) => ["HTNK", "APOC"].includes(r.name)).length;
    if (harvesters < 1 || core < 1) return 0;

    // Never divert War Factory time if home base is actively under siege!
    const home = playerData.startLocation ?? new Vector2(20, 20);
    const homeSample = sampleBattlefieldAt(game, playerData.name, home.x, home.y);
    if (homeSample.enemyThreat > 25) return 0;

    const knownBuildings = game.getPlayers ? getKnownEnemyBuildings(game, playerData.name) : [];
    const enemyHasDepot = knownBuildings.some((b) => b.name === "GADEPT" || b.name === "NADEPT");
    const enemyBunkers = knownBuildings.filter((b) => b.isArmedDefense).length;
    if (enemyHasDepot || enemyBunkers >= 2) return 0;

    const enemyDirs =
        knownBuildings.length > 0
            ? [new Vector2(knownBuildings[0].tile.rx, knownBuildings[0].tile.ry)]
            : game.getPlayers && game.mapApi?.getStartingLocations
              ? getKnownEnemyDirections(game, playerData)
              : [];
    const enemyDist = enemyDirs[0] ? home.distanceTo(enemyDirs[0]) : 65;

    if (committed) return enemyDist >= 62 ? 89 : 86;

    let anyUnarmedMinerOpponent = true;
    if (game.getPlayers) {
        const hostiles = game
            .getPlayers()
            .filter((n) => n !== playerData.name && !game.areAlliedPlayers(playerData.name, n) && game.getPlayerData(n).isCombatant);
        anyUnarmedMinerOpponent = hostiles.some((n) => !isSovietCountry(game.getPlayerData(n).country?.name));
    }

    // 1. Large-map Opening Spider vs unarmed-miner Allied opponents:
    // Right after Rhino #1 (`core >= 1`, `tick <= 4800`), 1 fast $500 Spider (`DRON`) infects isolated enemy miner!
    if (anyUnarmedMinerOpponent && enemyDist >= 62 && tick <= 4800 && playerData.credits >= 400) {
        return 89;
    }

    // 2. Medium-map 2-Refinery Spider vs unarmed-miner Allied opponents:
    if (anyUnarmedMinerOpponent && enemyDist >= 50 && refineries >= 2 && harvesters >= 2 && core >= 2 && tick <= 7200 && playerData.credits >= 500) {
        return 86;
    }

    return 0;
}

/**
 * Select a minimum-threat flank waypoint / hunt objective for `TERROR` using `BattlefieldField`
 * so the spider skirts around the center dog/tank clash highway straight into the enemy's mineral line!
 */
function selectSpiderFlankDestination(game: GameApi, playerData: PlayerData, dronePos: Vector2): Vector2 | undefined {
    const home = playerData.startLocation ?? dronePos;
    const knownBuildings = game.getPlayers ? getKnownEnemyBuildings(game, playerData.name) : [];
    const enemyRef = knownBuildings.find((b) => b.name === "GAREFN" || b.name === "NAREFN");
    const enemyGoal = enemyRef
        ? new Vector2(enemyRef.tile.rx, enemyRef.tile.ry)
        : knownBuildings[0]
          ? new Vector2(knownBuildings[0].tile.rx, knownBuildings[0].tile.ry)
          : game.getPlayers && game.mapApi?.getStartingLocations
            ? getKnownEnemyDirections(game, playerData)[0]
            : undefined;

    if (!enemyGoal) return undefined;

    // If still > 20 tiles from enemy goal, curve along the safer lateral wing (`±18` tiles perpendicular)
    // minimizing `enemyThreat + enemyMomentum` in `BattlefieldField`!
    const distToGoal = dronePos.distanceTo(enemyGoal);
    if (distToGoal > 20) {
        const axis = enemyGoal.clone().sub(home);
        const len = axis.length();
        if (len > 12) {
            const dir = axis.clone().multiplyScalar(1 / len);
            const perpA = new Vector2(-dir.y, dir.x);
            const perpB = new Vector2(dir.y, -dir.x);
            const mapSize = game.mapApi?.getRealMapSize?.() ?? { width: 100, height: 100 };
            const clampX = (x: number) => Math.max(4, Math.min(mapSize.width - 5, Math.round(x)));
            const clampY = (y: number) => Math.max(4, Math.min(mapSize.height - 5, Math.round(y)));

            let bestWp: Vector2 | undefined;
            let bestCost = Infinity;
            for (const perp of [perpA, perpB]) {
                const rawWp = home.clone().add(axis.clone().multiplyScalar(0.58)).add(perp.clone().multiplyScalar(18));
                const tile = findPassableSpiderTile(game, clampX(rawWp.x), clampY(rawWp.y), 6);
                if (!tile) continue;
                const wp = new Vector2(tile.rx, tile.ry);
                if (dronePos.distanceTo(wp) <= 8) continue;
                const legA = evaluateCorridorPotential(game, playerData.name, dronePos, wp, 4);
                const legB = evaluateCorridorPotential(game, playerData.name, wp, enemyGoal, 4);
                const cost = (legA.totalThreat + legB.totalThreat) * 1.5 + (legA.totalMomentum + legB.totalMomentum) * 1.8;
                if (cost < bestCost) {
                    bestCost = cost;
                    bestWp = wp;
                }
            }
            if (bestWp) return bestWp;
        }
    }

    const validGoal = findPassableSpiderTile(game, Math.round(enemyGoal.x), Math.round(enemyGoal.y), 6);
    return validGoal ? new Vector2(validGoal.rx, validGoal.ry) : enemyGoal;
}

/**
 * Soviet Opening & Surgical Terror Drone (`TERROR`) Hunter:
 * - Driven by `evaluateTerrorDroneProductionPriority` (Disruption ROI) and `BattlefieldField` low-threat flank routing.
 * - Hunts enemy `$1400` Harvesters (`HARV`/`CMIN`), high-value vehicles (`SREF`, `MGTK`, `MTNK`, `HTNK`),
 *   and encroaching enemy Engineers/Spies while respecting `RangeHelper` elevation (`|dz| <= 2`) and avoiding Pillboxes!
 */
export class TerrorDroneMission extends Mission {
    private lastCheckTick = -Infinity;
    private lastOrders = new Map<number, { targetId?: number; destKey?: string; tick: number }>();
    private totalProduced = 0;
    private hadDrone = false;

    constructor(logger: DebugLogger) {
        super("terrorDroneHunter", logger);
    }

    getPriority(): number {
        return 82;
    }

    isUnitsLocked(): boolean {
        return true;
    }

    getGlobalDebugText(): string {
        return "opening & surgical terror drone hunter";
    }

    _onAiUpdate(context: MissionContext): MissionAction {
        if (context.difficulty !== "brutal") return noop();
        const { game, player, matchAwareness, actionBatcher } = context;
        const playerData = game.getPlayerData(player.name);
        if (!isSovietCountry(playerData.country?.name)) return noop();

        const tick = game.getCurrentTick();
        const drones = this.getUnitsOfTypes(game, "DRON", "TERROR").filter((u) => u.hitPoints > 0 && !u.isWarpedOut);
        if (drones.length === 0) {
            const freeSpiders = game
                .getVisibleUnits(player.name, "self", (r) => r.name === "DRON")
                .filter((id) => !this.getUnitIds().includes(id));
            if (freeSpiders.length > 0) {
                return requestSpecificUnits(freeSpiders, 95);
            }
        }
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
                    const r = Math.max(6, estimatedDefenseRange(t, game));
                    const d = pt.distanceTo(posOf(t));
                    if (d <= r + 2) risk += 120;
                }
                return risk;
            };

            const enemyRefDocks = enemies
                .filter((e) => e.rules?.refinery)
                .map((ref) => {
                    const fw = ref.foundation?.width ?? 4;
                    const fh = ref.foundation?.height ?? 3;
                    return new Vector2(ref.tile.rx + fw - 1, ref.tile.ry + Math.floor(fh / 2));
                });

            for (const drone of drones) {
                const origin = posOf(drone);
                const droneZ = drone.tile.z ?? 0;

                const target = enemies
                    .filter((e) => {
                        if (e.zone === ZoneType.Air || (e.type as any) === ObjectType.Building) return false;
                        // Respect real engine `limboLaunch` elevation rule (`|shooterZ - targetZ| <= 2` in RangeHelper.ts)!
                        if (Math.abs(droneZ - (e.tile.z ?? 0)) > 2) return false;
                        // An incompatible attack can become a move to the target's tile.
                        if (!getCombatWeapon(drone, e, true, game)) return false;
                        if ((e.type as any) === ObjectType.Infantry) {
                            return ["ENGINEER", "SENGINEER", "SPY", "DOG", "ADOG", "DESO", "YURI"].includes(e.name) && origin.distanceTo(posOf(e)) <= 14;
                        }
                        return towerRisk(posOf(e)) === 0;
                    })
                    .map((e) => {
                        const pt = posOf(e);
                        let score = 0;
                        if (e.name === "HARV") score += 360;
                        else if (e.rules.harvester) score += 295;
                        else if (["SREF", "MGTK", "V3"].includes(e.name)) score += 270;
                        else if (["ENGINEER", "SENGINEER", "SPY", "YURI"].includes(e.name)) score += 280;
                        else if (["MTNK", "HTNK"].includes(e.name)) score += 210;
                        else if (["DOG", "ADOG"].includes(e.name)) score += 135;
                        else score += 120;

                        // Refinery-Docking Unload Window (`AI规则 §5.4`: `preventOpportunityFire = true` while unloading!):
                        if (e.rules.harvester && enemyRefDocks.some((dock) => pt.distanceTo(dock) <= 3.0)) {
                            score += 175;
                        }

                        const nearbyInf = enemies.filter(
                            (other) => (other.type as any) === ObjectType.Infantry && posOf(other).distanceTo(pt) <= 5.5,
                        ).length;
                        // Avoid diving into grouped enemy tank packs (>= 2 companion tanks shoot the spider before jump!)
                        const companionTanks = enemies.filter(
                            (other) =>
                                other.id !== e.id &&
                                (other.type as any) === ObjectType.Vehicle &&
                                !other.rules.harvester &&
                                posOf(other).distanceTo(pt) <= 7,
                        ).length;
                        score -= nearbyInf * 48 + companionTanks * (e.rules.harvester ? 55 : 135);
                        score -= origin.distanceTo(pt) * 1.6;
                        return { e, score };
                    })
                    .filter((x) => x.score > 25)
                    .sort((a, b) => b.score - a.score || a.e.id - b.e.id)[0]?.e;

                const prev = this.lastOrders.get(drone.id);
                if (target) {
                    const isUnloadingMiner =
                        Boolean(target.rules.harvester) &&
                        enemyRefDocks.some((dock) => posOf(target).distanceTo(dock) <= 3.0);
                    const blindArcPt = !isUnloadingMiner
                        ? computeSpiderBlindArcCutInPoint(game, drone, target)
                        : undefined;
                    if (blindArcPt) {
                        const arcKey = `arc:${blindArcPt.x},${blindArcPt.y}`;
                        if (!prev || prev.destKey !== arcKey || (drone.isIdle && tick >= prev.tick + 18)) {
                            actionBatcher.push(BatchableAction.toPoint(drone.id, OrderType.Move, blindArcPt));
                            this.lastOrders.set(drone.id, { targetId: undefined, destKey: arcKey, tick });
                        }
                    } else if (!prev || prev.targetId !== target.id || (drone.isIdle && tick >= prev.tick + 24)) {
                        actionBatcher.push(BatchableAction.toTargetId(drone.id, OrderType.Attack, target.id));
                        this.lastOrders.set(drone.id, { targetId: target.id, tick });
                    }
                } else {
                    // Active low-threat flank hunt into the enemy's natural ore field!
                    const huntDest = selectSpiderFlankDestination(game, playerData, origin) ?? matchAwareness.getMainRallyPoint();
                    const destKey = `${Math.round(huntDest.x)},${Math.round(huntDest.y)}`;
                    if (
                        origin.distanceTo(huntDest) > 3 &&
                        (!prev || prev.destKey !== destKey || (drone.isIdle && tick >= prev.tick + 30))
                    ) {
                        actionBatcher.push(BatchableAction.toPoint(drone.id, OrderType.Move, huntDest));
                        this.lastOrders.set(drone.id, { targetId: undefined, destKey, tick });
                    }
                }
            }
            return noop();
        }

        const available = player.production.getAvailableObjects(QueueType.Vehicles);
        const spiderRule = available.find((r) => r.name === "DRON" || r.name === "TERROR");
        if (!spiderRule) return noop();

        const committed = player.production
            .getQueueData(QueueType.Vehicles)
            .items.some((i) => i.rules.name === spiderRule.name);
        const prio = evaluateTerrorDroneProductionPriority(game, playerData, this.totalProduced, drones.length, committed);
        if (prio > 0) {
            return requestUnits({ [spiderRule.name]: prio });
        }
        return noop();
    }
}

export function ensureTerrorDrone(context: SupabotContext, missions: MissionController, logger: DebugLogger): void {
    if (context.difficulty === "brutal") {
        missions.addMission(new TerrorDroneMission(logger));
    }
}
