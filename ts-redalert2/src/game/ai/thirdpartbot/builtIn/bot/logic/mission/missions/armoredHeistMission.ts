import { BuildStatus } from "@/game/gameobject/Building";
import { estimatedCombatWeapons, isObservedLivingUnit } from "../../common/observedUnit";
import { GameApi, ObjectType, OrderType, QueueStatus, QueueType, SpeedType, TechnoRules, Tile, UnitData, Vector2, ZoneType } from "../../../../game-api";
import { MissionContext, SupabotContext } from "../../common/context";
import { DebugLogger, isOwnedByNeutral } from "../../common/utils";
import { BatchableAction } from "../actionBatcher";
import { Mission, MissionAction, disbandMission, noop, releaseUnits, requestSpecificUnits, requestUnits } from "../mission";
import { MissionController } from "../missionController";
import { estimatedDefenseRange, getKnownEnemyBuildings, isArmedEnemyStructure } from "../../common/enemyIntel";
import { sampleBattlefieldAt } from "../../common/battlefieldField";
import { getRadiationGuardWaypoint } from "./radiationGuardMission";
import { findBaseThreat, visibleEnemies } from "./strategicTargets";
import { getCombatWeapon, isFiringBurst } from "./squads/tacticalTargeting";
import { isSovietCountry } from "../../../strategy/basicInfantryBudget";
import { evaluateOpponentDoctrine } from "../../common/opponentDoctrine";
import { getMultiFrontState, isMainFrontPinningEnemy, reportEnemyPulledToRear, reportHeistStatus } from "../../common/multiFrontCoordinator";
import { planRetreatCorridor } from "../../common/tacticalPlanner";

const posOf = (u: { tile: { rx: number; ry: number } }) => new Vector2(u.tile.rx, u.tile.ry);
const BOARD_DEADLINE_TICKS = 2100;
const RECOVERY_TIMEOUT_TICKS = 900;
const RECOVERY_CHECK_TICKS = 30;
const POCKET_ENGINEER_WARNING_RADIUS = 18;

function canCarryHeistEngineer(size?: number, capacity?: number, sizeLimit?: number): boolean {
    return (capacity ?? Infinity) > 0 && (size ?? 0) <= Math.min(capacity ?? Infinity, sizeLimit ?? Infinity);
}

const activeHeistHoldUntil = new WeakMap<GameApi, Map<string, number>>();

export function markHoldingHeistBunker(game: GameApi, playerName: string, untilTick: number): void {
    let byPlayer = activeHeistHoldUntil.get(game);
    if (!byPlayer) {
        byPlayer = new Map();
        activeHeistHoldUntil.set(game, byPlayer);
    }
    byPlayer.set(playerName, Math.max(byPlayer.get(playerName) ?? 0, untilTick));
}

export function clearHoldingHeistBunker(game: GameApi, playerName: string): void {
    activeHeistHoldUntil.get(game)?.delete(playerName);
}

/**
 * Retain a ready offensive bunker until its hold expires or an intruder
 * threatens a base anchor. A grounded engineer within placement range also
 * releases it, even though the engine treats engineers as noncombatants.
 */
export function isHoldingHeistBunker(game: GameApi, playerName: string, buildingName: string): boolean {
    if (buildingName !== "GAPILL" && buildingName !== "NALASR") return false;

    const anchors = game
        .getVisibleUnits(playerName, "self", (r) => r.constructionYard || r.weaponsFactory || r.refinery)
        .map((id) => game.getUnitData?.(id) ?? game.getGameObjectData?.(id))
        .filter((u): u is UnitData => !!u && !!u.tile);

    const hasHomeIntruder = game
        .getVisibleUnits(playerName, "enemy", (r) => r.engineer || (r.isSelectableCombatant && !r.harvester))
        .some((id) => {
            const e = game.getUnitData?.(id);
            if (!e?.tile) return false;
            if (e.rules.engineer && (!isObservedLivingUnit(e) || e.zone !== ZoneType.Ground || e.onBridge)) return false;
            const radius = e.rules.engineer ? POCKET_ENGINEER_WARNING_RADIUS : 26;
            return anchors.some((a) => (e.tile.rx - a.tile.rx) ** 2 + (e.tile.ry - a.tile.ry) ** 2 <= radius ** 2);
        });

    // Home base under attack/heist -> release any held Ready bunker immediately for 0-tick body-block / anti-heist slam!
    if (hasHomeIntruder) return false;

    const until = activeHeistHoldUntil.get(game)?.get(playerName) ?? 0;
    return game.getCurrentTick() < until;
}

/**
 * Pro Anti-Heist Reflex (`秒拍口袋地堡 + 工程师贴脸秒收基地车防偷`):
 * Pack the Construction Yard when a visible engineer reaches its footprint or approaches an uncovered yard.
 */
export function defendOwnConYardAgainstHeist(context: SupabotContext, logger?: DebugLogger): void {
    const { game, player } = context;
    const conyardIds = game.getVisibleUnits(player.name, "self", (r) => r.constructionYard);
    const factoryIds = game.getVisibleUnits(player.name, "self", (r) => r.weaponsFactory);
    if (conyardIds.length === 0 && factoryIds.length === 0) return;

    const enemyEngineers = game
        .getVisibleUnits(player.name, "enemy", (r) => r.name === "ENGINEER" || r.name === "SENGINEER")
        .map((id) => game.getUnitData(id))
        .filter((e): e is UnitData => isObservedLivingUnit(e) && !!e.tile &&
            (e.zone === undefined || e.zone === ZoneType.Ground) && !e.onBridge)
        .sort((a, b) => a.id - b.id);
    if (enemyEngineers.length === 0) return;

    const ownAntiInfantryDefenders = game
        .getVisibleUnits(player.name, "self", (r) =>
            ["GAPILL", "NALASR", "DOG", "ADOG", "E1", "E2", "FV", "HTK", "DRON", "MTNK", "HTNK", "SNIPE", "DESO"].includes(r.name),
        )
        .map((id) => game.getUnitData(id))
        .filter((u): u is UnitData => !!u && !!u.tile && u.hitPoints > 0);

    const factories = factoryIds
        .map((id) => game.getUnitData(id))
        .filter((u): u is UnitData => !!u && !!u.tile && Number(u.buildStatus) !== BuildStatus.BuildDown);

    // 1. Defend War Factories FIRST (`AI规则 §5.4`: 保护权重 重工 >= 主基地!)
    for (const wf of factories) {
        const wfCenter = new Vector2(wf.tile.rx + 1.5, wf.tile.ry + 1.5);
        const nearEng = enemyEngineers.find((eng) => posOf(eng).distanceTo(wfCenter) <= 6.8);
        if (!nearEng) continue;

        const interceptors = ownAntiInfantryDefenders.filter(defender => defender.canMove && !isFiringBurst(defender) &&
            !defender.onBridge && defender.tile.z === nearEng.tile.z &&
            posOf(defender).distanceTo(posOf(nearEng)) <= 6.8 &&
            getCombatWeapon(defender, nearEng, true, game));
        if (interceptors.length) {
            player.actions.orderUnits(interceptors.slice(0, 2).map(defender => defender.id), OrderType.Attack, nearEng.id);
        }

        const covered = ownAntiInfantryDefenders.some(g => {
            const maxR = g.name === "DOG" || g.name === "ADOG" ? 3.8 :
                g.name === "GAPILL" || g.name === "NALASR" ? 6.2 :
                ["FV", "HTK", "E1", "E2", "SNIPE", "DESO"].includes(g.name) ? 5.0 : 0;
            return maxR > 0 && posOf(g).distanceTo(posOf(nearEng)) <= maxR;
        });
        if (!covered && posOf(nearEng).distanceTo(wfCenter) <= 2.2 && conyardIds.length > 0 && player.actions.sellBuilding) {
            player.actions.sellBuilding(wf.id);
            logger?.(`AntiSteal: salvage-sold doomed War Factory #${wf.id} to deny Engineer #${nearEng.id}!`);
            return;
        }
    }

    for (const cyId of conyardIds) {
        const cy = game.getUnitData(cyId);
        if (!cy?.tile || Number(cy.buildStatus) === BuildStatus.BuildDown) continue;
        const cyCenter = new Vector2(cy.tile.rx + 1.5, cy.tile.ry + 1.5);

        const closingEngineers = enemyEngineers.filter((eng) => posOf(eng).distanceTo(cyCenter) <= 5.8);
        const adjacentEngineer = cy.rules.capturable && cy.foundation ? closingEngineers.find(eng => {
            if (eng.tile.z !== cy.tile.z) return false;
            const dx = Math.max(cy.tile.rx - eng.tile.rx, eng.tile.rx - (cy.tile.rx + cy.foundation.width - 1), 0);
            const dy = Math.max(cy.tile.ry - eng.tile.ry, eng.tile.ry - (cy.tile.ry + cy.foundation.height - 1), 0);
            return dx * dx + dy * dy <= 2;
        }) : undefined;
        const closingEngineer = adjacentEngineer ?? closingEngineers[0];

        const interceptTarget = closingEngineer ?? enemyEngineers.find(engineer => posOf(engineer).distanceTo(cyCenter) <= 6.5);
        if (interceptTarget) {
            const interceptors = ownAntiInfantryDefenders.filter(defender => defender.canMove && !isFiringBurst(defender) &&
                !defender.onBridge && defender.tile.z === interceptTarget.tile.z &&
                posOf(defender).distanceTo(posOf(interceptTarget)) <= 6 &&
                getCombatWeapon(defender, interceptTarget, true, game));
            if (interceptors.length) {
                player.actions.orderUnits(interceptors.slice(0, 2).map(defender => defender.id), OrderType.Attack, interceptTarget.id);
            }
        }
        if (!closingEngineer) continue;

        // Nearby defenses may be firing at other targets when an engineer reaches the yard.
        if (!adjacentEngineer && ownAntiInfantryDefenders.some(g => {
            const maxR = g.name === "DOG" || g.name === "ADOG" ? 3.5 :
                g.name === "GAPILL" || g.name === "NALASR" ? 6 : 0;
            if (!maxR) return false;
            return posOf(g).distanceTo(posOf(closingEngineer)) <= maxR;
        })) continue;

        // Pack the ConYard (`OrderType.Move` -> `UndeployIntoTask`) toward our War Factory so the Engineer cannot capture it!
        const retreatTarget = factories[0]
            ? posOf(factories[0])
            : cyCenter.clone().add(cyCenter.clone().sub(posOf(closingEngineer)));
        player.actions.orderUnits([cy.id], OrderType.Move, Math.round(retreatTarget.x), Math.round(retreatTarget.y));
        logger?.(`Anti-Heist Reflex: packing ConYard #${cy.id} to dodge enemy ${closingEngineer.name} #${closingEngineer.id}!`);
    }
}

