import { BuildStatus } from "@/game/gameobject/Building";
import { isObservedLivingUnit } from "../../common/observedUnit";
import { GameApi, ObjectType, OrderType, SpeedType, UnitData, Vector2, ZoneType } from "../../../../game-api";
import { MissionContext } from "../../common/context";
import { sp } from "../../../strategy/params";
import { DebugLogger, isOwnedByNeutral } from "../../common/utils";
import { BatchableAction } from "../actionBatcher";
import { Mission, MissionAction, noop, releaseUnits, requestSpecificUnits } from "../mission";
import { MissionController } from "../missionController";
import type { FieldArmyMission } from "./fieldArmyMission";
import { chooseTacticalTarget, getCombatWeapon, isFiringBurst } from "./squads/tacticalTargeting";
import { predictIncomingThreatsToPoint } from "../../common/enemyIntel";
import { updateParasiteWatch } from "../../common/parasiteCure";
import { isDecisiveAllOutWindow } from "../../common/multiFrontCoordinator";

const ESCORT_VEHICLE_NAMES = new Set(["HTNK", "MTNK", "FV", "HTK", "MGTK"]);
const CORE_TANK_NAMES = new Set(["HTNK", "MTNK", "APOC", "SREF", "MGTK"]);

export type MinerRetreatOrders = Map<number, { refineryId: number; tick: number }>;

const posOf = (u: { tile: { rx: number; ry: number } }) => new Vector2(u.tile.rx, u.tile.ry);

type MinerDamageState = Map<number, { hp: number; damagedAt: number }>;
type HazardMarker = { x: number; y: number; tick: number; intensity: number };

const minerDamageByGame = new WeakMap<GameApi, Map<string, MinerDamageState>>();
const minerHazardsByGame = new WeakMap<GameApi, Map<string, HazardMarker[]>>();
const lastChronoPurgeTick = new WeakMap<GameApi, Map<number, number>>();
const lastHarvDroneAttackTick = new WeakMap<GameApi, Map<number, { targetId: number; tick: number }>>();

const HAZARD_DECAY_TICKS = 675; // 45s ambush memory on raided ore/gem patches

export function recordMinerHazardZone(game: GameApi, playerName: string, x: number, y: number, intensity = 90): void {
    let byPlayer = minerHazardsByGame.get(game);
    if (!byPlayer) {
        byPlayer = new Map();
        minerHazardsByGame.set(game, byPlayer);
    }
    const tick = game.getCurrentTick();
    let list = byPlayer.get(playerName);
    if (!list || (list.length > 0 && tick < list[0].tick - 10)) {
        list = [];
        byPlayer.set(playerName, list);
    }
    // Refresh nearby existing marker within 8 tiles instead of stacking infinitely
    const existing = list.find((h) => (h.x - x) ** 2 + (h.y - y) ** 2 <= 64);
    if (existing) {
        existing.tick = tick;
        existing.intensity = Math.max(existing.intensity, intensity);
    } else {
        list.push({ x, y, tick, intensity });
    }
    if (list.length > 12) list.shift();
}

export function getMinerHazardHeatAt(game: GameApi, playerName: string, pt: Vector2): number {
    const list = minerHazardsByGame.get(game)?.get(playerName);
    if (!list || list.length === 0) return 0;
    const tick = game.getCurrentTick();
    let maxHeat = 0;
    for (let i = list.length - 1; i >= 0; i--) {
        const h = list[i];
        const age = tick - h.tick;
        if (age < 0 || age > HAZARD_DECAY_TICKS) {
            list.splice(i, 1);
            continue;
        }
        const dist = Math.hypot(pt.x - h.x, pt.y - h.y);
        if (dist <= 15) {
            const timeFactor = 1 - age / HAZARD_DECAY_TICKS;
            const spaceFactor = 1 - dist / 18;
            const heat = h.intensity * timeFactor * spaceFactor;
            if (heat > maxHeat) maxHeat = heat;
        }
    }
    return maxHeat;
}

