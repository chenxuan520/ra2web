import { isObservedLivingUnit } from "../../common/observedUnit";
import { GameApi, ObjectType, OrderType, QueueStatus, QueueType, SpeedType, TechnoRules, Tile, UnitData, Vector2 } from "../../../../game-api";
import { MissionContext, SupabotContext } from "../../common/context";
import { DebugLogger, isOwnedByNeutral } from "../../common/utils";
import { BatchableAction } from "../actionBatcher";
import { Mission, MissionAction, disbandMission, noop, releaseUnits, requestSpecificUnits, requestUnits } from "../mission";
import { MissionController } from "../missionController";
import { estimatedDefenseRange, getKnownEnemyBuildings, isArmedEnemyStructure } from "../../common/enemyIntel";
import { sampleBattlefieldAt } from "../../common/battlefieldField";
import { findBaseThreat } from "./strategicTargets";
import { getCombatWeapon } from "./squads/tacticalTargeting";
import { isSovietCountry } from "../../../strategy/basicInfantryBudget";

const posOf = (u: { tile: { rx: number; ry: number } }) => new Vector2(u.tile.rx, u.tile.ry);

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
 * Hold a pre-built `GAPILL` / `NALASR` at `QueueStatus.Ready` in pocket (`手里捏地堡` at 0 power drain!):
 * - Immediately releases (`returns false`) the instant ANY enemy Engineer, Transport (`FV`/`HTK`), Spider,
 *   or Raider enters within 20 tiles of our own ConYard / Factory / Refinery so `QueueController` slams it down in 0 ticks!
 * - Holds (`returns true`) during offensive Heist runs OR during peacetime (`owned === 0` placed bunkers)
 *   so we always keep 1 instant-cast anti-heist / offensive-slam bunker ready in hand!
 */
export function isHoldingHeistBunker(game: GameApi, playerName: string, buildingName: string): boolean {
    if (buildingName !== "GAPILL" && buildingName !== "NALASR") return false;

    const anchors = game
        .getVisibleUnits(playerName, "self", (r) => r.constructionYard || r.weaponsFactory || r.refinery)
        .map((id) => game.getUnitData?.(id) ?? game.getGameObjectData?.(id))
        .filter((u): u is UnitData => !!u && !!u.tile);

    const hasHomeIntruder = game
        .getVisibleUnits(playerName, "enemy", (r) => r.isSelectableCombatant && !r.harvester)
        .some((id) => {
            const e = game.getUnitData?.(id);
            if (!e?.tile) return false;
            return anchors.some((a) => (e.tile.rx - a.tile.rx) ** 2 + (e.tile.ry - a.tile.ry) ** 2 <= 26 * 26);
        });

    // Home base under attack/heist -> release any held Ready bunker immediately for 0-tick body-block / anti-heist slam!
    if (hasHomeIntruder) return false;

    const until = activeHeistHoldUntil.get(game)?.get(playerName) ?? 0;
    return game.getCurrentTick() < until;
}

/**
 * Pro Anti-Heist Reflex (`秒拍口袋地堡 + 工程师贴脸秒收基地车防偷`):
 * If an enemy Engineer (`ENGINEER` / `SENGINEER`) gets within 5.5 tiles of our Construction Yard
 * without a friendly Pillbox/Sentry Gun or Dog right on top of it, pack the ConYard (`OrderType.Move`)
 * into an un-capturable MCV and order nearby units to eliminate the Engineer!
 */