/**
 * Find the deadliest legal placement tile around a newly captured enemy building to drop an offensive
 * `GAPILL` / `NALASR` / `GTGCAN` / `TESLA` / `ATESLA` right onto enemy Refineries, Harvesters, or Barracks!
 */
export function selectForwardBunkerDropTile(
    game: GameApi,
    playerName: string,
    capturedBuilding: UnitData,
    bunkerName: string,
    enemies: UnitData[],
): { rx: number; ry: number } | undefined {
    const cx = capturedBuilding.tile.rx;
    const cy = capturedBuilding.tile.ry;
    const gunRange = bunkerName === "GTGCAN" ? 15 : bunkerName === "TESLA" || bunkerName === "ATESLA" ? 8 : 6;

    let bestTile: { rx: number; ry: number } | undefined;
    let bestScore = -Infinity;

    for (let dx = -7; dx <= 9; dx++) {
        for (let dy = -7; dy <= 9; dy++) {
            const rx = cx + dx;
            const ry = cy + dy;
            const tile = game.mapApi.getTile(rx, ry);
            if (!tile) continue;
            if (!game.canPlaceBuilding(playerName, bunkerName, { rx, ry })) continue;

            const pt = new Vector2(rx, ry);
            let score = 0;
            for (const e of enemies) {
                const d = pt.distanceTo(posOf(e));
                if (e.rules.harvester) {
                    score += d <= gunRange ? 240 - d * 8 : Math.max(0, 90 - (d - gunRange) * 12);
                } else if (e.rules.refinery) {
                    score += d <= gunRange + 1.5 ? 210 - d * 6 : Math.max(0, 80 - (d - gunRange) * 10);
                } else if (e.rules.barracks) {
                    score += d <= gunRange + 1 ? 165 - d * 6 : Math.max(0, 60 - (d - gunRange) * 8);
                } else if (e.rules.weaponsFactory) {
                    score += d <= gunRange + 1.5 ? 145 - d * 5 : Math.max(0, 50 - (d - gunRange) * 6);
                } else if ((e.rules.power ?? 0) > 0) {
                    score += d <= gunRange + 1 ? 115 - d * 4 : 0;
                } else if ((e.type as any) === ObjectType.Infantry) {
                    score += d <= gunRange ? 70 : 0;
                }
            }
            if (
                score > bestScore ||
                (score === bestScore && bestTile && (rx < bestTile.rx || (rx === bestTile.rx && ry < bestTile.ry)))
            ) {
                bestScore = score;
                bestTile = { rx, ry };
            }
        }
    }

    return bestScore > 0 ? bestTile : bestTile;
}

export interface HeistPlan {
    targetId: number;
    targetPos: Vector2;
    dropTile: Vector2;
    waypoints: Vector2[];
    isConYard: boolean;
}

function findNearestPassableTile(
    game: GameApi,
    rx: number,
    ry: number,
    speedType: SpeedType,
    maxRadius = 6,
): Tile | undefined {
    for (let r = 0; r <= maxRadius; r++) {
        for (let dx = -r; dx <= r; dx++) {
            for (let dy = -r; dy <= r; dy++) {
                if (r > 0 && Math.abs(dx) !== r && Math.abs(dy) !== r) continue;
                const tile = game.mapApi.getTile(rx + dx, ry + dy);
                if (!tile || game.mapApi.hasBridgeOnTile?.(tile)) continue;
                if (game.mapApi.isPassableTile(tile, speedType, false, false)) {
                    return tile;
                }
            }
        }
    }
    return undefined;
}

function isSegmentReachable(game: GameApi, from: Tile, to: Tile, speedType: SpeedType): boolean {
    if (!game.mapApi.findPath) return true;
    const path = game.mapApi.findPath(
        speedType,
        { tile: from, onBridge: false },
        { tile: to, onBridge: false },
        { bestEffort: false, maxExpandedNodes: 4096 },
    );
    return path.length > 0 && path.some((n) => n.tile.rx === to.rx && n.tile.ry === to.ry);
}

/**
 * Select a high-value enemy building (`GACNST`/`NACNST` ConYard #1, `GATECH`/`NATECH` Lab #2, `GAWEAP`/`NAWEAP` #3)
 * and compute a map-edge circumferential flank route to its safest rear perimeter drop tile.
 */