export function updateMinerDamageWatch(game: GameApi, playerName: string, miners: UnitData[]): Set<number> {
    let byPlayer = minerDamageByGame.get(game);
    if (!byPlayer) {
        byPlayer = new Map();
        minerDamageByGame.set(game, byPlayer);
    }
    let state = byPlayer.get(playerName);
    if (!state) {
        state = new Map();
        byPlayer.set(playerName, state);
    }
    const tick = game.getCurrentTick();
    const liveIds = new Set(miners.map((m) => m.id));
    for (const id of state.keys()) {
        if (!liveIds.has(id)) state.delete(id);
    }

    const activelyDamagedIds = new Set<number>();
    for (const m of miners) {
        const prev = state.get(m.id);
        let damagedAt = prev?.damagedAt ?? -Infinity;
        if (prev && tick < prev.damagedAt - 10) {
            damagedAt = -Infinity;
        }
        if (prev && m.hitPoints < prev.hp) {
            damagedAt = tick;
            activelyDamagedIds.add(m.id);
            recordMinerHazardZone(game, playerName, m.tile.rx, m.tile.ry, 95);
        } else if (tick - damagedAt <= 240) {
            activelyDamagedIds.add(m.id);
        }
        state.set(m.id, { hp: m.hitPoints, damagedAt });
    }
    return activelyDamagedIds;
}

