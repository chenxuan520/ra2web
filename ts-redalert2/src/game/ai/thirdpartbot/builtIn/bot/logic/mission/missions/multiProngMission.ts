import { isObservedLivingUnit } from "../../common/observedUnit";
import { GameApi, ObjectType, OrderType, SpeedType, Tile, UnitData, Vector2, ZoneType } from "../../../../game-api";
import { MissionContext, SupabotContext } from "../../common/context";
import { DebugLogger, isOwnedByNeutral } from "../../common/utils";
import { BatchableAction } from "../actionBatcher";
import { Mission, MissionAction, disbandMission, noop, requestSpecificUnits } from "../mission";
import { MissionController } from "../missionController";
import { CombatSquad } from "./squads/combatSquad";
import { estimatedDefenseRange, getKnownEnemyBuildings, isArmedEnemyStructure } from "../../common/enemyIntel";
import { findBaseThreat } from "./strategicTargets";
import { getCombatWeapon, isFiringBurst } from "./squads/tacticalTargeting";
import { ArmoredHeistMission } from "./armoredHeistMission";
import { HarassmentMission } from "./harassmentMission";

const posOf = (u: { tile: { rx: number; ry: number } }) => new Vector2(u.tile.rx, u.tile.ry);

const FAST_MANEUVER_TANKS = new Set(["MTNK", "HTNK", "MGTK"]);