export function planArmoredHeist(
    game: GameApi,
    playerName: string,
    home: Vector2,
    transportSpeedType: SpeedType,
    avoidBattlePoint?: Vector2,
): HeistPlan | undefined {
    const homeTile = findNearestPassableTile(game, Math.round(home.x), Math.round(home.y), transportSpeedType, 4);
    if (!homeTile) return undefined;

    const visibleEnemies = game
        .getVisibleUnits(playerName, "enemy")
        .map((id) => game.getUnitData(id))
        .filter((u): u is UnitData => isObservedLivingUnit(u) && !isOwnedByNeutral(u));

    const knownBuildings = getKnownEnemyBuildings(game, playerName);
    const armedTowers: { pos: Vector2; range: number; heavy: boolean }[] = [];

    for (const e of visibleEnemies) {
        if (isArmedEnemyStructure(e)) {
            const r = Math.max(6, estimatedDefenseRange(e, game));
            armedTowers.push({
                pos: posOf(e),
                range: r,
                heavy: ["TESLA", "ATESLA", "GTGCAN"].includes(e.name),
            });
        }
    }
    for (const b of knownBuildings) {
        if (b.isArmedDefense && !visibleEnemies.some((e) => e.id === b.id)) {
            const heavy = ["TESLA", "ATESLA", "GTGCAN"].includes(b.name);
            armedTowers.push({
                pos: new Vector2(b.tile.rx, b.tile.ry),
                range: b.name === "GTGCAN" ? 15 : heavy ? 8.5 : 6.5,
                heavy,
            });
        }
    }

    const enemyVehicles = visibleEnemies.filter(
        (e) => ((e.type as any) === ObjectType.Vehicle || e.rules.type === ObjectType.Vehicle) && e.rules.isSelectableCombatant && !e.rules.harvester,
    );
    const enemyInfantry = visibleEnemies.filter((e) => (e.type as any) === ObjectType.Infantry);

    // Gather candidate capturable enemy core structures from live vision + persistent scout intel
    const candidates: {
        id: number;
        tile: { rx: number; ry: number };
        foundation: { width: number; height: number };
        rules: TechnoRules;
    }[] = [];

    const seenIds = new Set<number>();
    for (const e of visibleEnemies) {
        if ((e.type as any) !== ObjectType.Building || !e.rules.capturable || e.garrisonUnitCount) continue;
        if (e.rules.constructionYard || e.name === "GATECH" || e.name === "NATECH" || e.rules.weaponsFactory) {
            seenIds.add(e.id);
            candidates.push({
                id: e.id,
                tile: e.tile,
                foundation: e.foundation ?? { width: 3, height: 3 },
                rules: e.rules,
            });
        }
    }
    for (const b of knownBuildings) {
        if (seenIds.has(b.id) || !b.rules.capturable) continue;
        if (b.rules.constructionYard || b.name === "GATECH" || b.name === "NATECH" || b.rules.weaponsFactory) {
            candidates.push({
                id: b.id,
                tile: b.tile,
                foundation: b.foundation,
                rules: b.rules,
            });
        }
    }

    candidates.sort((a, b) => {
        const val = (r: TechnoRules) => (r.constructionYard ? 5000 : r.name === "GATECH" || r.name === "NATECH" ? 3200 : 2400);
        return val(b.rules) - val(a.rules) || a.id - b.id;
    });

    const mapSize = game.mapApi.getRealMapSize?.() ?? { width: 100, height: 100 };
    const clampX = (x: number) => Math.max(5, Math.min(mapSize.width - 6, Math.round(x)));
    const clampY = (y: number) => Math.max(5, Math.min(mapSize.height - 6, Math.round(y)));

    for (const target of candidates.slice(0, 3)) {
        const fw = target.foundation.width ?? 3;
        const fh = target.foundation.height ?? 3;
        const targetCenter = new Vector2(target.tile.rx + fw / 2, target.tile.ry + fh / 2);
        const toTarget = targetCenter.clone().sub(home);
        const dist = toTarget.length();
        if (dist < 18) continue;
        const dir = toTarget.clone().multiplyScalar(1 / dist);

        // Evaluate perimeter drop tiles 1-2 cells around the building, strongly preferring its rear side!
        const dropCandidates: { tile: Tile; score: number }[] = [];
        for (let dx = -2; dx <= fw + 1; dx++) {
            for (let dy = -2; dy <= fh + 1; dy++) {
                if (dx >= 0 && dx < fw && dy >= 0 && dy < fh) continue;
                const onInnerRing = dx >= -1 && dx <= fw && dy >= -1 && dy <= fh;
                if (!onInnerRing && (Math.abs(dx) > 2 && dx < fw)) continue;
                const rx = target.tile.rx + dx;
                const ry = target.tile.ry + dy;
                const tile = game.mapApi.getTile(rx, ry);
                if (!tile || game.mapApi.hasBridgeOnTile?.(tile)) continue;
                if (!game.mapApi.isPassableTile(tile, transportSpeedType, false, false)) continue;
                if (!game.mapApi.isPassableTile(tile, SpeedType.Foot, false, true)) continue;

                const pt = new Vector2(rx, ry);
                // Reject drop zones inside heavy anti-vehicle tower kill zones or >= 2 light bunkers
                const heavyCover = armedTowers.some((t) => t.heavy && pt.distanceTo(t.pos) <= t.range + 1.5);
                if (heavyCover) continue;
                const lightCoverCount = armedTowers.filter((t) => !t.heavy && pt.distanceTo(t.pos) <= t.range + 1).length;
                if (lightCoverCount >= 2) continue;

                const nearbyEnemyTanks = enemyVehicles.filter((ev) => posOf(ev).distanceTo(pt) <= 8).length;
                if (nearbyEnemyTanks >= 2) continue;

                // Rear-side dot product: positive means behind the building relative to our home base
                const rel = pt.clone().sub(targetCenter);
                const rearAlignment = rel.x * dir.x + rel.y * dir.y;
                const nearbyDogs = enemyInfantry.filter((inf) => posOf(inf).distanceTo(pt) <= 6).length;
                const score =
                    rearAlignment * 15 -
                    lightCoverCount * 40 -
                    nearbyEnemyTanks * 55 -
                    nearbyDogs * 18 -
                    (onInnerRing ? 0 : 12);
                dropCandidates.push({ tile, score });
            }
        }

        dropCandidates.sort((a, b) => b.score - a.score || a.tile.rx - b.tile.rx || a.tile.ry - b.tile.ry);
        const bestDrop = dropCandidates[0]?.tile;
        if (!bestDrop) continue;

        // Build left & right map-edge flank arcs perpendicular to the main battle axis
        const perpLeft = new Vector2(-dir.y, dir.x);
        const perpRight = new Vector2(dir.y, -dir.x);

        const arcSpecs: { waypoints: Tile[]; safetyScore: number }[] = [];
        for (const scale of [0.36, 0.22]) {
            const lateralOffset = Math.min(34, Math.max(14, Math.round(dist * scale)));
            for (const perp of [perpLeft, perpRight]) {
                const wp1Raw = home.clone().add(toTarget.clone().multiplyScalar(0.36)).add(perp.clone().multiplyScalar(lateralOffset));
                const wp2Raw = home.clone().add(toTarget.clone().multiplyScalar(0.84)).add(perp.clone().multiplyScalar(lateralOffset * 0.72));
                const wp1 = findNearestPassableTile(game, clampX(wp1Raw.x), clampY(wp1Raw.y), transportSpeedType, 9);
                const wp2 = findNearestPassableTile(game, clampX(wp2Raw.x), clampY(wp2Raw.y), transportSpeedType, 9);
                if (!wp1 || !wp2) continue;
                if (!isSegmentReachable(game, homeTile, wp1, transportSpeedType)) continue;
                if (!isSegmentReachable(game, wp1, wp2, transportSpeedType)) continue;
                if (!isSegmentReachable(game, wp2, bestDrop, transportSpeedType)) continue;

                const routePts = [new Vector2(wp1.rx, wp1.ry), new Vector2(wp2.rx, wp2.ry)];
                let threatPenalty = 0;
                for (const rp of routePts) {
                    const field = sampleBattlefieldAt(game, playerName, rp.x, rp.y);
                    threatPenalty += field.enemyThreat * 1.1 + field.enemyMomentum * 1.8;
                    if (avoidBattlePoint) {
                        const dBattle = rp.distanceTo(avoidBattlePoint);
                        if (dBattle < 18) threatPenalty += (18 - dBattle) * 10;
                    }
                    for (const t of armedTowers) {
                        const dt = rp.distanceTo(t.pos);
                        if (dt <= t.range + 4) threatPenalty += 120;
                    }
                    for (const ev of enemyVehicles) {
                        const dev = rp.distanceTo(posOf(ev));
                        if (dev <= 12) threatPenalty += 45;
                    }
                }
                arcSpecs.push({ waypoints: [wp1, wp2, bestDrop], safetyScore: -threatPenalty + scale * 25 });
            }
            if (arcSpecs.length > 0) break;
        }

        arcSpecs.sort((a, b) => b.safetyScore - a.safetyScore);
        const bestArc = arcSpecs[0];
        if (bestArc) {
            return {
                targetId: target.id,
                targetPos: targetCenter,
                dropTile: new Vector2(bestDrop.rx, bestDrop.ry),
                waypoints: bestArc.waypoints.map((t) => new Vector2(t.rx, t.ry)),
                isConYard: Boolean(target.rules.constructionYard),
            };
        }
    }

    return undefined;
}