export function evacuateLiveDamagedMiners(
    game: GameApi,
    playerName: string,
    actions: { orderUnits(ids: number[], order: OrderType, x?: any, y?: any): void },
    allMiners: UnitData[],
    enemies: UnitData[],
    retreatHpRatio: number,
    retreatThreatRadius: number,
    safeRefineryRadius: number,
    retreatOrders?: MinerRetreatOrders,
): Set<number> {
    const activelyDamaged = updateMinerDamageWatch(game, playerName, allMiners);
    const infestedIds = updateParasiteWatch(game, playerName);
    const threatened = new Set<number>();
    const tick = game.getCurrentTick();
    for (const miner of allMiners) {
        if (!miner.canMove) continue;
        const minerPosition = posOf(miner);

        // A Chrono Miner can evict an attached parasite through a real teleport to a free dock.
        if (miner.name === "CMIN" && infestedIds.has(miner.id)) {
            threatened.add(miner.id);
            let purgeMap = lastChronoPurgeTick.get(game);
            if (!purgeMap) {
                purgeMap = new Map();
                lastChronoPurgeTick.set(game, purgeMap);
            }
            const lastPurge = purgeMap.get(miner.id) ?? -Infinity;
            if (tick < lastPurge || tick - lastPurge >= 90) {
                const openTeleportRef = game
                    .getVisibleUnits(playerName, "self", (r) => r.refinery)
                    .map((id) => game.getUnitData(id))
                    .filter((ref): ref is UnitData => !!ref?.tile && Number(ref.buildStatus) === BuildStatus.Ready &&
                        ref.hitPoints > 0 && !ref.isWarpedOut && ref.isPoweredOn !== false &&
                        posOf(ref).distanceTo(minerPosition) > 2.2 &&
                        !enemies.some(enemy => getCombatWeapon(enemy, miner, true, game) &&
                            posOf(enemy).distanceTo(posOf(ref)) <= safeRefineryRadius) &&
                        !allMiners.some(other => other.id !== miner.id && posOf(other).distanceToSquared(posOf(ref)) <= 12))
                    .sort((a, b) => posOf(a).distanceToSquared(minerPosition) - posOf(b).distanceToSquared(minerPosition) ||
                        a.id - b.id)[0];
                if (openTeleportRef) {
                    actions.orderUnits([miner.id], OrderType.Dock, openTeleportRef.id);
                    purgeMap.set(miner.id, tick);
                    retreatOrders?.set(miner.id, { refineryId: openTeleportRef.id, tick });
                    continue;
                }
            } else {
                continue;
            }
        }

        const takingLiveFire = activelyDamaged.has(miner.id) && miner.hitPoints < miner.maxHitPoints * 0.85;
        if (miner.name === "HARV" && !infestedIds.has(miner.id) && miner.hitPoints >= miner.maxHitPoints * 0.55) {
            const hasNonSpiderThreatNear = enemies.some(
                (e) =>
                    e.name !== "DRON" &&
                    e.name !== "TERROR" &&
                    !e.rules.harvester &&
                    !!getCombatWeapon(e, miner, true, game) &&
                    posOf(e).distanceTo(minerPosition) <= Math.max(9, retreatThreatRadius),
            );
            if (!hasNonSpiderThreatNear) {
                const closingDrone = enemies
                    .filter(
                        (e) =>
                            (e.name === "DRON" || e.name === "TERROR") &&
                            posOf(e).distanceTo(minerPosition) <= 7.5 &&
                            !!getCombatWeapon(miner, e, true, game),
                    )
                    .sort((a, b) => posOf(a).distanceToSquared(minerPosition) - posOf(b).distanceToSquared(minerPosition) || a.id - b.id)[0];
                if (closingDrone) {
                    threatened.add(miner.id);
                    let atkMap = lastHarvDroneAttackTick.get(game);
                    if (!atkMap) {
                        atkMap = new Map();
                        lastHarvDroneAttackTick.set(game, atkMap);
                    }
                    const prevAtk = atkMap.get(miner.id);
                    if (!prevAtk || prevAtk.targetId !== closingDrone.id || tick < prevAtk.tick || tick - prevAtk.tick >= 24) {
                        actions.orderUnits([miner.id], OrderType.Attack, closingDrone.id);
                        atkMap.set(miner.id, { targetId: closingDrone.id, tick });
                    }
                    continue;
                }
                if (!takingLiveFire && miner.hitPoints >= miner.maxHitPoints * retreatHpRatio) {
                    continue;
                }
            }
        }

        const spiderClosing =
            enemies.some((enemy) => (enemy.name === "DRON" || enemy.name === "TERROR") &&
                posOf(enemy).distanceTo(minerPosition) <= 14) ||
            Boolean(game.getPlayers && predictIncomingThreatsToPoint(game, playerName, minerPosition, 14, 24, 10)
                .some((enemy) => enemy.name === "DRON" || enemy.name === "TERROR"));

        if (!spiderClosing && !takingLiveFire && miner.hitPoints >= miner.maxHitPoints * retreatHpRatio) continue;
        const armed = enemies.filter((enemy) => !enemy.rules.harvester &&
            (enemy.name === "DRON" || enemy.name === "TERROR" || getCombatWeapon(enemy, miner, true, game)));
        if (!spiderClosing && !armed.some((enemy) => posOf(enemy).distanceTo(minerPosition) <= retreatThreatRadius)) continue;

        threatened.add(miner.id);
        const refinery = game.getVisibleUnits(playerName, "self", (rules) => rules.refinery)
            .map((id) => game.getUnitData(id))
            .filter((unit): unit is UnitData => !!unit && Number(unit.buildStatus) === BuildStatus.Ready &&
                unit.hitPoints > 0 && !unit.isWarpedOut &&
                !armed.some((enemy) => posOf(enemy).distanceTo(posOf(unit)) <= safeRefineryRadius))
            .sort((a, b) => posOf(a).distanceToSquared(minerPosition) - posOf(b).distanceToSquared(minerPosition) || a.id - b.id)[0];
        if (!refinery) continue;
        const previous = retreatOrders?.get(miner.id);
        if (previous?.refineryId === refinery.id && tick - previous.tick < 90) continue;
        actions.orderUnits([miner.id], OrderType.Dock, refinery.id);
        retreatOrders?.set(miner.id, { refineryId: refinery.id, tick });
    }
    for (const id of retreatOrders?.keys() ?? []) if (!threatened.has(id)) retreatOrders?.delete(id);
    return threatened;
}

export interface MinerRaidAlert {
    raider: UnitData;
    threatenedMiner: UnitData;
    raiderCount: number;
    recentlyDamaged: boolean;
    interceptPoint: Vector2;
}