function findPassableNear(game: GameApi, rx: number, ry: number, maxR = 7): Tile | undefined {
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

function canTrackReach(game: GameApi, from: Tile, to: Tile): boolean {
    if (!game.mapApi.findPath) return true;
    const path = game.mapApi.findPath(
        SpeedType.Track,
        { tile: from, onBridge: false },
        { tile: to, onBridge: false },
        { bestEffort: false, maxExpandedNodes: 10000 },
    );
    return path.length > 0 && path.some((n) => n.tile.rx === to.rx && n.tile.ry === to.ry);
}

export type MultiProngMode = "feint" | "pincer";

/**
 * Pro Multi-Prong & Feint-and-Strike Operations (`MultiProngMission`):
 *
 * 1) Mode `"feint"` (声东击西佯攻拉扯 — 2 fast tanks):
 *    - During an active `ArmoredHeistMission`, shells the OPPOSITE side of the enemy base away from
 *      the rear drop zone to pull enemy tanks & dogs out of position.
 *    - During an 8+ tank standoff (`!fieldArmy.isAttacking()`), pokes the enemy outer perimeter / miner
 *      and kites chasing enemy vehicles straight back toward our main army rally!
 *
 * 2) Mode `"pincer"` (双翼分兵包夹 + 敌进我退拉扯 — 2-3 fast tanks):
 *    - When `FieldArmyMission` attacks with >= 8 core tanks (always retaining >= 6 in main force),
 *      detaches a 2-3 tank Flank Wing along a lateral (`±90°`) corridor to hammer Refineries/Harvesters/Power
 *      from a second angle simultaneously.
 *    - If outnumbered locally (`enemyVehiclesNear > units.length`), dynamically enters `"luring"` pull-back
 *      kiting for 90 ticks instead of suiciding — dragging enemy defenders away from the main battlefront!
 */
export class MultiProngMission extends Mission<string> {
    private stage: "claiming" | "advancing" | "engaging" | "luring" = "claiming";
    private squad: CombatSquad;
    private lureUntil = 0;
    private minClaimCount: number;
    private lastOrders = new Map<number, { action: BatchableAction; tick: number }>();

    constructor(
        name: string,
        readonly mode: MultiProngMode,
        private claimedIds: number[],
        private retreatAnchor: Vector2,
        private flankWaypoint: Vector2,
        private objectivePos: Vector2,
        private createdAt: number,
        private isMainArmyAttacking: () => boolean,
        logger: DebugLogger,
    ) {
        super(name, logger);
        this.minClaimCount = Math.max(2, claimedIds.length);
        this.squad = new CombatSquad(retreatAnchor, objectivePos, 12);
    }

    getPriority(): number {
        return 72;
    }

    isUnitsLocked(): boolean {
        return true;
    }

    getState(): string {
        return `${this.mode}:${this.stage}`;
    }

    getGlobalDebugText(): string {
        return `multi-prong ${this.mode} (${this.stage})`;
    }

    private submit(context: MissionContext, unit: UnitData, action: BatchableAction) {
        const tick = context.game.getCurrentTick();
        const prev = this.lastOrders.get(unit.id);
        if (!prev || !prev.action.isSameAs(action) || (unit.isIdle && tick >= prev.tick + 30)) {
            context.actionBatcher.push(action);
            this.lastOrders.set(unit.id, { action, tick });
        }
    }

    private pullBackSquad(context: MissionContext, units: UnitData[], squadCenter: Vector2, pullTarget: Vector2) {
        const retreatDir = pullTarget.clone().sub(squadCenter);
        if (retreatDir.length() < 0.5) retreatDir.set(1, 0);
        else retreatDir.multiplyScalar(1 / retreatDir.length());
        for (const [idx, u] of units.entries()) {
            if (isFiringBurst(u)) continue;
            const side = (idx - (units.length - 1) / 2) * 2.2;
            const pullPt = new Vector2(
                Math.round(u.tile.rx + retreatDir.x * 9 - retreatDir.y * side),
                Math.round(u.tile.ry + retreatDir.y * 9 + retreatDir.x * side),
            );
            const valid = findPassableNear(context.game, pullPt.x, pullPt.y, 3);
            const dest = valid ? new Vector2(valid.rx, valid.ry) : pullTarget;
            this.submit(context, u, BatchableAction.toPoint(u.id, OrderType.Move, dest));
        }
    }

    _onAiUpdate(context: MissionContext): MissionAction {
        if (context.difficulty !== "brutal") return disbandMission("not-brutal");
        const { game, player } = context;
        const tick = game.getCurrentTick();

        const units = this.getUnits(game).filter((u) => u.hitPoints > 0 && !u.isWarpedOut && u.zone !== ZoneType.Air);
        const liveIds = new Set(units.map((u) => u.id));
        for (const id of this.lastOrders.keys()) {
            if (!liveIds.has(id)) this.lastOrders.delete(id);
        }

        if (this.stage === "claiming") {
            if (units.length >= Math.min(2, this.minClaimCount)) {
                this.stage = this.mode === "pincer" ? "advancing" : "engaging";
            } else if (tick - this.createdAt > 120) {
                return disbandMission("claim-timeout");
            } else {
                return requestSpecificUnits(this.claimedIds, 88);
            }
        }

        if (units.length === 0) {
            return disbandMission("wiped");
        }

        // Immediate recall if home base is threatened or lifetime expired
        const maxLife = this.mode === "feint" ? 1050 : 2100;
        if (findBaseThreat(context) || tick - this.createdAt > maxLife) {
            return disbandMission("recalled-to-main");
        }
        if (this.mode === "pincer" && (!this.isMainArmyAttacking() || units.length < 2)) {
            return disbandMission("pincer-merged");
        }

        const enemies = game
            .getVisibleUnits(player.name, "enemy")
            .map((id) => game.getUnitData(id))
            .filter((e): e is UnitData => isObservedLivingUnit(e) && !isOwnedByNeutral(e));

        const squadCenter = new Vector2(
            units.reduce((s, u) => s + u.tile.rx, 0) / units.length,
            units.reduce((s, u) => s + u.tile.ry, 0) / units.length,
        );

        const enemyCombatVehiclesNear = enemies.filter(
            (e) =>
                ((e.type as any) === ObjectType.Vehicle || e.rules.type === ObjectType.Vehicle) &&
                e.rules.isSelectableCombatant &&
                !e.rules.harvester &&
                posOf(e).distanceTo(squadCenter) <= 10,
        );
        const heavyTowersNear = enemies.some((e) => {
            if (!isArmedEnemyStructure(e)) return false;
            const isHeavy = ["GTGCAN", "TESLA", "ATESLA"].includes(e.name);
            if (this.mode === "pincer" && !isHeavy) return false;
            const r = Math.max(6.5, estimatedDefenseRange(e, game));
            return posOf(e).distanceTo(squadCenter) <= r + 1.5;
        });

        // === MODE 1: FEINT HIT-AND-PULL MICRO (`声东击西佯攻诱敌`) ===
        if (this.mode === "feint") {
            const anyBadlyHurt = units.some((u) => u.hitPoints < u.maxHitPoints * 0.52);
            if (anyBadlyHurt || units.length < 2) {
                return disbandMission("feint-preserved-units");
            }

            const anyScratched = units.some((u) => u.hitPoints < u.maxHitPoints * 0.86);
            if (this.stage !== "luring" && (enemyCombatVehiclesNear.length >= 2 || heavyTowersNear || anyScratched)) {
                this.stage = "luring";
                this.lureUntil = tick + 105;
            } else if (this.stage === "luring" && tick >= this.lureUntil) {
                if (enemyCombatVehiclesNear.length >= 3) {
                    return disbandMission("feint-lure-succeeded");
                }
                this.stage = "engaging";
            }

            if (this.stage === "luring") {
                this.pullBackSquad(context, units, squadCenter, this.retreatAnchor);
                return noop();
            }

            const pokeTarget = enemies
                .filter((e) => e.zone !== ZoneType.Air && !!getCombatWeapon(units[0], e, false, game))
                .sort((a, b) => posOf(a).distanceTo(squadCenter) - posOf(b).distanceTo(squadCenter) || a.id - b.id)[0];

            this.squad.setAttackArea(pokeTarget ? posOf(pokeTarget) : this.objectivePos);
            return this.squad.onAiUpdate(context, this, this.logger);
        }

        // === MODE 2: TWO-WING PINCER + GUERRILLA HIT-AND-PULL (`双翼包夹 + 敌进我退拉扯`) ===
        const badlyDamagedCount = units.filter((u) => u.hitPoints < u.maxHitPoints * 0.42).length;
        if (badlyDamagedCount >= 2 || units.every((u) => u.hitPoints < u.maxHitPoints * 0.5)) {
            return disbandMission("pincer-preserved-veterans");
        }

        // Dynamic guerrilla kiting: if outnumbered locally on the flank, kite back toward flankWaypoint
        // to drag enemy defenders away from the main front instead of trading 2v4!
        if (this.stage !== "luring" && (enemyCombatVehiclesNear.length > units.length || heavyTowersNear)) {
            this.stage = "luring";
            this.lureUntil = tick + 90;
        } else if (this.stage === "luring" && tick >= this.lureUntil) {
            this.stage = "engaging";
        }

        if (this.stage === "luring") {
            const safePull = squadCenter.distanceTo(this.flankWaypoint) > 8 ? this.flankWaypoint : this.retreatAnchor;
            this.pullBackSquad(context, units, squadCenter, safePull);
            return noop();
        }

        if (this.stage === "advancing") {
            if (squadCenter.distanceTo(this.flankWaypoint) <= 6) {
                this.stage = "engaging";
            } else {
                for (const [idx, u] of units.entries()) {
                    if (isFiringBurst(u)) continue;
                    const lateral = (idx - (units.length - 1) / 2) * 2;
                    const dir = this.flankWaypoint.clone().sub(squadCenter);
                    if (dir.length() < 0.5) dir.set(1, 0);
                    else dir.multiplyScalar(1 / dir.length());
                    const slot = new Vector2(
                        Math.round(this.flankWaypoint.x - dir.y * lateral),
                        Math.round(this.flankWaypoint.y + dir.x * lateral),
                    );
                    const valid = findPassableNear(game, slot.x, slot.y, 2);
                    this.submit(
                        context,
                        u,
                        BatchableAction.toPoint(u.id, OrderType.AttackMove, valid ? new Vector2(valid.rx, valid.ry) : this.flankWaypoint),
                    );
                }
                return noop();
            }
        }

        // Prioritize exposed enemy Harvesters, Refineries, War Factories, and Power on the flank!
        const flankTarget = enemies
            .filter((e) => e.zone !== ZoneType.Air && !!getCombatWeapon(units[0], e, false, game))
            .map((e) => {
                const pt = posOf(e);
                let score = -squadCenter.distanceTo(pt) * 2;
                if (e.rules.harvester) score += 105;
                else if (e.rules.refinery) score += 95;
                else if (e.rules.weaponsFactory) score += 85;
                else if ((e.rules.power ?? 0) > 0) score += 75;
                else if ((e.type as any) === ObjectType.Vehicle) score += 60;
                return { e, score };
            })
            .sort((a, b) => b.score - a.score || a.e.id - b.e.id)[0]?.e;

        this.squad.setAttackArea(flankTarget ? posOf(flankTarget) : this.objectivePos);
        return this.squad.onAiUpdate(context, this, this.logger);
    }
}

export class MultiProngMissionFactory {
    private lastCheck = -Infinity;
    private nextFeintTick = 3900;
    private nextPincerTick = 4500;

    maybeCreateMissions(
        context: SupabotContext,
        controller: MissionController,
        logger: DebugLogger,
        fieldArmy?: Mission<any> & { isAttacking(): boolean; getAttackArea(): Vector2 },
    ): void {
        if (context.difficulty !== "brutal" || !fieldArmy) return;
        const { game, player } = context;
        const tick = game.getCurrentTick();
        if (tick < this.lastCheck + 45) return;
        this.lastCheck = tick;

        if (
            controller.getMissions().some((m) => m.isActive() && (m instanceof MultiProngMission || m instanceof HarassmentMission)) ||
            findBaseThreat(context)
        ) {
            return;
        }

        const home = game.getPlayerData(player.name).startLocation;
        const rally = context.matchAwareness.getMainRallyPoint();
        const armyCenter = fieldArmy.getCenterOfMass() ?? rally;
        const originTile =
            findPassableNear(game, Math.round(armyCenter.x), Math.round(armyCenter.y), 6) ??
            findPassableNear(game, Math.round(home.x), Math.round(home.y), 6);
        if (!originTile) return;

        const armyUnits = fieldArmy.getUnits(game).filter((u) => u.hitPoints > 0 && !u.isWarpedOut);
        const fastHealthyTanks = armyUnits
            .filter((u) => FAST_MANEUVER_TANKS.has(u.name) && u.hitPoints >= u.maxHitPoints * 0.75 && u.canMove)
            .sort((a, b) => b.hitPoints / b.maxHitPoints - a.hitPoints / a.maxHitPoints || a.id - b.id);

        const knownBuildings = getKnownEnemyBuildings(game, player.name);
        const visibleEnemies = game
            .getVisibleUnits(player.name, "enemy")
            .map((id) => game.getUnitData(id))
            .filter((e): e is UnitData => isObservedLivingUnit(e) && !isOwnedByNeutral(e));

        const enemyBasePt = knownBuildings[0]
            ? new Vector2(knownBuildings[0].tile.rx, knownBuildings[0].tile.ry)
            : visibleEnemies.find((e) => (e.type as any) === ObjectType.Building)
              ? posOf(visibleEnemies.find((e) => (e.type as any) === ObjectType.Building)!)
              : undefined;
        if (!enemyBasePt || enemyBasePt.distanceTo(home) < 20) return;

        const heavyTowerZones = [
            ...knownBuildings
                .filter((b) => ["GTGCAN", "TESLA", "ATESLA"].includes(b.name))
                .map((b) => ({ pos: new Vector2(b.tile.rx, b.tile.ry), r: b.name === "GTGCAN" ? 15.5 : 9 })),
            ...visibleEnemies
                .filter((e) => ["GTGCAN", "TESLA", "ATESLA"].includes(e.name))
                .map((e) => ({ pos: posOf(e), r: e.name === "GTGCAN" ? 15.5 : 9 })),
        ];
        const inHeavyKillZone = (pt: Vector2) => heavyTowerZones.some((z) => z.pos.distanceTo(pt) <= z.r);

        const activeHeist = controller.getMissions().find((m) => m.isActive() && m instanceof ArmoredHeistMission) as
            | ArmoredHeistMission
            | undefined;

        const mapSize = game.mapApi.getRealMapSize?.() ?? { width: 100, height: 100 };
        const clampX = (x: number) => Math.max(4, Math.min(mapSize.width - 5, Math.round(x)));
        const clampY = (y: number) => Math.max(4, Math.min(mapSize.height - 5, Math.round(y)));

        const totalArmyTanks = armyUnits.filter((u) => ["MTNK", "HTNK", "MGTK", "APOC", "SREF"].includes(u.name)).length;

        // === 1. ACTIVE HEIST COVER FEINT (`声东击西掩护偷车`: highest priority when Heist is en-route!) ===
        const heistEnRoute =
            !!activeHeist && ["flanking", "unloading", "capturing"].includes(activeHeist.getState());
        if (heistEnRoute && totalArmyTanks >= 6 && fastHealthyTanks.length >= 2 && tick >= this.nextFeintTick) {
            const dropPos = activeHeist!.getDropPosition();
            // Aim at the known enemy building or front corner FURTHEST from the Heist's rear drop zone!
            const candidateTargets = [
                ...knownBuildings.map((b) => new Vector2(b.tile.rx, b.tile.ry)),
                ...visibleEnemies.filter((e) => (e.type as any) === ObjectType.Building).map((e) => posOf(e)),
                home.clone().add(enemyBasePt.clone().sub(home).multiplyScalar(0.8)),
            ].filter((pt) => !inHeavyKillZone(pt));
            candidateTargets.sort((a, b) => b.distanceTo(dropPos) - a.distanceTo(dropPos));
            const chosenFront = candidateTargets[0];
            if (chosenFront) {
                const feintTile = findPassableNear(game, clampX(chosenFront.x), clampY(chosenFront.y), 6);
                if (feintTile && canTrackReach(game, originTile, feintTile)) {
                    const feintTanks = fastHealthyTanks.slice(0, 2);
                    const feintPt = new Vector2(feintTile.rx, feintTile.ry);
                    const mission = new MultiProngMission(
                        `feintLure_${tick}`,
                        "feint",
                        feintTanks.map((u) => u.id),
                        rally,
                        feintPt,
                        feintPt,
                        tick,
                        () => fieldArmy.isAttacking(),
                        logger,
                    );
                    if (controller.addMission(mission)) {
                        for (const u of feintTanks) fieldArmy.removeUnit(u.id);
                        this.nextFeintTick = tick + 900;
                        logger(`MultiProng HEIST-COVER FEINT detached 2 tanks to (${feintPt.x},${feintPt.y}) away from drop (${dropPos.x},${dropPos.y})`);
                        return;
                    }
                }
            }
        }

        // === 2. TWO-WING PINCER SPLIT (`双翼分兵包夹`: when FieldArmy attacks with >= 8 core tanks, retaining >= 6!) ===
        const wingSize = totalArmyTanks >= 10 ? 3 : 2;
        if (
            fieldArmy.isAttacking() &&
            totalArmyTanks >= 8 &&
            totalArmyTanks - wingSize >= 6 &&
            fastHealthyTanks.length >= wingSize &&
            tick >= this.nextPincerTick
        ) {
            const mainTarget = fieldArmy.getAttackArea();
            const axis = mainTarget.clone().sub(armyCenter);
            if (axis.length() >= 10) {
                const dir = axis.clone().multiplyScalar(1 / axis.length());
                const perpA = new Vector2(-dir.y, dir.x);
                const perpB = new Vector2(dir.y, -dir.x);

                const flankOptions: { wp: Vector2; obj: Vector2; score: number }[] = [];
                for (const perp of [perpA, perpB]) {
                    for (const lateralDist of [19, 13]) {
                        const wpRaw = armyCenter
                            .clone()
                            .add(axis.clone().multiplyScalar(0.58))
                            .add(perp.clone().multiplyScalar(lateralDist));
                        const objRaw = mainTarget.clone().add(perp.clone().multiplyScalar(Math.round(lateralDist * 0.55)));
                        const wpTile = findPassableNear(game, clampX(wpRaw.x), clampY(wpRaw.y), 5);
                        const objTile = findPassableNear(game, clampX(objRaw.x), clampY(objRaw.y), 6);
                        if (!wpTile || !objTile) continue;
                        const wpVec = new Vector2(wpTile.rx, wpTile.ry);
                        const objVec = new Vector2(objTile.rx, objTile.ry);
                        if (inHeavyKillZone(wpVec) || inHeavyKillZone(objVec)) continue;
                        if (!canTrackReach(game, originTile, wpTile) || !canTrackReach(game, wpTile, objTile)) continue;

                        let score = lateralDist;
                        if (
                            visibleEnemies.some(
                                (e) => (e.rules.refinery || e.rules.harvester) && posOf(e).distanceTo(objVec) <= 13,
                            ) ||
                            knownBuildings.some(
                                (b) => ["GAREFN", "NAREFN"].includes(b.name) && new Vector2(b.tile.rx, b.tile.ry).distanceTo(objVec) <= 13,
                            )
                        ) {
                            score += 55;
                        }
                        flankOptions.push({ wp: wpVec, obj: objVec, score });
                        break;
                    }
                }

                flankOptions.sort((a, b) => b.score - a.score);
                const chosenFlank = flankOptions[0];
                if (chosenFlank) {
                    const wingTanks = fastHealthyTanks.slice(0, wingSize);
                    const mission = new MultiProngMission(
                        `pincerWing_${tick}`,
                        "pincer",
                        wingTanks.map((u) => u.id),
                        rally,
                        chosenFlank.wp,
                        chosenFlank.obj,
                        tick,
                        () => fieldArmy.isAttacking(),
                        logger,
                    );
                    if (controller.addMission(mission)) {
                        for (const u of wingTanks) fieldArmy.removeUnit(u.id);
                        this.nextPincerTick = tick + 600;
                        logger(`MultiProng PINCER wing detached ${wingSize} tanks via (${chosenFlank.wp.x},${chosenFlank.wp.y}) -> (${chosenFlank.obj.x},${chosenFlank.obj.y})`);
                        return;
                    }
                }
            }
        }

        // === 3. STANDOFF LURE FEINT (`僵持期诱敌拉扯`: when >= 8 tanks hold at rally waiting for opening!) ===
        if (!fieldArmy.isAttacking() && totalArmyTanks >= 8 && fastHealthyTanks.length >= 2 && tick >= this.nextFeintTick) {
            const frontVec = armyCenter.clone().add(enemyBasePt.clone().sub(armyCenter).multiplyScalar(0.76));
            const feintTile = findPassableNear(game, clampX(frontVec.x), clampY(frontVec.y), 6);
            if (feintTile && !inHeavyKillZone(new Vector2(feintTile.rx, feintTile.ry)) && canTrackReach(game, originTile, feintTile)) {
                const feintTanks = fastHealthyTanks.slice(0, 2);
                const feintPt = new Vector2(feintTile.rx, feintTile.ry);
                const mission = new MultiProngMission(
                    `feintLure_${tick}`,
                    "feint",
                    feintTanks.map((u) => u.id),
                    armyCenter,
                    feintPt,
                    enemyBasePt,
                    tick,
                    () => fieldArmy.isAttacking(),
                    logger,
                );
                if (controller.addMission(mission)) {
                    for (const u of feintTanks) fieldArmy.removeUnit(u.id);
                    this.nextFeintTick = tick + 900;
                    logger(`MultiProng STANDOFF FEINT detached 2 tanks to lure enemy toward rally at (${feintPt.x},${feintPt.y})`);
                }
            }
        }
    }
}