/**
 * High-speed Armored Flank Heist (`FV` IFV + `ENGINEER` / `HTK` Flak Track + `SENGINEER`):
 * Boards an Engineer into a fast transport, skirts along the map edge away from the main battle line,
 * drops 1 tile behind the enemy Construction Yard / Tech Lab / War Factory, and executes an instant capture!
 */
export class ArmoredHeistMission extends Mission<string> {
    private stage: "preparing" | "boarding" | "flanking" | "unloading" | "capturing" | "returning" = "preparing";
    private engineerId?: number;
    private transportId?: number;
    private recovery?: { reason: string; deadline: number; nextCheck: number };
    private wpIndex = 0;
    private lastOrder = new Map<number, { action: BatchableAction; tick: number }>();
    private evadeUntilTick = -Infinity;
    private retargetedOnce = false;
    private dogClearUntilTick = -Infinity;

    constructor(
        name: string,
        private plan: HeistPlan,
        private engineerName: "ENGINEER" | "SENGINEER",
        private transportName: "FV" | "HTK",
        private home: Vector2,
        private createdAt: number,
        private onCapturedBuilding: (buildingId: number, tick: number) => void,
        private controller: MissionController,
        logger: DebugLogger,
        private borrowedTransportId?: number,
        private donorArmy?: Mission<any>,
    ) {
        super(name, logger);
    }

    getPriority(): number {
        return 86;
    }

    isUnitsLocked(): boolean {
        return true;
    }

    getState(): string {
        return this.stage;
    }

    getDropPosition(): Vector2 {
        return this.plan.dropTile.clone();
    }

    getGlobalDebugText(): string {
        return `armored heist ${this.stage} -> #${this.plan.targetId}`;
    }

    private submit(context: MissionContext, unit: UnitData, action: BatchableAction) {
        const tick = context.game.getCurrentTick();
        const prev = this.lastOrder.get(unit.id);
        if (!prev || !prev.action.isSameAs(action) || (unit.isIdle && tick >= prev.tick + 30)) {
            context.actionBatcher.push(action);
            this.lastOrder.set(unit.id, { action, tick });
        }
    }

    private isUsableEmptyTransport(unit: UnitData | undefined, playerName: string, engineerSize?: number): boolean {
        return !!unit && unit.owner === playerName && unit.name === this.transportName && unit.hitPoints > 0 &&
            !unit.isWarpedOut && (unit.passengerSlotCount ?? 0) === 0 &&
            canCarryHeistEngineer(engineerSize, unit.passengerSlotMax ?? unit.rules.passengers, unit.rules.sizeLimit);
    }

    private waitForCommittedTransport(context: MissionContext, engineer: UnitData): MissionAction {
        const { game, player } = context;
        const visibleAir = game.getVisibleUnits(player.name, "enemy", rules =>
            rules.type === ObjectType.Aircraft || rules.name === "JUMPJET" || rules.name === "ZEP");
        if (visibleAir.length) return disbandMission("prepare-timeout");

        const assignedIds = new Set(this.controller.getMissions().filter(mission => mission !== this)
            .flatMap(mission => mission.getUnitIds()));
        const available = game.getVisibleUnits(player.name, "self", rules => rules.name === this.transportName)
            .find(id => !assignedIds.has(id) && this.isUsableEmptyTransport(game.getUnitData(id), player.name, engineer.rules.size));
        if (available !== undefined) return requestSpecificUnits([available], 95);

        // Let the normal production controller finish or replace this existing order.
        const queue = player.production?.getQueueData?.(QueueType.Vehicles);
        const head = queue?.items[0];
        return head?.rules.name === this.transportName && head.quantity === 1 &&
            canCarryHeistEngineer(engineer.rules.size, head.rules.passengers, head.rules.sizeLimit) &&
            (queue?.status === QueueStatus.Active || queue?.status === QueueStatus.Ready)
            ? noop() : disbandMission("prepare-timeout");
    }

    private tryPrechargeOffensiveBunker(context: MissionContext, holdUntilTick: number) {
        const { game, player } = context;
        if (!player.production?.getQueueData || !game.getPlayerData) return;
        const playerData = game.getPlayerData(player.name);
        const armoryQueue = player.production.getQueueData(QueueType.Armory);
        const bunkerName = this.engineerName === "SENGINEER" ? "NALASR" : "GAPILL";
        if (armoryQueue.status === QueueStatus.Ready && armoryQueue.items[0]?.rules.name === bunkerName) {
            markHoldingHeistBunker(game, player.name, holdUntilTick);
            return;
        }
        if (armoryQueue.status === QueueStatus.Active && armoryQueue.items[0]?.rules.name === bunkerName) {
            markHoldingHeistBunker(game, player.name, holdUntilTick);
            return;
        }
        if (armoryQueue.status === QueueStatus.Idle && playerData.credits >= 500) {
            const availArmory = player.production.getAvailableObjects(QueueType.Armory);
            const bunkerRule = availArmory.find((r) => r.name === bunkerName);
            if (bunkerRule) {
                player.actions.queueForProduction(QueueType.Armory, bunkerRule.name, bunkerRule.type, 1);
                markHoldingHeistBunker(game, player.name, holdUntilTick);
            }
        }
    }

    private finishOrRecover(context: MissionContext, transport: UnitData | undefined, reason: string): MissionAction {
        const { game, player } = context;
        if (!isObservedLivingUnit(transport) || transport.owner !== player.name || !(transport.passengerSlotCount ?? 0)) {
            return disbandMission(reason);
        }
        const tick = game.getCurrentTick();
        if (!this.recovery) {
            this.recovery = { reason, deadline: tick + RECOVERY_TIMEOUT_TICKS, nextCheck: tick };
            this.stage = "returning";
            if (reason !== "captured") clearHoldingHeistBunker(game, player.name);
        }
        if (tick >= this.recovery.deadline) return disbandMission(reason);
        if (tick < this.recovery.nextCheck) return noop();
        this.recovery.nextCheck = tick + RECOVERY_CHECK_TICKS;

        const map = game.mapApi;
        const point = posOf(transport);
        const tile = transport.tile;
        if (point.distanceTo(this.home) <= 5 && transport.zone === ZoneType.Ground && !transport.onBridge &&
            map.isVisibleTile(tile, player.name) && !map.hasBridgeOnTile(tile) &&
            map.isPassableTile(tile, SpeedType.Foot, false, true)) {
            // The engine picks the exit, so allow room for any of its adjacent steps.
            const underFire = visibleEnemies(context).some(enemy => {
                const range = Math.max(isArmedEnemyStructure(enemy) ? estimatedDefenseRange(enemy, game) : 0,
                    ...estimatedCombatWeapons(enemy, game).filter(weapon => !weapon?.rules?.neverUse && weapon?.projectileRules?.isAntiGround)
                        .map(weapon => weapon.maxRange ?? 0));
                return range > 0 && point.distanceTo(posOf(enemy)) <= range + 4;
            });
            const hasExit = !underFire && map.getTilesInRect({ x: tile.rx - 1, y: tile.ry - 1, width: 3, height: 3 })
                .some(exit => (exit.rx !== tile.rx || exit.ry !== tile.ry) && exit.z === tile.z &&
                    map.isVisibleTile(exit, player.name) && !map.hasBridgeOnTile(exit) &&
                    map.isPassableTile(exit, SpeedType.Foot, false, true));
            if (hasExit) {
                this.submit(context, transport, BatchableAction.noTarget(transport.id, OrderType.DeploySelected));
                return noop();
            }
        }

        const homeTile = transport.canMove && !transport.onBridge && transport.rules.speedType !== undefined
            ? findNearestPassableTile(game, Math.round(this.home.x), Math.round(this.home.y), transport.rules.speedType, 4)
            : undefined;
        const waypoint = homeTile && getRadiationGuardWaypoint(context, transport, new Vector2(homeTile.rx, homeTile.ry));
        if (waypoint) {
            this.submit(context, transport, BatchableAction.toPoint(transport.id, OrderType.Move, waypoint));
        } else if (!transport.isIdle) {
            this.submit(context, transport, BatchableAction.noTarget(transport.id, OrderType.Stop));
        }
        // A blocked soft unload and an unsafe return both leave the cargo aboard.
        return noop();
    }