/**
 * Detect enemy raiders EITHER already attacking our Harvesters OR observed moving on a heading vector
 * toward our Harvesters (`predictIncomingThreatsToPoint` up to 30 tiles out)!
 */
export function findHarvesterRaidAlert(
    game: GameApi,
    playerName: string,
    enemies: UnitData[],
    maxDistFromStart = 54,
): MinerRaidAlert | undefined {
    const start = game.getPlayerData(playerName).startLocation;
    const allMiners = game.getVisibleUnits(playerName, "self", (rules) => rules.harvester)
        .map((id) => game.getUnitData(id))
        .filter((miner): miner is UnitData => !!miner && miner.hitPoints > 0 && !miner.isWarpedOut);
    const damagedMinerIds = updateMinerDamageWatch(game, playerName, allMiners);
    const miners = allMiners.filter((miner) => !start || posOf(miner).distanceTo(start) <= maxDistFromStart);
    if (miners.length === 0) return undefined;
    const enemyById = new Map(enemies.map((e) => [e.id, e]));

    const candidates: { enemy: UnitData; miner: UnitData; score: number }[] = [];
    const distinctRaiderIds = new Set<number>();

    for (const m of miners) {
        const mPos = posOf(m);
        const directRadius = damagedMinerIds.has(m.id) ? 16 : 12;

        // 1. Direct proximity check on live visible enemies (works even on single-frame unit tests)
        for (const enemy of enemies) {
            if (enemy.rules.harvester || (enemy.type as any) === ObjectType.Building) continue;
            const isSpider = enemy.name === "DRON" || enemy.name === "TERROR";
            const isArmedThreat =
                isSpider ||
                (enemy.rules.isSelectableCombatant && Boolean(enemy.rules.primary || enemy.rules.secondary));
            if (!isArmedThreat || enemy.name === "DOG" || enemy.name === "ADOG") continue;

            const d = posOf(enemy).distanceTo(mPos);
            if (d <= directRadius) {
                distinctRaiderIds.add(enemy.id);
                const urgency =
                    (damagedMinerIds.has(m.id) ? 130 : 0) +
                    (isSpider ? 160 : 0) +
                    ((enemy.type as any) === ObjectType.Vehicle || enemy.zone === ZoneType.Air ? 85 : 30) -
                    d * 3;
                candidates.push({ enemy, miner: m, score: urgency });
            }
        }

        // 2. Dynamic Velocity-Vector Prediction: catch fast raiders/spiders/aircraft (`DRON`, `TERROR`, `FV`, `HTK`, `Air`)
        // heading toward our miner 13..24 tiles out without prematurely splitting our main army on slow mid-map MBT columns!
        if (game.getPlayers) {
            const incoming = predictIncomingThreatsToPoint(game, playerName, mPos, directRadius, 24, 10);
            for (const tracked of incoming) {
                const liveEnemy = enemyById.get(tracked.id) ?? game.getUnitData(tracked.id);
                if (!isObservedLivingUnit(liveEnemy)) continue;
                const d = posOf(liveEnemy).distanceTo(mPos);
                const isFastRaider =
                    liveEnemy.name === "DRON" ||
                    liveEnemy.name === "TERROR" ||
                    liveEnemy.name === "FV" ||
                    liveEnemy.name === "HTK" ||
                    liveEnemy.zone === ZoneType.Air;
                if (d > directRadius && !isFastRaider) continue;
                distinctRaiderIds.add(liveEnemy.id);
                if (d > directRadius) {
                    const isSpider = liveEnemy.name === "DRON" || liveEnemy.name === "TERROR";
                    const urgency =
                        95 +
                        (isSpider ? 150 : 0) +
                        ((liveEnemy.type as any) === ObjectType.Vehicle || liveEnemy.zone === ZoneType.Air ? 65 : 20) -
                        d * 2;
                    candidates.push({ enemy: liveEnemy, miner: m, score: urgency });
                }
            }
        }
    }

    if (candidates.length === 0) return undefined;
    candidates.sort((a, b) => b.score - a.score || a.enemy.id - b.enemy.id);
    const top = candidates[0];
    const mPos = posOf(top.miner);
    const rPos = posOf(top.enemy);
    const interceptPoint = new Vector2(
        Math.round(mPos.x + (rPos.x - mPos.x) * 0.55),
        Math.round(mPos.y + (rPos.y - mPos.y) * 0.55),
    );

    return {
        raider: top.enemy,
        threatenedMiner: top.miner,
        raiderCount: Math.max(1, distinctRaiderIds.size),
        recentlyDamaged: damagedMinerIds.has(top.miner.id),
        interceptPoint,
    };
}

