import { isObservedLivingUnit } from "../../common/observedUnit";
import { GameApi, ObjectType, OrderType, SpeedType, UnitData, Vector2, ZoneType } from "../../../../game-api";
import { MissionContext, SupabotContext } from "../../common/context";
import { DebugLogger, isOwnedByNeutral } from "../../common/utils";
import { BatchableAction } from "../actionBatcher";
import { Mission, MissionAction, noop, releaseUnits, requestSpecificUnits } from "../mission";
import { MissionController } from "../missionController";
import { chooseTacticalTarget, getCombatWeapon, isFiringBurst } from "./squads/tacticalTargeting";

const ESCORT_VEHICLE_NAMES = new Set(["HTNK", "MTNK", "FV", "HTK", "MGTK"]);
const CORE_TANK_NAMES = new Set(["HTNK", "MTNK", "APOC", "SREF", "MGTK"]);

const posOf = (u: { tile: { rx: number; ry: number } }) => new Vector2(u.tile.rx, u.tile.ry);

type MinerDamageState = Map<number, { hp: number; damagedAt: number }>;
const minerDamageByGame = new WeakMap<GameApi, Map<string, MinerDamageState>>();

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
    for (const m of allMiners) {
        const takingLiveFire = activelyDamaged.has(m.id) && m.hitPoints < m.maxHitPoints * 0.85;
        if (takingLiveFire || m.hitPoints < m.maxHitPoints * retreatHpRatio) {
            const nearbyHostiles = enemies.filter(
                (e) =>
                    e.rules.isSelectableCombatant &&
                    !e.rules.harvester &&
                    e.name !== "DOG" &&
                    e.name !== "ADOG" &&
                    posOf(e).distanceTo(posOf(m)) <= retreatThreatRadius,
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
        } else if (tick - damagedAt <= 240) {
            activelyDamagedIds.add(m.id);
        }
        state.set(m.id, { hp: m.hitPoints, damagedAt });
    }
    return activelyDamagedIds;
}

/**
 * Find any enemy raider actively threatening our Harvesters out in the ore/gem fields
 * so both `MinerEscortMission` and `FieldArmyMission` can rescue endangered miners immediately.
 */
export function findHarvesterRaidThreat(
    game: GameApi,
    playerName: string,
    enemies: UnitData[],
    maxDistFromStart = 48,
): UnitData | undefined {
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

    const raiders: { enemy: UnitData; score: number }[] = [];
    for (const enemy of enemies) {
        if (enemy.rules.harvester || (enemy.type as any) === ObjectType.Building) continue;
        const isArmedThreat =
            enemy.name === "TERROR" ||
            enemy.rules.isSelectableCombatant && Boolean(enemy.rules.primary || enemy.rules.secondary);
        if (!isArmedThreat) continue;
        // Ignore harmless enemy scout dogs near miners (dogs cannot damage harvesters!)
        if (enemy.name === "DOG" || enemy.name === "ADOG") continue;

        for (const m of miners) {
            const d = posOf(enemy).distanceTo(posOf(m));
            const alertRadius = damagedMinerIds.has(m.id) ? 16 : 12;
            if (d <= alertRadius) {
                const urgency =
                    (damagedMinerIds.has(m.id) ? 120 : 0) +
                    (enemy.name === "TERROR" ? 150 : 0) +
                    ((enemy.type as any) === ObjectType.Vehicle || enemy.zone === ZoneType.Air ? 80 : 30) -
                    d * 3;
                raiders.push({ enemy, score: urgency });
            }
        }
    }

    raiders.sort((a, b) => b.score - a.score || a.enemy.id - b.enemy.id);
    return raiders[0]?.enemy;
}

/**
 * Dedicated Harvester Protection Squad (`MinerEscortMission`):
 * - Immediately intercepts enemy raiders, Terror Drones, and aircraft attacking any friendly Harvester!
 * - Maintains 1-2 standing escort tanks on our most exposed Gem/Secondary-Ore mining patch once core >= 7,
 *   releasing them cleanly back to `FieldArmyMission` if our main tank count drops low without active raids.
 */
export class MinerEscortMission extends Mission {
    private lastOrders = new Map<number, { action: BatchableAction; tick: number }>();

    constructor(
        private controller: MissionController,
        private getDonorArmy: () => Mission<any> | undefined,
        logger: DebugLogger,
    ) {
        super("minerEscort", logger);
    }

    getPriority(): number {
        return 74;
    }

    isUnitsLocked(): boolean {
        return true;
    }

    getGlobalDebugText(): string {
        return "active harvester shield & anti-raid escort";
    }

    private submit(context: MissionContext, unit: UnitData, action: BatchableAction) {
        const tick = context.game.getCurrentTick();
        const prev = this.lastOrders.get(unit.id);
        if (!prev || !prev.action.isSameAs(action) || (unit.isIdle && tick >= prev.tick + 30)) {
            context.actionBatcher.push(action);
            this.lastOrders.set(unit.id, { action, tick });
        }
    }

