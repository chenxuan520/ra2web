import { isObservedLivingUnit } from "../../common/observedUnit";
import { GameApi, ObjectType, OrderType, SpeedType, UnitData, Vector2, ZoneType } from "../../../../game-api";
import { MissionContext } from "../../common/context";
import { DebugLogger, isOwnedByNeutral } from "../../common/utils";
import { BatchableAction } from "../actionBatcher";
import { Mission, MissionAction, noop, releaseUnits, requestSpecificUnits } from "../mission";
import { MissionController } from "../missionController";
import { chooseTacticalTarget, getCombatWeapon, isFiringBurst } from "./squads/tacticalTargeting";
import { predictIncomingThreatsToPoint } from "../../common/enemyIntel";
import { updateParasiteWatch } from "../../common/parasiteCure";

const ESCORT_VEHICLE_NAMES = new Set(["HTNK", "MTNK", "FV", "HTK", "MGTK"]);

const posOf = (u: { tile: { rx: number; ry: number } }) => new Vector2(u.tile.rx, u.tile.ry);

type MinerDamageState = Map<number, { hp: number; damagedAt: number }>;
type HazardMarker = { x: number; y: number; tick: number; intensity: number };

const minerDamageByGame = new WeakMap<GameApi, Map<string, MinerDamageState>>();
const minerHazardsByGame = new WeakMap<GameApi, Map<string, HazardMarker[]>>();
const lastChronoPurgeTick = new WeakMap<GameApi, Map<number, number>>();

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
): void {
    const activelyDamaged = updateMinerDamageWatch(game, playerName, allMiners);
    const infestedIds = updateParasiteWatch(game, playerName);
    const tick = game.getCurrentTick();
    for (const m of allMiners) {
        const mPos = posOf(m);

        // Pro Zero-Cost Allied Chrono Miner Spider Purge (`超时空矿车瞬移秒甩蜘蛛`):
        // In `ParasiteableTrait:169` + `ReturnOreTask:230`, chrono-teleporting onto a free `GAREFN` dock (> 1.5 tiles away)
        // instantly evicts and stuns the internal `DRON` parasite for 10s at zero cost!
        if (m.name === "CMIN" && infestedIds.has(m.id)) {
            let purgeMap = lastChronoPurgeTick.get(game);
            if (!purgeMap) {
                purgeMap = new Map();
                lastChronoPurgeTick.set(game, purgeMap);
            }
            const lastPurge = purgeMap.get(m.id) ?? -Infinity;
            if (tick < lastPurge || tick - lastPurge >= 90) {
                const openTeleportRef = game
                    .getVisibleUnits(playerName, "self", (r) => r.refinery)
                    .map((id) => game.getUnitData(id))
                    .filter(
                        (ref): ref is UnitData =>
                            !!ref?.tile &&
                            posOf(ref).distanceTo(mPos) > 2.2 &&
                            !allMiners.some(
                                (o) =>
                                    o.id !== m.id &&
                                    (o.tile.rx - ref.tile.rx) ** 2 + (o.tile.ry - ref.tile.ry) ** 2 <= 12,
                            ),
                    )
                    .sort((a, b) => posOf(a).distanceTo(mPos) - posOf(b).distanceTo(mPos) || a.id - b.id)[0];
                if (openTeleportRef) {
                    actions.orderUnits([m.id], OrderType.Dock, openTeleportRef.id);
                    purgeMap.set(m.id, tick);
                    continue;
                }
            }
        }

        // Immediate pre-emptive spider dodge: if an enemy Terror Drone (`DRON`) is within 14 tiles
        // or moving on an intercept trajectory toward this harvester, pull back to Refinery immediately!
        const spiderClosing =
            enemies.some((e) => (e.name === "DRON" || e.name === "TERROR") && posOf(e).distanceTo(mPos) <= 14) ||
            predictIncomingThreatsToPoint(game, playerName, mPos, 14, 24, 10).some(
                (u) => u.name === "DRON" || u.name === "TERROR",
            );

        const takingLiveFire = activelyDamaged.has(m.id) && m.hitPoints < m.maxHitPoints * 0.85;
        if (spiderClosing || takingLiveFire || m.hitPoints < m.maxHitPoints * retreatHpRatio) {
            const nearbyHostiles = spiderClosing
                ? [true]
                : enemies.filter(
                      (e) =>
                          e.rules.isSelectableCombatant &&
                          !e.rules.harvester &&
                          e.name !== "DOG" &&
                          e.name !== "ADOG" &&
                          posOf(e).distanceTo(mPos) <= retreatThreatRadius,
                  );
            if (nearbyHostiles.length > 0) {
                const refinery = game
                    .getVisibleUnits(playerName, "self", (rules) => rules.refinery)
                    .map((id) => game.getUnitData(id))
                    .filter(
                        (unit): unit is UnitData =>
                            !!unit &&
                            !enemies.some(
                                (enemy) =>
                                    enemy.rules.isSelectableCombatant &&
                                    !enemy.rules.harvester &&
                                    (enemy.tile.rx - unit.tile.rx) ** 2 + (enemy.tile.ry - unit.tile.ry) ** 2 <=
                                        safeRefineryRadius ** 2,
                            ),
                    )
                    .sort(
                        (a, b) =>
                            (a.tile.rx - m.tile.rx) ** 2 +
                                (a.tile.ry - m.tile.ry) ** 2 -
                                ((b.tile.rx - m.tile.rx) ** 2 + (b.tile.ry - m.tile.ry) ** 2) ||
                            a.id - b.id,
                    )[0];
                if (refinery) {
                    actions.orderUnits([m.id], OrderType.Dock, refinery.id);
                }
            }
        }
    }
}

export interface MinerRaidAlert {
    raider: UnitData;
    threatenedMiner: UnitData;
    raiderCount: number;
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
    const miners = game
        .getVisibleUnits(playerName, "self", (r) => r.harvester)
        .map((id) => game.getUnitData(id))
        .filter(
            (m): m is UnitData =>
                !!m && m.hitPoints > 0 && !m.isWarpedOut && (!start || posOf(m).distanceTo(start) <= maxDistFromStart),
        );
    if (miners.length === 0) return undefined;

    const damagedMinerIds = updateMinerDamageWatch(game, playerName, miners);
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
        private getDonorArmy: () => Mission<any> | undefined,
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

        const totalCoreTanks = game.getVisibleUnits(player.name, "self", (r) =>
            ["HTNK", "MTNK", "APOC", "SREF", "MGTK"].includes(r.name),
        ).length;

        // ZERO standing peacetime tax, and 2v1 Lanchester superiority (`2` tanks whenever `totalCore >= 3`) during active/predicted raids!
        const desiredGuards = isSmallRaid && raidAlert
            ? Math.min(2, Math.max(1, totalCoreTanks >= 3 ? 2 : 1))
            : tick < this.holdUntilTick && !raidAlert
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
            const assignedOther = new Set(
                this.controller
                    .getMissions()
                    .filter((m) => m !== this && m !== donor)
                    .flatMap((m) => m.getUnitIds()),
            );

            const chosen: number[] = [];
            for (const cand of allCandidates) {
                if (assignedOther.has(cand.id)) continue;
                if (donorIds.has(cand.id)) {
                    const remainingDonor = (donor?.getUnitIds().length ?? 0) - chosen.length;
                    if (remainingDonor <= 2) continue;
                    donor?.removeUnit(cand.id);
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