export function defendOwnConYardAgainstHeist(context: SupabotContext, logger?: DebugLogger): void {
    const { game, player } = context;
    const conyardIds = game.getVisibleUnits(player.name, "self", (r) => r.constructionYard);
    if (conyardIds.length === 0) return;

    const enemyEngineers = game
        .getVisibleUnits(player.name, "enemy", (r) => r.name === "ENGINEER" || r.name === "SENGINEER")
        .map((id) => game.getUnitData(id))
        .filter((e): e is UnitData => isObservedLivingUnit(e) && !!e.tile);
    if (enemyEngineers.length === 0) return;

    const ownAntiInfantryDefenders = game
        .getVisibleUnits(player.name, "self", (r) =>
            ["GAPILL", "NALASR", "DOG", "ADOG", "E1", "E2", "FV", "HTK", "DRON", "MTNK", "HTNK"].includes(r.name),
        )
        .map((id) => game.getUnitData(id))
        .filter((u): u is UnitData => !!u && !!u.tile && u.hitPoints > 0);

    const factories = game
        .getVisibleUnits(player.name, "self", (r) => r.weaponsFactory)
        .map((id) => game.getUnitData(id))
        .filter((u): u is UnitData => !!u && !!u.tile);

    for (const cyId of conyardIds) {
        const cy = game.getUnitData(cyId);
        if (!cy?.tile) continue;
        const cyCenter = new Vector2(cy.tile.rx + 1.5, cy.tile.ry + 1.5);

        const nearbyEngineer = enemyEngineers.find((eng) => posOf(eng).distanceTo(cyCenter) <= 6.5);
        if (!nearbyEngineer) continue;

        // First order nearby mobile defenders (`<= 6` tiles) to intercept/bite/crush the dismounted Engineer!
        const mobileInterceptors = ownAntiInfantryDefenders.filter(
            (g) => g.canMove && posOf(g).distanceTo(posOf(nearbyEngineer)) <= 6.0,
        );
        if (mobileInterceptors.length > 0) {
            player.actions.orderUnits(
                mobileInterceptors.slice(0, 2).map((g) => g.id),
                OrderType.Attack,
                nearbyEngineer.id,
            );
        }

        // Pro `CP07` Discipline: NEVER pack ConYard for transports (`FV`/`HTK`), ONLY when an on-foot Engineer is within <= 5.6 tiles
        // (`ConYard 4x4 footprint radius is 2.1 tiles + ~22-tick UndeployInto animation requires >= 5.5 tiles from cyCenter!`)
        if (posOf(nearbyEngineer).distanceTo(cyCenter) > 5.6) continue;

        const coveredByDefense = ownAntiInfantryDefenders.some((g) => {
            const maxR =
                g.name === "DOG" || g.name === "ADOG"
                    ? 3.6
                    : g.name === "GAPILL" || g.name === "NALASR"
                      ? 6.0
                      : 0;
            return maxR > 0 && posOf(g).distanceTo(posOf(nearbyEngineer)) <= maxR;
        });
        if (coveredByDefense) continue;

        // Pack the ConYard (`OrderType.Move` -> `UndeployIntoTask`) toward our War Factory so the Engineer cannot capture it!
        const retreatTarget = factories[0]
            ? posOf(factories[0])
            : cyCenter.clone().add(cyCenter.clone().sub(posOf(nearbyEngineer)));
        player.actions.orderUnits([cy.id], OrderType.Move, Math.round(retreatTarget.x), Math.round(retreatTarget.y));
        logger?.(`Anti-Heist Reflex: packing ConYard #${cy.id} to dodge enemy ${nearbyEngineer.name} #${nearbyEngineer.id}!`);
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
    private stage: "preparing" | "boarding" | "flanking" | "unloading" | "capturing" = "preparing";
    private engineerId?: number;
    private transportId?: number;
    private wpIndex = 0;
    private lastOrder = new Map<number, { action: BatchableAction; tick: number }>();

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

    _onAiUpdate(context: MissionContext): MissionAction {
        if (context.difficulty !== "brutal") return disbandMission("not-brutal");
        const { game, player } = context;
        const tick = game.getCurrentTick();

        const target = game.getUnitData(this.plan.targetId);
        if (target && target.owner === player.name) {
            this.onCapturedBuilding(this.plan.targetId, tick);
            return disbandMission("captured");
        }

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

        if (tick - this.createdAt > 3600) {
            if (transport && (transport.passengerSlotCount ?? 0) > 0) {
                this.submit(context, transport, BatchableAction.noTarget(transport.id, OrderType.DeploySelected));
            }
            return disbandMission("heist-timeout");
        }

        // Immediately reclaim our unloaded engineer the frame LeaveTransport unlimbos it!
        if (engineer && engineer.owner === player.name && !this.getUnitIds().includes(engineer.id)) {
            return requestSpecificUnits([engineer.id], 96);
        }

        if (this.stage === "preparing") {
            if (tick - this.createdAt > 1500) {
                return disbandMission("prepare-timeout");
            }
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
                    if (candidateTrans && candidateTrans.owner === player.name && (candidateTrans.passengerSlotCount ?? 0) === 0) {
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
                            return !!u && (u.passengerSlotCount ?? 0) === 0 && u.hitPoints > 0;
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
                                .find((u) => u.name === this.transportName && (u.passengerSlotCount ?? 0) === 0 && u.hitPoints >= u.maxHitPoints * 0.8);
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
            if ((transport.passengerSlotCount ?? 0) > 0) {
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
                if (tick - this.createdAt > 2100) return disbandMission("board-timeout");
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
            // If target tile is currently visible and the target building was already destroyed, abort and save our Engineer!
            const targetCheckTile = game.mapApi.getTile(Math.round(this.plan.targetPos.x), Math.round(this.plan.targetPos.y));
            if (targetCheckTile && game.mapApi.isVisibleTile(targetCheckTile, player.name) && !isObservedLivingUnit(target)) {
                if (posOf(transport).distanceTo(this.home) <= 5) {
                    this.submit(context, transport, BatchableAction.noTarget(transport.id, OrderType.DeploySelected));
                    return disbandMission("target-destroyed-returned");
                }
                this.submit(context, transport, BatchableAction.toPoint(transport.id, OrderType.Move, this.home));
                return noop();
            }

            // Abort back home if transport drops below 35% HP before reaching the drop zone
            if (transport.hitPoints < transport.maxHitPoints * 0.35 && posOf(transport).distanceTo(this.plan.dropTile) > 9) {
                this.submit(context, transport, BatchableAction.toPoint(transport.id, OrderType.Move, this.home));
                if (posOf(transport).distanceTo(this.home) <= 6) {
                    this.submit(context, transport, BatchableAction.noTarget(transport.id, OrderType.DeploySelected));
                    return disbandMission("aborted-heavy-fire");
                }
                return noop();
            }

            while (
                this.wpIndex < this.plan.waypoints.length - 1 &&
                posOf(transport).distanceTo(this.plan.waypoints[this.wpIndex]) <= 4.5
            ) {
                this.wpIndex++;
            }

            const currentWp = this.plan.waypoints[this.wpIndex];
            const distToDrop = posOf(transport).distanceTo(this.plan.dropTile);

            // Pre-build 1 offensive bunker (`GAPILL` / `NALASR`) in Armory pocket once within 28 tiles of the back door!
            if (distToDrop <= 28) {
                this.tryPrechargeOffensiveBunker(context, tick + 240);
            }

            const atDropZone =
                this.wpIndex === this.plan.waypoints.length - 1 &&
                distToDrop <= 2.4;

            if (atDropZone) {
                if (!isObservedLivingUnit(target)) {
                    return disbandMission("target-missing-on-arrival");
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
                return disbandMission("target-destroyed");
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
                // Escort micro: unloaded transport shoots any nearby enemy dog/infantry trying to intercept our Engineer!
                if (transport && transport.hitPoints > 0 && (transport.passengerSlotCount ?? 0) === 0) {
                    const nearDogOrGuard = game
                        .getVisibleUnits(player.name, "enemy")
                        .map((id) => game.getUnitData(id))
                        .filter(
                            (e): e is UnitData =>
                                isObservedLivingUnit(e) &&
                                (e.type as any) === ObjectType.Infantry &&
                                posOf(e).distanceTo(posOf(engineer)) <= 7 &&
                                !!getCombatWeapon(transport, e, true, game),
                        )
                        .sort((a, b) => posOf(a).distanceTo(posOf(engineer)) - posOf(b).distanceTo(posOf(engineer)) || a.id - b.id)[0];
                    if (nearDogOrGuard) {
                        this.submit(context, transport, BatchableAction.toTargetId(transport.id, OrderType.Attack, nearDogOrGuard.id));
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

        if (tick < this.lastCheck + 90 || tick < this.nextAllowedTick || this.paidAttempts >= 2) return;
        this.lastCheck = tick;

        if (
            controller.getMissions().some((m) => m.isActive() && m instanceof ArmoredHeistMission) ||
            findBaseThreat(context)
        ) {
            return;
        }

        const playerData = game.getPlayerData(player.name);
        const soviet = isSovietCountry(playerData.country?.name);
        const engineerName = soviet ? "SENGINEER" : "ENGINEER";
        const transportName = soviet ? "HTK" : "FV";

        const availInf = player.production.getAvailableObjects(QueueType.Infantry);
        const availVeh = player.production.getAvailableObjects(QueueType.Vehicles);
        const engRule = availInf.find((r) => r.name === engineerName);
        const transRule = availVeh.find((r) => r.name === transportName);
        if (!engRule || !transRule) return;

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
                          u.hitPoints >= u.maxHitPoints * 0.85 &&
                          u.canMove,
                  )
                : undefined;

        const hasStrongCashflow = harvesters >= 3 && refineries >= 2 && coreTanks >= 4;
        const minCashNeeded = reusableTransport ? 150 : hasStrongCashflow ? 250 : 750;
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
            if (reason !== "captured") {
                clearHoldingHeistBunker(game, player.name);
                this.paidAttempts++;
                this.nextAllowedTick = game.getCurrentTick() + 3600;
            }
        });

        if (controller.addMission(mission)) {
            // Release borrowed transport from FieldArmyMission so MissionController's specific-ID claim succeeds immediately!
            if (reusableTransport && donorArmy) {
                donorArmy.removeUnit(reusableTransport.id);
            }
            logger(`ArmoredHeist launched -> #${plan.targetId} via (${plan.waypoints.map((w) => `${w.x},${w.y}`).join(" -> ")})`);
        }
    }
}