    _onAiUpdate(context: MissionContext): MissionAction {
        if (context.difficulty !== "brutal") return noop();
        const { game, player, matchAwareness } = context;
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

        const activeRaider = findHarvesterRaidThreat(game, player.name, enemies, 60);
        const totalCoreTanks = game.getVisibleUnits(player.name, "self", (r) => CORE_TANK_NAMES.has(r.name)).length;

        // Desired escort size:
        // - During an active raid on our miners: immediately dispatch up to 2 nearby combat vehicles to kill the raider!
        // - Standing peacetime outfield guard: 1 tank only when totalCore >= 10 (never diluting mid-game 5-8 tank waves!).
        const desiredGuards = activeRaider
            ? Math.min(2, Math.max(1, totalCoreTanks >= 3 ? 2 : 1))
            : totalCoreTanks >= 10
              ? 1
              : 0;

        if (guards.length > desiredGuards) {
            const toRelease = [...guards]
                .sort((a, b) => a.id - b.id)
                .slice(desiredGuards)
                .map((g) => g.id);
            return releaseUnits(toRelease);
        }

        // Command existing escort tanks
        if (guards.length > 0 && tick % 6 === 0) {
            if (activeRaider) {
                const nearbyTargets = enemies.filter(
                    (e) =>
                        !e.rules.harvester &&
                        (e.type as any) !== ObjectType.Building &&
                        miners.some((m) => posOf(m).distanceTo(posOf(e)) <= 16),
                );
                const committed = new Map<number, number>();
                for (const g of guards) {
                    if (isFiringBurst(g)) continue;
                    const target =
                        chooseTacticalTarget(g, nearbyTargets.length ? nearbyTargets : [activeRaider], committed, undefined, game) ??
                        activeRaider;
                    if (getCombatWeapon(g, target, false, game)) {
                        this.submit(context, g, BatchableAction.toTargetId(g.id, OrderType.Attack, target.id));
                    } else {
                        this.submit(context, g, BatchableAction.toPoint(g.id, OrderType.AttackMove, posOf(activeRaider)));
                    }
                }
            } else {
                // Guard our most exposed active outfield Harvester (standing 4 tiles toward rally/enemy, off ore/dock!)
                const refineries = game
                    .getVisibleUnits(player.name, "self", (r) => r.refinery)
                    .map((id) => game.getUnitData(id))
                    .filter((u): u is UnitData => !!u);
                const exposedMiner = [...miners].sort((a, b) => {
                    const da = refineries.length ? Math.min(...refineries.map((r) => posOf(r).distanceTo(posOf(a)))) : 0;
                    const db = refineries.length ? Math.min(...refineries.map((r) => posOf(r).distanceTo(posOf(b)))) : 0;
                    return db - da || a.id - b.id;
                })[0];

                if (exposedMiner) {
                    const rally = matchAwareness.getMainRallyPoint();
                    const dir = rally.clone().sub(posOf(exposedMiner));
                    if (dir.length() < 0.1) dir.set(1, 0);
                    else dir.multiplyScalar(1 / dir.length());

                    for (const [idx, g] of guards.entries()) {
                        if (isFiringBurst(g)) continue;
                        const lateral = idx % 2 === 0 ? 2 : -2;
                        const guardPt = new Vector2(
                            Math.round(exposedMiner.tile.rx + dir.x * 4 - dir.y * lateral),
                            Math.round(exposedMiner.tile.ry + dir.y * 4 + dir.x * lateral),
                        );
                        const tile = game.mapApi.getTile(guardPt.x, guardPt.y);
                        const validTile =
                            tile &&
                            game.mapApi.isPassableTile(tile, g.rules.speedType ?? SpeedType.Track, false, false) &&
                            !refineries.some((r) => posOf(r).distanceTo(guardPt) < 4);
                        const finalPt = validTile ? guardPt : rally;
                        if (posOf(g).distanceTo(finalPt) > 2.5) {
                            this.submit(context, g, BatchableAction.toPoint(g.id, OrderType.AttackMove, finalPt));
                        } else if (!g.isIdle) {
                            this.submit(context, g, BatchableAction.noTarget(g.id, OrderType.Stop));
                        }
                    }
                }
            }
        }

        // Claim needed escort vehicles from unassigned pool or nearby FieldArmy units
        if (guards.length < desiredGuards) {
            const needed = desiredGuards - guards.length;
            const anchorPos = activeRaider ? posOf(activeRaider) : posOf(miners[0]);
            const needAntiAir = activeRaider?.zone === ZoneType.Air;

            const allCandidates = game
                .getVisibleUnits(player.name, "self", (r) => ESCORT_VEHICLE_NAMES.has(r.name))
                .map((id) => game.getUnitData(id))
                .filter(
                    (u): u is UnitData =>
                        !!u &&
                        !guardIds.has(u.id) &&
                        u.hitPoints >= u.maxHitPoints * 0.65 &&
                        (u.passengerSlotCount ?? 0) === 0 &&
                        u.canMove &&
                        (!needAntiAir || u.name === "HTK" || u.name === "FV") &&
                        posOf(u).distanceTo(anchorPos) <= (activeRaider ? 36 : 28),
                )
                .sort((a, b) => posOf(a).distanceTo(anchorPos) - posOf(b).distanceTo(anchorPos) || a.id - b.id);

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
                    // Never strip FieldArmy below 4 vehicles unless an active raider is killing a Harvester right now!
                    const remainingDonor = (donor?.getUnitIds().length ?? 0) - chosen.length;
                    if (!activeRaider && remainingDonor <= 5) continue;
                    if (activeRaider && remainingDonor <= 2) continue;
                    donor?.removeUnit(cand.id);
                }
                chosen.push(cand.id);
                if (chosen.length >= needed) break;
            }

            if (chosen.length > 0) {
                return requestSpecificUnits(chosen, activeRaider ? 94 : 74);
            }
        }

        return noop();
    }
}