    _onAiUpdate(context: MissionContext): MissionAction {
        if (context.difficulty !== "brutal") return disbandMission("not-brutal");
        const { game, player } = context;
        const tick = game.getCurrentTick();
        const age = tick - this.createdAt;

        const target = game.getUnitData(this.plan.targetId);
        const members = this.getUnits(game);
        const foundEng = members.find((u) => u.name === this.engineerName && u.hitPoints > 0);
        const foundTrans = members.find(
            (u) =>
                u.hitPoints > 0 &&
                (u.id === this.transportId || (u.name === this.transportName && (u.passengerSlotCount ?? 0) === 0)),
        );
        this.engineerId ??= foundEng?.id;
        this.transportId ??= foundTrans?.id;

        // Preserve passenger identity while removed from the world inside the transport
        const engineer = this.engineerId !== undefined ? game.getUnitData(this.engineerId) : undefined;
        const transport = this.transportId !== undefined ? game.getUnitData(this.transportId) : undefined;

        if (this.recovery) return this.finishOrRecover(context, transport, this.recovery.reason);
        if (target && target.owner === player.name) {
            this.onCapturedBuilding(this.plan.targetId, tick);
            return this.finishOrRecover(context, transport, "captured");
        }
        if (age > 3600) {
            return this.finishOrRecover(context, transport, "heist-timeout");
        }

        if (this.stage === "preparing" && age > 1500) {
            if (age > BOARD_DEADLINE_TICKS || !engineer || engineer.owner !== player.name || !(engineer.hitPoints > 0) ||
                engineer.isWarpedOut || !this.getUnitIds().includes(engineer.id)) {
                return disbandMission("prepare-timeout");
            }
            if (this.transportId === undefined) return this.waitForCommittedTransport(context, engineer);
            if (!this.isUsableEmptyTransport(transport, player.name, engineer.rules.size)) return disbandMission("prepare-timeout");
            this.stage = "boarding";
        }

        // Immediately reclaim our unloaded engineer the frame LeaveTransport unlimbos it!
        if (engineer && engineer.owner === player.name && !this.getUnitIds().includes(engineer.id)) {
            return requestSpecificUnits([engineer.id], 96);
        }

        if (this.stage === "preparing") {
            // Out-bid FieldArmyMission (priority 50) in MissionController's step-1 `requestSpecificUnits` phase
            // so newly produced or donated FV/HTK & Engineer are claimed immediately instead of stolen by FieldArmy!
            const assignedIds = new Set(
                this.controller
                    .getMissions()
                    .filter((m) => m !== this)
                    .flatMap((m) => m.getUnitIds()),
            );
            const specificClaims: number[] = [];
            if (!engineer) {
                const freeEng = game
                    .getVisibleUnits(player.name, "self", (r) => r.name === this.engineerName)
                    .find((id) => !assignedIds.has(id));
                if (freeEng !== undefined) specificClaims.push(freeEng);
            }
            if (!transport) {
                if (this.borrowedTransportId !== undefined) {
                    const candidateTrans = game.getUnitData(this.borrowedTransportId);
                    if (this.isUsableEmptyTransport(candidateTrans, player.name, engineer?.rules.size)) {
                        this.donorArmy?.removeUnit(this.borrowedTransportId);
                        specificClaims.push(this.borrowedTransportId);
                    } else {
                        this.borrowedTransportId = undefined;
                    }
                }
                if (specificClaims.length === 0 || !specificClaims.some((id) => game.getUnitData(id)?.name === this.transportName)) {
                    const freeTrans = game
                        .getVisibleUnits(player.name, "self", (r) => r.name === this.transportName)
                        .find((id) => {
                            if (assignedIds.has(id)) return false;
                            const u = game.getUnitData(id);
                            return this.isUsableEmptyTransport(u, player.name, engineer?.rules.size);
                        });
                    if (freeTrans !== undefined) {
                        specificClaims.push(freeTrans);
                    } else if (this.donorArmy) {
                        const enemyAirCount = game.getVisibleUnits(
                            player.name,
                            "enemy",
                            (r) => r.type === ObjectType.Aircraft || r.name === "JUMPJET" || r.name === "ZEP",
                        ).length;
                        if (enemyAirCount === 0) {
                            const armyTrans = this.donorArmy
                                .getUnits(game)
                                .find(u => this.isUsableEmptyTransport(u, player.name, engineer?.rules.size) &&
                                    u.hitPoints >= u.maxHitPoints * 0.8);
                            if (armyTrans) {
                                this.donorArmy.removeUnit(armyTrans.id);
                                specificClaims.push(armyTrans.id);
                            }
                        }
                    }
                }
            }
            if (specificClaims.length > 0) {
                return requestSpecificUnits(specificClaims, 95);
            }
            if (!engineer || !transport) {
                const req: Record<string, number> = {};
                if (!engineer) req[this.engineerName] = 86;
                if (!transport) req[this.transportName] = 86;
                return requestUnits(req);
            }
            if (!this.isUsableEmptyTransport(transport, player.name, engineer.rules.size)) {
                this.transportId = undefined;
                return releaseUnits([transport.id]);
            }
            this.stage = "boarding";
        }

        if (this.stage === "boarding") {
            if (!transport || transport.hitPoints <= 0) return disbandMission("transport-lost");
            const loaded = (transport.passengerSlotCount ?? 0) > 0 && !engineer;
            if (loaded) {
                this.stage = "flanking";
                this.wpIndex = 0;
            } else if (!engineer || engineer.hitPoints <= 0) {
                return disbandMission("engineer-lost-before-board");
            } else {
                if (!this.isUsableEmptyTransport(transport, player.name, engineer.rules.size)) return disbandMission("transport-unavailable");
                if (age > BOARD_DEADLINE_TICKS) return disbandMission("board-timeout");
                const sep = posOf(engineer).distanceTo(posOf(transport));
                if (sep > 4) {
                    this.submit(context, transport, BatchableAction.toPoint(transport.id, OrderType.Move, posOf(engineer)));
                } else {
                    if (!transport.isIdle) {
                        this.submit(context, transport, BatchableAction.noTarget(transport.id, OrderType.Stop));
                    }
                    this.submit(context, engineer, BatchableAction.toTargetId(engineer.id, OrderType.EnterTransport, transport.id));
                }
                return noop();
            }
        }

        if (this.stage === "flanking") {
            if (!transport || transport.hitPoints <= 0) return disbandMission("transport-destroyed-enroute");
            const tPos = posOf(transport);
            // If target tile is currently visible and the target building was already destroyed, abort and save our Engineer!
            const targetCheckTile = game.mapApi.getTile(Math.round(this.plan.targetPos.x), Math.round(this.plan.targetPos.y));
            if (targetCheckTile && game.mapApi.isVisibleTile(targetCheckTile, player.name) && !isObservedLivingUnit(target)) {
                if (tPos.distanceTo(this.home) <= 5) {
                    return this.finishOrRecover(context, transport, "target-destroyed-returned");
                }
                this.submit(context, transport, BatchableAction.toPoint(transport.id, OrderType.Move, this.home));
                return noop();
            }

            // Abort back home if transport drops below 45% HP before reaching the drop zone
            if (transport.hitPoints < transport.maxHitPoints * 0.45 && tPos.distanceTo(this.plan.dropTile) > 6) {
                if (tPos.distanceTo(this.home) <= 6) {
                    return this.finishOrRecover(context, transport, "aborted-heavy-fire");
                }
                const esc = game.getPlayers ? planRetreatCorridor(game, player.name, tPos, this.home).waypoints[0] ?? this.home : this.home;
                this.submit(context, transport, BatchableAction.toPoint(transport.id, OrderType.Move, esc));
                return noop();
            }

            // === 1.006 Live Chaser Evasion & Dynamic Target Re-Angle (`敌军跟上追击绝不傻送：10速甩尾变向溜坦调虎离山 / 换偷空虚建筑!`) ===
            const liveEnemies = visibleEnemies(context);
            const chaserVehicles = liveEnemies.filter(
                (e) =>
                    !e.rules?.harvester &&
                    ((e.type as any) === ObjectType.Vehicle || e.name === "JUMPJET") &&
                    !!getCombatWeapon(e, transport, false, game) &&
                    posOf(e).distanceTo(tPos) <= 10.5,
            );
            const spiderNear = liveEnemies.find((e) => e.name === "DRON" && posOf(e).distanceTo(tPos) <= 7.5);
            const blockingTowers = liveEnemies.filter(
                (e) => isArmedEnemyStructure(e) && posOf(e).distanceTo(tPos) <= Math.max(6.5, estimatedDefenseRange(e, game) + 1),
            );

            if (chaserVehicles.length >= 2 && game.getPlayers) {
                reportEnemyPulledToRear(game, player.name, 225);
            }

            const distToDropNow = tPos.distanceTo(this.plan.dropTile);
            const dropCampedByTanksOrTowers =
                distToDropNow <= 8 &&
                (liveEnemies.filter(
                    (e) =>
                        !e.rules?.harvester &&
                        (e.type as any) === ObjectType.Vehicle &&
                        posOf(e).distanceTo(this.plan.dropTile) <= 7.5,
                ).length >= 2 ||
                    liveEnemies.some(
                        (e) =>
                            isArmedEnemyStructure(e) &&
                            posOf(e).distanceTo(this.plan.dropTile) <= Math.max(6.5, estimatedDefenseRange(e, game) + 1),
                    ));

            if (spiderNear || dropCampedByTanksOrTowers || blockingTowers.length > 0 || (chaserVehicles.length >= 2 && distToDropNow > 3.2) || (chaserVehicles.length >= 1 && posOf(chaserVehicles[0]).distanceTo(tPos) <= 6.2 && distToDropNow > 4)) {
                // Try switching once to another undefended enemy building away from the chasers (`声东击西换边偷`)!
                if (!this.retargetedOnce && game.getPlayers) {
                    const doc = evaluateOpponentDoctrine(game, player.name);
                    const alt = doc.undefendedHeistTargets.find(
                        (v) =>
                            v.buildingId !== this.plan.targetId &&
                            v.pos.distanceTo(tPos) >= 12 &&
                            chaserVehicles.every((c) => posOf(c).distanceTo(v.pos) >= 13),
                    );
                    if (alt && game.mapApi?.getTile && game.mapApi?.isPassableTile) {
                        const obj = game.getGameObjectData?.(alt.buildingId);
                        if (obj?.tile) {
                            const fw = alt.foundation.width ?? 3;
                            const fh = alt.foundation.height ?? 3;
                            for (const [dx, dy] of [[-1, 0], [fw, 0], [0, -1], [0, fh]]) {
                                const dt = game.mapApi.getTile(obj.tile.rx + dx, obj.tile.ry + dy);
                                if (dt && game.mapApi.isPassableTile(dt, SpeedType.Foot, false, true)) {
                                    this.retargetedOnce = true;
                                    this.plan = {
                                        targetId: alt.buildingId,
                                        targetPos: alt.pos.clone(),
                                        dropTile: new Vector2(dt.rx, dt.ry),
                                        waypoints: [new Vector2(dt.rx, dt.ry)],
                                        isConYard: Boolean(alt.rules?.constructionYard),
                                    };
                                    this.wpIndex = 0;
                                    this.submit(context, transport, BatchableAction.toPoint(transport.id, OrderType.Move, this.plan.dropTile));
                                    return noop();
                                }
                            }
                        }
                    }
                }

                // If drop zone itself is camped or HP < 65%, extract cleanly instead of feeding $1,100!
                if (dropCampedByTanksOrTowers || spiderNear || transport.hitPoints < transport.maxHitPoints * 0.65) {
                    if (tPos.distanceTo(this.home) <= 6) {
                        return this.finishOrRecover(context, transport, "evaded-enemy-interceptors");
                    }
                    const esc = game.getPlayers ? planRetreatCorridor(game, player.name, tPos, this.home).waypoints[0] ?? this.home : this.home;
                    this.submit(context, transport, BatchableAction.toPoint(transport.id, OrderType.Move, esc));
                    return noop();
                }

                // Speed-10 Tangential Juke (`利用10速切线甩开追击坦克`):
                const threats = [...chaserVehicles, ...blockingTowers];
                const tcx = threats.reduce((s, e) => s + e.tile.rx, 0) / threats.length;
                const tcy = threats.reduce((s, e) => s + e.tile.ry, 0) / threats.length;
                const away = tPos.clone().sub(new Vector2(tcx, tcy));
                if (away.length() < 0.5) away.set(1, 0);
                else away.multiplyScalar(1 / away.length());
                const toGoal = this.plan.dropTile.clone().sub(tPos);
                if (toGoal.length() > 0.5) toGoal.multiplyScalar(1 / toGoal.length());
                const perpA = new Vector2(-away.y, away.x);
                const perpB = new Vector2(away.y, -away.x);
                const chosenTan = perpA.dot(toGoal) >= perpB.dot(toGoal) ? perpA : perpB;
                const jukeDir = away.clone().multiplyScalar(0.55).add(chosenTan.multiplyScalar(0.75));
                jukeDir.multiplyScalar(7 / Math.max(0.5, jukeDir.length()));
                const jukePt = new Vector2(Math.round(tPos.x + jukeDir.x), Math.round(tPos.y + jukeDir.y));
                const jukeTile = game.mapApi.getTile(jukePt.x, jukePt.y);
                if (jukeTile && (!game.mapApi.isPassableTile || game.mapApi.isPassableTile(jukeTile, transport.rules.speedType ?? SpeedType.Wheel, false, false))) {
                    this.evadeUntilTick = tick + 24;
                    this.submit(context, transport, BatchableAction.toPoint(transport.id, OrderType.Move, jukePt));
                    return noop();
                }
            }

            while (
                this.wpIndex < this.plan.waypoints.length - 1 &&
                tPos.distanceTo(this.plan.waypoints[this.wpIndex]) <= 4.5
            ) {
                this.wpIndex++;
            }

            const currentWp = this.plan.waypoints[this.wpIndex];

            // === 1.006 Blind-Corner Drift Adjustment ("甩尾偷：动态绕到背离敌军的后墙死角1格落点") ===
            if (distToDropNow <= 7 && isObservedLivingUnit(target) && (target as any).tile && (target as any).foundation && liveEnemies.length > 0 && game.mapApi?.getTile && game.mapApi?.isPassableTile) {
                const bt = (target as any).tile;
                const fw = (target as any).foundation.width ?? 3;
                const fh = (target as any).foundation.height ?? 3;
                let bestBlind: Vector2 | undefined;
                let bestMinEnemyDist = -Infinity;
                for (let dx = -1; dx <= fw; dx++) {
                    for (let dy = -1; dy <= fh; dy++) {
                        if (dx >= 0 && dx < fw && dy >= 0 && dy < fh) continue;
                        const rx = bt.rx + dx;
                        const ry = bt.ry + dy;
                        const candT = game.mapApi.getTile(rx, ry);
                        if (!candT || game.mapApi.hasBridgeOnTile?.(candT)) continue;
                        if (!game.mapApi.isPassableTile(candT, SpeedType.Foot, false, true)) continue;
                        if (!game.mapApi.isPassableTile(candT, transport.rules.speedType ?? SpeedType.Wheel, false, false)) continue;
                        const pt = new Vector2(rx, ry);
                        const minED = Math.min(...liveEnemies.map((e) => posOf(e).distanceTo(pt)));
                        if (minED > bestMinEnemyDist) {
                            bestMinEnemyDist = minED;
                            bestBlind = pt;
                        }
                    }
                }
                if (bestBlind && bestMinEnemyDist > Math.min(...liveEnemies.map((e) => posOf(e).distanceTo(this.plan.dropTile))) + 1.5) {
                    this.plan.dropTile = bestBlind;
                    this.plan.waypoints[this.plan.waypoints.length - 1] = bestBlind;
                }
            }

            const distToDrop = tPos.distanceTo(this.plan.dropTile);

            // Pre-build 1 offensive bunker (`GAPILL` / `NALASR`) in Armory pocket once within 28 tiles of the back door!
            if (distToDrop <= 28) {
                this.tryPrechargeOffensiveBunker(context, tick + 240);
            }

            // Pre-Drop Lone Dog Snipe (`清狗再甩尾下车：若只有1只看家狗且无敌坦，FV/HTK先开火秒狗再放工程师!`):
            if (distToDrop <= 5.5 && chaserVehicles.length === 0 && blockingTowers.length === 0) {
                const guardDogs = liveEnemies.filter(
                    (e) =>
                        (e.name === "DOG" || e.name === "ADOG") &&
                        posOf(e).distanceTo(this.plan.dropTile) <= 5.5 &&
                        !!getCombatWeapon(transport, e, true, game),
                );
                if (guardDogs.length === 1 && (this.dogClearUntilTick < 0 || tick < this.dogClearUntilTick)) {
                    if (this.dogClearUntilTick < 0) this.dogClearUntilTick = tick + 42;
                    this.submit(context, transport, BatchableAction.toTargetId(transport.id, OrderType.Attack, guardDogs[0].id));
                    return noop();
                }
            }

            const tightThreshold = game.getPlayers ? 1.65 : 2.4;
            const atDropZone =
                this.wpIndex === this.plan.waypoints.length - 1 &&
                distToDrop <= tightThreshold;

            if (atDropZone) {
                if (!isObservedLivingUnit(target)) {
                    return this.finishOrRecover(context, transport, "target-missing-on-arrival");
                }
                this.stage = "unloading";
                this.submit(context, transport, BatchableAction.noTarget(transport.id, OrderType.DeploySelected));
                return noop();
            }

            this.submit(context, transport, BatchableAction.toPoint(transport.id, OrderType.Move, currentWp));
            return noop();
        }

        if (this.stage === "unloading" || this.stage === "capturing") {
            if (!isObservedLivingUnit(target)) {
                clearHoldingHeistBunker(game, player.name);
                return this.finishOrRecover(context, transport, "target-destroyed");
            }
            this.tryPrechargeOffensiveBunker(context, tick + 240);
            if (engineer && engineer.hitPoints > 0) {
                this.stage = "capturing";
                const prev = this.lastOrder.get(engineer.id);
                if (!prev || prev.action.orderType !== OrderType.Capture || (engineer.isIdle && tick >= prev.tick + 24)) {
                    player.actions.orderUnits([engineer.id], OrderType.Capture, this.plan.targetId);
                    this.lastOrder.set(engineer.id, {
                        action: BatchableAction.toTargetId(engineer.id, OrderType.Capture, this.plan.targetId),
                        tick,
                    });
                }
                // Escort + Empty-Car Tail-Whip Decoy (`下车后空车秒杀护院狗；若敌坦赶来则空车反向甩尾拉枪线掩护工程师进门!`):
                if (transport && transport.hitPoints > 0 && (transport.passengerSlotCount ?? 0) === 0) {
                    const liveHostiles = visibleEnemies(context);
                    const nearDogOrGuard = liveHostiles
                        .filter(
                            (e) =>
                                (e.type as any) === ObjectType.Infantry &&
                                posOf(e).distanceTo(posOf(engineer)) <= 7.5 &&
                                !!getCombatWeapon(transport, e, true, game),
                        )
                        .sort((a, b) => posOf(a).distanceTo(posOf(engineer)) - posOf(b).distanceTo(posOf(engineer)) || a.id - b.id)[0];
                    if (nearDogOrGuard) {
                        this.submit(context, transport, BatchableAction.toTargetId(transport.id, OrderType.Attack, nearDogOrGuard.id));
                    } else {
                        const closingTank = liveHostiles
                            .filter((e) => (e.type as any) === ObjectType.Vehicle && !e.rules?.harvester && posOf(e).distanceTo(posOf(engineer)) <= 10)
                            .sort((a, b) => posOf(a).distanceTo(posOf(engineer)) - posOf(b).distanceTo(posOf(engineer)))[0];
                        if (closingTank) {
                            const engPos = posOf(engineer);
                            const tankPos = posOf(closingTank);
                            const perp = new Vector2(-(tankPos.y - engPos.y), tankPos.x - engPos.x);
                            if (perp.length() < 0.5) perp.set(1, 0);
                            else perp.multiplyScalar(6 / perp.length());
                            const decoyPt = new Vector2(Math.round(tankPos.x + perp.x), Math.round(tankPos.y + perp.y));
                            const dt = game.mapApi.getTile(decoyPt.x, decoyPt.y);
                            if (dt && (!game.mapApi.isPassableTile || game.mapApi.isPassableTile(dt, transport.rules.speedType ?? SpeedType.Wheel, false, false))) {
                                this.submit(context, transport, BatchableAction.toPoint(transport.id, OrderType.Move, decoyPt));
                            }
                        }
                    }
                }
                return noop();
            }

            // Still waiting for transport unload animation to complete
            if (!transport || transport.hitPoints <= 0) {
                return disbandMission("heist-wiped-at-drop");
            }
            if ((transport.passengerSlotCount ?? 0) > 0) {
                this.submit(context, transport, BatchableAction.noTarget(transport.id, OrderType.DeploySelected));
                return noop();
            }
            return disbandMission("engineer-killed-on-unload");
        }

        return noop();
    }
}