export function findHarvesterRaidThreat(
    game: GameApi,
    playerName: string,
    enemies: UnitData[],
    maxDistFromStart = 54,
): UnitData | undefined {
    return findHarvesterRaidAlert(game, playerName, enemies, maxDistFromStart)?.raider;
}

/**
 * Reactive Vector-Predicted Harvester Interceptor (`MinerEscortMission`):
 * - ZERO idle peacetime standing tank tax: keeps 0 tanks when no enemy is heading toward our miners!
 * - The instant an enemy tank, Terror Drone, or aircraft is observed approaching or attacking our miners,
 *   dispatches 1-3 nearby fast vehicles onto the proactive intercept line between the miner and the raider,
 *   then immediately releases them back to `FieldArmyMission` once the threat is eliminated or turns away!
 */
export class MinerEscortMission extends Mission {
    private lastOrders = new Map<number, { action: BatchableAction; tick: number }>();
    private holdUntilTick = -Infinity;
    private lastInterceptPt?: Vector2;

    constructor(
        private controller: MissionController,
        private getDonorArmy: () => FieldArmyMission | undefined,
        logger: DebugLogger,
    ) {
        super("minerEscort", logger);
    }

    getPriority(): number {
        return 76;
    }

    isUnitsLocked(): boolean {
        return true;
    }

    getGlobalDebugText(): string {
        return "reactive vector-predicted harvester interceptor";
    }

    private submit(context: MissionContext, unit: UnitData, action: BatchableAction) {
        const tick = context.game.getCurrentTick();
        const prev = this.lastOrders.get(unit.id);
        if (!prev || !prev.action.isSameAs(action) || (unit.isIdle && tick >= prev.tick + 24)) {
            context.actionBatcher.push(action);
            this.lastOrders.set(unit.id, { action, tick });
        }
    }