export class ArmoredHeistMissionFactory {
    private lastCheck = -Infinity;
    private nextAllowedTick = 4200;
    private paidAttempts = 0;
    private capturedWatch = new Map<number, { capTick: number; bunkersPlaced: number }>();

    maybeCreateMissions(
        context: SupabotContext,
        controller: MissionController,
        logger: DebugLogger,
        donorArmy?: Mission<any> & { getAttackArea(): Vector2 },
    ): void {
        const mainAttackArea = donorArmy?.getAttackArea();
        if (context.difficulty !== "brutal") return;
        const { game, player } = context;
        const tick = game.getCurrentTick();

        // Post-capture combo ("偷基地 -> 秒拍进攻地堡骑脸敌矿场/矿车 -> 危险态再秒卖 $1500"):
        // Check stolen enemy core buildings every 6 ticks so ready bunkers slam down on the very first frame!
        if (this.capturedWatch.size > 0 && tick % 6 === 0) {
            const playerData = game.getPlayerData(player.name);
            const soviet = isSovietCountry(playerData.country?.name);
            const bunkerName = soviet ? "NALASR" : "GAPILL";
            const enemies = game
                .getVisibleUnits(player.name, "enemy")
                .map((id) => game.getUnitData(id))
                .filter((e): e is UnitData => isObservedLivingUnit(e) && !isOwnedByNeutral(e));

            for (const [bId, watch] of this.capturedWatch) {
                if (tick - watch.capTick > 1500) {
                    this.capturedWatch.delete(bId);
                    continue;
                }
                const b = game.getUnitData(bId);
                if (!b || b.owner !== player.name || b.hitPoints <= 0) {
                    this.capturedWatch.delete(bId);
                    continue;
                }

                // Step 1: If Armory has a Ready offensive defense (`GAPILL`/`NALASR`/`GTGCAN`/`TESLA`/`ATESLA`),
                // SLAM IT DOWN RIGHT ONTO THE ENEMY'S REFINERY / HARVESTERS / BARRACKS!
                const armoryQueue = player.production?.getQueueData?.(QueueType.Armory);
                const readyRule = armoryQueue?.status === QueueStatus.Ready ? armoryQueue.items[0]?.rules : undefined;
                if (
                    readyRule &&
                    ["GAPILL", "NALASR", "GTGCAN", "TESLA", "ATESLA"].includes(readyRule.name) &&
                    game.canPlaceBuilding
                ) {
                    const dropSite = selectForwardBunkerDropTile(game, player.name, b, readyRule.name, enemies);
                    if (dropSite) {
                        clearHoldingHeistBunker(game, player.name);
                        player.actions.placeBuilding?.(readyRule.name, dropSite.rx, dropSite.ry);
                        watch.bunkersPlaced++;
                        logger(`Heist forward bunker SLAMMED: ${readyRule.name} at (${dropSite.rx},${dropSite.ry}) onto enemy economy!`);
                        continue; // Wait at least 1 cycle before deciding whether to sell the captured anchor!
                    }
                }

                // If we haven't placed a forward bunker yet and the captured building has healthy HP (>= 55%),
                // queue/hold 1 quick $500 GAPILL/NALASR so we get an offensive turret inside the enemy base!
                const activeItem = armoryQueue?.items?.[0];
                const bunkerInProgress =
                    watch.bunkersPlaced === 0 &&
                    b.hitPoints >= b.maxHitPoints * 0.52 &&
                    Boolean(
                        activeItem &&
                            (activeItem.rules.name === "GAPILL" || activeItem.rules.name === "NALASR") &&
                            (armoryQueue?.status === QueueStatus.Active || armoryQueue?.status === QueueStatus.Ready),
                    );

                if (
                    watch.bunkersPlaced < 2 &&
                    armoryQueue?.status === QueueStatus.Idle &&
                    playerData.credits >= 500 &&
                    b.hitPoints >= b.maxHitPoints * 0.7
                ) {
                    const availArmory = player.production.getAvailableObjects(QueueType.Armory);
                    const bRule = availArmory.find((r) => r.name === bunkerName);
                    if (bRule) {
                        player.actions.queueForProduction?.(QueueType.Armory, bRule.name, bRule.type, 1);
                        markHoldingHeistBunker(game, player.name, tick + 240);
                    }
                } else if (bunkerInProgress) {
                    markHoldingHeistBunker(game, player.name, tick + 90);
                }

                const bPos = posOf(b);
                const enemyClosingIn = enemies.some(
                    (e) =>
                        (e.rules.isSelectableCombatant || isArmedEnemyStructure(e) || e.name === "ENGINEER" || e.name === "SENGINEER") &&
                        !e.rules.harvester &&
                        posOf(e).distanceTo(bPos) <= 13,
                );
                const criticallyDamaged = b.hitPoints < b.maxHitPoints * 0.48;
                const takingDamage = b.hitPoints < b.maxHitPoints * 0.82;
                const causesLowPower = Boolean(playerData.power?.isLowPower && (b.rules.power ?? 0) < 0);

                // Hold selling for a couple seconds if our offensive bunker is almost ready and anchor still has >= 52% HP!
                if (bunkerInProgress && !criticallyDamaged) {
                    continue;
                }

                if (criticallyDamaged || enemyClosingIn || takingDamage || causesLowPower) {
                    clearHoldingHeistBunker(game, player.name);
                    logger(`Heist cash-out: selling captured building #${bId} (${b.name}) after ${watch.bunkersPlaced} forward bunker(s)!`);
                    player.actions.sellBuilding?.(bId);
                    this.capturedWatch.delete(bId);
                }
            }
        }

        if (context.campaign?.intent === "defend" || context.campaign?.intent === "recover") return;
        const multiFrontDistracting = game.getPlayers
            ? isMainFrontPinningEnemy(game, player.name) || getMultiFrontState(game, player.name).flankRaidActive
            : false;
        const effectiveCooldown = multiFrontDistracting ? Math.min(this.nextAllowedTick, tick) : this.nextAllowedTick;
        if (tick < this.lastCheck + 75 || tick < effectiveCooldown || this.paidAttempts >= 3) return;
        this.lastCheck = tick;

        if (
            controller.getMissions().some((m) => m.isActive() && m instanceof ArmoredHeistMission) ||
            findBaseThreat(context)
        ) {
            return;
        }

        // Opponent-Centric Vulnerability Gate (`对手哪里薄弱没防偷才去偷；围墙+狗+地堡封死绝不盲送!`):
        if (game.getPlayers) {
            const doc = evaluateOpponentDoctrine(game, player.name);
            if (doc.enemyBaseKnown && doc.undefendedHeistTargets.length === 0) {
                return;
            }
        }

        const playerData = game.getPlayerData(player.name);
        const soviet = isSovietCountry(playerData.country?.name);
        const engineerName = soviet ? "SENGINEER" : "ENGINEER";
        const transportName = soviet ? "HTK" : "FV";

        const availInf = player.production.getAvailableObjects(QueueType.Infantry);
        const availVeh = player.production.getAvailableObjects(QueueType.Vehicles);
        const engRule = availInf.find((r) => r.name === engineerName);
        const transRule = availVeh.find((r) => r.name === transportName);
        if (!engRule || !transRule || !canCarryHeistEngineer(engRule.size, transRule.passengers, transRule.sizeLimit)) return;

        const ownUnits = game
            .getVisibleUnits(player.name, "self")
            .map((id) => game.getUnitData(id))
            .filter((u): u is UnitData => !!u && u.hitPoints > 0);

        const refineries = ownUnits.filter((u) => u.rules.refinery).length;
        const factories = ownUnits.filter((u) => u.rules.weaponsFactory).length;
        const harvesters = ownUnits.filter((u) => u.rules.harvester).length;
        const coreTanks = ownUnits.filter((u) => ["MTNK", "HTNK", "APOC", "SREF", "MGTK"].includes(u.name)).length;

        if (factories < 1 || refineries < 2 || harvesters < 2 || coreTanks < 4) return;

        const enemyAirCount = game.getVisibleUnits(
            player.name,
            "enemy",
            (r) => r.type === ObjectType.Aircraft || r.name === "JUMPJET" || r.name === "ZEP",
        ).length;

        // Reuse an existing healthy empty FV/HTK when there is no enemy air threat so we spend 0 War Factory ticks!
        const reusableTransport =
            enemyAirCount === 0
                ? ownUnits.find(
                      (u) =>
                          u.name === transportName &&
                          (u.passengerSlotCount ?? 0) === 0 &&
                          canCarryHeistEngineer(engRule.size, u.passengerSlotMax ?? u.rules.passengers, u.rules.sizeLimit) &&
                          u.hitPoints >= u.maxHitPoints * 0.85 &&
                          u.canMove,
                  )
                : undefined;

        if (game.getPlayers) {
            const hostiles = game
                .getPlayers()
                .filter((n) => n !== player.name && !game.areAlliedPlayers(player.name, n) && game.getPlayerData(n).isCombatant);
            const allHostilesSoviet =
                hostiles.length > 0 && hostiles.every((n) => isSovietCountry(game.getPlayerData(n).country?.name));
            if (allHostilesSoviet) {
                const sovietMinCash = reusableTransport ? 1200 : 2200;
                if (
                    this.paidAttempts >= 1 ||
                    tick < 12000 ||
                    harvesters < 5 ||
                    factories < 2 ||
                    coreTanks < 8 ||
                    playerData.credits < sovietMinCash
                ) {
                    return;
                }
            }
        }

        const needTankLeadFirst = !reusableTransport && game.getCurrentTick() < 11000;
        if (needTankLeadFirst && (harvesters < 3 || coreTanks < 5)) return;

        const hasStrongCashflow = harvesters >= 3 && refineries >= 2 && coreTanks >= 5;
        const minCashNeeded = reusableTransport ? 150 : hasStrongCashflow ? 450 : 950;
        if (playerData.credits < minCashNeeded) return;

        const home = playerData.startLocation;
        const plan = planArmoredHeist(
            game,
            player.name,
            home,
            transRule.speedType ?? SpeedType.Wheel,
            mainAttackArea,
        );
        if (!plan) return;

        const mission = new ArmoredHeistMission(
            `armoredHeist_${tick}`,
            plan,
            engineerName,
            transportName,
            home,
            tick,
            (capturedId, capTick) => {
                this.capturedWatch.set(capturedId, { capTick, bunkersPlaced: 0 });
                // Reward a successful capture by allowing another heist later without counting as a failed waste!
                this.paidAttempts = Math.max(0, this.paidAttempts - 1);
                this.nextAllowedTick = capTick + 2700;
            },
            controller,
            logger,
            reusableTransport?.id,
            donorArmy,
        ).withOnFinish((_ids, reason) => {
            logger(`ArmoredHeist target=#${plan.targetId} finished=${reason}`);
            reportHeistStatus(game, player.name, false);
            if (reason !== "captured") {
                clearHoldingHeistBunker(game, player.name);
                this.paidAttempts++;
                this.nextAllowedTick = game.getCurrentTick() + 3000;
            }
        });
        reportHeistStatus(game, player.name, true, plan.targetPos);

        if (controller.addMission(mission)) {
            // Release borrowed transport from FieldArmyMission so MissionController's specific-ID claim succeeds immediately!
            if (reusableTransport && donorArmy) {
                donorArmy.removeUnit(reusableTransport.id);
            }
            logger(`ArmoredHeist launched -> #${plan.targetId} via (${plan.waypoints.map((w) => `${w.x},${w.y}`).join(" -> ")})`);
        }
    }
}