    _onAiUpdate(context: MissionContext): MissionAction {
        if (context.difficulty !== "brutal") return noop();
        const { game, player } = context;
        const tick = game.getCurrentTick();

        const guards = this.getUnits(game).filter((u) => u.hitPoints > 0 && !u.isWarpedOut);
        const guardIds = new Set(guards.map((u) => u.id));
        for (const id of this.lastOrders.keys()) {
            if (!guardIds.has(id)) this.lastOrders.delete(id);
        }

        const miners = game
            .getVisibleUnits(player.name, "self", (r) => r.harvester)
            .map((id) => game.getUnitData(id))
            .filter((m): m is UnitData => !!m && m.hitPoints > 0 && !m.isWarpedOut);

        if (miners.length === 0) {
            return guards.length > 0 ? releaseUnits(guards.map((g) => g.id)) : noop();
        }

        const enemies = game
            .getVisibleUnits(player.name, "enemy")
            .map((id) => game.getUnitData(id))
            .filter((e): e is UnitData => isObservedLivingUnit(e) && !isOwnedByNeutral(e));

        const raidAlert = findHarvesterRaidAlert(game, player.name, enemies, 60);
        const isSmallRaid = Boolean(raidAlert && raidAlert.raiderCount <= 3);
        if (isSmallRaid && raidAlert) {
            this.holdUntilTick = tick + 60;
            this.lastInterceptPt = raidAlert.interceptPoint;
        }

        const totalCoreTanks = game.getVisibleUnits(player.name, "self", (r) => CORE_TANK_NAMES.has(r.name)).length;

        // ZERO standing peacetime tax, and 2v1 Lanchester superiority (`2` tanks whenever `totalCore >= 3`) during active/predicted raids!
        const decisiveAllOut = game.getPlayers ? isDecisiveAllOutWindow(game, player.name) : false;
        const desiredGuards = isSmallRaid && raidAlert
            ? Math.min(2, Math.max(1, totalCoreTanks >= 3 ? 2 : 1))
            : tick < this.holdUntilTick && !raidAlert && !decisiveAllOut
              ? Math.min(guards.length, 2)
              : 0;

        if (guards.length > desiredGuards) {
            const toRelease = [...guards]
                .sort((a, b) => a.id - b.id)
                .slice(desiredGuards)
                .map((g) => g.id);
            return releaseUnits(toRelease);
        }

        if (guards.length > 0 && tick % 6 === 0) {
            if (raidAlert) {
                const nearbyTargets = enemies.filter(
                    (e) =>
                        !e.rules.harvester &&
                        (e.type as any) !== ObjectType.Building &&
                        e.name !== "DOG" &&
                        e.name !== "ADOG" &&
                        miners.some((m) => posOf(m).distanceTo(posOf(e)) <= 24),
                );
                const committed = new Map<number, number>();
                for (const g of guards) {
                    if (isFiringBurst(g)) continue;
                    const target =
                        chooseTacticalTarget(g, nearbyTargets.length ? nearbyTargets : [raidAlert.raider], committed, undefined, game) ??
                        raidAlert.raider;
                    const distToRaider = posOf(g).distanceTo(posOf(target));
                    if (distToRaider <= 12 && getCombatWeapon(g, target, false, game)) {
                        this.submit(context, g, BatchableAction.toTargetId(g.id, OrderType.Attack, target.id));
                    } else {
                        // Cut off the raider along the intercept vector between miner and approaching enemy!
                        const cutPt = distToRaider > 14 ? raidAlert.interceptPoint : posOf(target);
                        const tile = game.mapApi.getTile(cutPt.x, cutPt.y);
                        const passable =
                            tile && game.mapApi.isPassableTile(tile, g.rules.speedType ?? SpeedType.Track, false, false);
                        this.submit(context, g, BatchableAction.toPoint(g.id, OrderType.AttackMove, passable ? cutPt : posOf(target)));
                    }
                }
            } else if (this.lastInterceptPt) {
                for (const g of guards) {
                    if (isFiringBurst(g)) continue;
                    if (posOf(g).distanceTo(this.lastInterceptPt) > 3) {
                        this.submit(context, g, BatchableAction.toPoint(g.id, OrderType.AttackMove, this.lastInterceptPt));
                    }
                }
            }
        }

        // Dynamically peel off nearest fast vehicles ONLY when an active or approaching raid is detected!
        if (isSmallRaid && raidAlert && guards.length < desiredGuards) {
            const needed = desiredGuards - guards.length;
            const anchorPos = raidAlert.interceptPoint;
            const needAntiAir = raidAlert.raider.zone === ZoneType.Air;
            const isSpider = raidAlert.raider.name === "DRON" || raidAlert.raider.name === "TERROR";

            const allCandidates = game
                .getVisibleUnits(player.name, "self", (r) => ESCORT_VEHICLE_NAMES.has(r.name))
                .map((id) => game.getUnitData(id))
                .filter(
                    (u): u is UnitData =>
                        !!u &&
                        !guardIds.has(u.id) &&
                        u.hitPoints >= u.maxHitPoints * 0.6 &&
                        (u.passengerSlotCount ?? 0) === 0 &&
                        u.canMove &&
                        (!needAntiAir || u.name === "HTK" || u.name === "FV") &&
                        posOf(u).distanceTo(anchorPos) <= 42,
                )
                .sort((a, b) => {
                    // Prefer fast Flak Track / IFV to gun down spiders before they reach tanks or miners!
                    const aFastBonus = isSpider && (a.name === "HTK" || a.name === "FV") ? -8 : 0;
                    const bFastBonus = isSpider && (b.name === "HTK" || b.name === "FV") ? -8 : 0;
                    return (
                        posOf(a).distanceTo(anchorPos) +
                            aFastBonus -
                            (posOf(b).distanceTo(anchorPos) + bFastBonus) || a.id - b.id
                    );
                });

            const donor = this.getDonorArmy();
            const donorIds = new Set(donor?.getUnitIds() ?? []);
            const interceptId = donor?.getInterceptionTargetId?.();
            const intercepted = enemies.find((enemy) => enemy.id === interceptId);
            const sharedRaid = intercepted && intercepted.zone === raidAlert.raider.zone &&
                posOf(intercepted).distanceTo(posOf(raidAlert.raider)) <= sp(game, player.name, "assault.marchResume");
            const shot = sharedRaid && getCombatWeapon(raidAlert.raider, raidAlert.threatenedMiner, true, game);
            const shotDistance = posOf(raidAlert.raider).distanceTo(posOf(raidAlert.threatenedMiner));
            const canFireOnMiner = shot && shotDistance <= shot.range && shotDistance >= (shot.weapon.minRange ?? 0);
            const preserveFront = sharedRaid && !raidAlert.recentlyDamaged && !canFireOnMiner && !isSpider;
            const frontFloor = preserveFront ? sp(game, player.name, "assault.formedArmor") : 0;
            let remainingCore = preserveFront ? (donor?.getUnits(game).filter((unit) =>
                CORE_TANK_NAMES.has(unit.name) && unit.hitPoints > 0 && !unit.isWarpedOut).length ?? 0) : 0;
            const assignedOther = new Set(
                this.controller
                    .getMissions()
                    .filter((m) => m !== this && m !== donor)
                    .flatMap((m) => m.getUnitIds()),
            );

            const chosen: number[] = [];
            for (const cand of allCandidates) {
                if (assignedOther.has(cand.id)) continue;
                if (donor && donorIds.has(cand.id)) {
                    if (donor.getUnitIds().length <= 2) continue;
                    const nearbyOtherEnemyArmor = !sharedRaid
                        ? enemies.filter(
                              (e) =>
                                  e.id !== raidAlert.raider.id &&
                                  !e.rules.harvester &&
                                  e.name !== "DRON" &&
                                  e.name !== "TERROR" &&
                                  (e.type as any) === ObjectType.Vehicle &&
                                  e.rules.isSelectableCombatant &&
                                  posOf(e).distanceTo(posOf(cand)) <= 12,
                          ).length
                        : 0;
                    if (nearbyOtherEnemyArmor >= 2) continue;
                    if (preserveFront && CORE_TANK_NAMES.has(cand.name)) {
                        if (remainingCore <= frontFloor) continue;
                        remainingCore--;
                    }
                    donor.removeUnit(cand.id);
                }
                chosen.push(cand.id);
                if (chosen.length >= needed) break;
            }

            if (chosen.length > 0) {
                return requestSpecificUnits(chosen, 94);
            }
        }

        return noop();
    }
}

/**
 * Prevent `MinerDefence` from pulling our SOLE harvester (`miners.length <= 1`) off the ore field
 * into an infinite `$0`-income oscillation loop when we already have tanks/bunkers or when infantry
 * are on the far side of the base (`getInfantryCrushPoint === null`)!
 */
export function canDraftMinerForInfantryDefense(
    game: GameApi,
    playerName: string,
    miner: UnitData,
    totalMinersCount: number,
    enemies: UnitData[],
): boolean {
    const ownDefenders = game.getVisibleUnits(
        playerName,
        "self",
        (r) =>
            ["MTNK", "HTNK", "FV", "HTK", "GAPILL", "NALASR", "TESLA", "ATESLA"].includes(r.name),
    ).length;
    if (totalMinersCount <= 1 && ownDefenders >= 1) return false;
    if (ownDefenders >= 3) return false;

    const mPos = posOf(miner);
    return enemies.some(
        (e) =>
            (e.type as any) === ObjectType.Infantry &&
            e.rules.crushable &&
            e.zone !== ZoneType.Air &&
            !e.onBridge &&
            posOf(e).distanceTo(mPos) <= 10.5,
    );
}
