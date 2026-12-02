import { isObservedLivingUnit } from "../../common/observedUnit";
import { GameApi, ObjectType, OrderType, SpeedType, Tile, UnitData, Vector2, ZoneType } from "../../../../game-api";
import { MissionContext, SupabotContext } from "../../common/context";
import { DebugLogger, isOwnedByNeutral } from "../../common/utils";
import { BatchableAction } from "../actionBatcher";
import { Mission, MissionAction, disbandMission, noop, requestSpecificUnits } from "../mission";
import { MissionController } from "../missionController";
import { CombatSquad } from "./squads/combatSquad";
import { estimatedDefenseRange, getEnemyMovementSummary, getKnownEnemyBuildings, isArmedEnemyStructure, isVectorHeadingToward } from "../../common/enemyIntel";
import { findBaseThreat } from "./strategicTargets";
import { getCombatWeapon, isFiringBurst } from "./squads/tacticalTargeting";
import { HarassmentMission } from "./harassmentMission";
import {
    findDecisiveThroatTarget,
    getMultiFrontState,
    isDecisiveAllOutWindow,
    isMainFrontPinningEnemy,
    reportEnemyPulledToFlank,
    reportFlankRaidStatus,
    selectRaidEscortVehicle,
} from "../../common/multiFrontCoordinator";
import {
    evaluateEngagementConfidence,
    getTacticalSnapshot,
    planAttackCorridor,
    planRetreatCorridor,
} from "../../common/tacticalPlanner";
import { evaluateOpponentDoctrine } from "../../common/opponentDoctrine";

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

export type MultiProngMode = "feint" | "pincer";

/**
 * Concurrent Thread #2 — Combined-Arms Escorted Flank Strike Task Force (`MultiProngMission`):
 * - NEVER detaches 2 naked tanks to feed! Deploys `3–4` fast healthy tanks + `HTK`/`FV` anti-air/anti-spider escort
 *   + `DOG`/`ADOG` anti-infantry screen when available.
 * - Continuously checks `winConfidence` (`几成把握`), follows `planAttackCorridor` around enemy tank balls,
 *   and retreats along `planRetreatCorridor` (`安全撤退路线`) when enemy tanks rotate back — triggering Thread #1 Main Army!
 */
export class MultiProngMission extends Mission<string> {
    private stage: "claiming" | "advancing" | "engaging" | "luring" = "claiming";
    private squad: CombatSquad;
    private lureUntil = 0;
    private minClaimCount: number;
    private waypoints: Vector2[];
    private wpIndex = 0;
    private lastOrders = new Map<number, { action: BatchableAction; tick: number }>();

    constructor(
        name: string,
        readonly mode: MultiProngMode,
        private claimedIds: number[],
        private retreatAnchor: Vector2,
        private flankWaypoint: Vector2,
        private objectivePos: Vector2,
        private createdAt: number,
        private shouldKeepPincerActive: () => boolean,
        logger: DebugLogger,
        corridorWaypoints?: Vector2[],
    ) {
        super(name, logger);
        this.minClaimCount = Math.max(2, Math.min(3, claimedIds.length));
        this.waypoints = corridorWaypoints && corridorWaypoints.length > 0
            ? corridorWaypoints
            : [flankWaypoint.clone(), objectivePos.clone()];
        this.squad = new CombatSquad(retreatAnchor, objectivePos, 12);
    }

    getPriority(): number {
        return 74;
    }

    isUnitsLocked(): boolean {
        return true;
    }

    getState(): string {
        return `${this.mode}:${this.stage}`;
    }

    getGlobalDebugText(): string {
        return `multi-thread ${this.mode} (${this.stage})`;
    }

    private submit(context: MissionContext, unit: UnitData, action: BatchableAction) {
        const tick = context.game.getCurrentTick();
        const prev = this.lastOrders.get(unit.id);
        if (!prev || !prev.action.isSameAs(action) || (unit.isIdle && tick >= prev.tick + 30)) {
            context.actionBatcher.push(action);
            this.lastOrders.set(unit.id, { action, tick });
        }
    }

    private retreatAlongSafeCorridor(context: MissionContext, units: UnitData[], squadCenter: Vector2, fallbackGoal: Vector2) {
        const { game, player } = context;
        const escape =
            game.getPlayers && game.mapApi?.findPath
                ? planRetreatCorridor(game, player.name, squadCenter, fallbackGoal)
                : { waypoints: [fallbackGoal], totalRisk: 0, isSafe: true };
        const stepGoal = escape.waypoints[0] ?? fallbackGoal;
        const retreatDir = stepGoal.clone().sub(squadCenter);
        if (retreatDir.length() < 0.5) retreatDir.set(1, 0);
        else retreatDir.multiplyScalar(1 / retreatDir.length());

        const stepLen = Math.min(10, Math.max(6, squadCenter.distanceTo(stepGoal)));
        for (const [idx, u] of units.entries()) {
            if (isFiringBurst(u)) continue;
            const isDog = u.name === "DOG" || u.name === "ADOG";
            const side = (idx - (units.length - 1) / 2) * 2.0;
            const pullPt = new Vector2(
                Math.round(u.tile.rx + retreatDir.x * stepLen - retreatDir.y * side),
                Math.round(u.tile.ry + retreatDir.y * stepLen + retreatDir.x * side),
            );
            const valid = isDog ? undefined : findPassableNear(game, pullPt.x, pullPt.y, 3);
            const dest = valid ? new Vector2(valid.rx, valid.ry) : stepGoal;
            this.submit(context, u, BatchableAction.toPoint(u.id, OrderType.Move, dest));
        }
    }

    private microDogScreen(context: MissionContext, units: UnitData[], enemies: UnitData[], goal: Vector2): void {
        const dogs = units.filter((u) => u.name === "DOG" || u.name === "ADOG");
        if (dogs.length === 0) return;
        const tanks = units.filter((u) => FAST_MANEUVER_TANKS.has(u.name));
        if (tanks.length === 0) return;

        for (const [idx, dog] of dogs.entries()) {
            if (isFiringBurst(dog)) continue;
            const anchor = tanks[idx % tanks.length];
            const nearInf = enemies
                .filter(
                    (e) =>
                        (e.type as any) === ObjectType.Infantry &&
                        posOf(e).distanceTo(posOf(dog)) <= 6 &&
                        posOf(e).distanceTo(posOf(anchor)) <= 8 &&
                        !!getCombatWeapon(dog, e, true, context.game),
                )
                .sort((a, b) => posOf(a).distanceTo(posOf(dog)) - posOf(b).distanceTo(posOf(dog)) || a.id - b.id)[0];

            if (nearInf) {
                this.submit(context, dog, BatchableAction.toTargetId(dog.id, OrderType.Attack, nearInf.id));
                continue;
            }
            const fwd = goal.clone().sub(posOf(anchor));
            if (fwd.length() > 0.1) fwd.multiplyScalar(1.5 / fwd.length());
            const screenPt = new Vector2(Math.round(anchor.tile.rx + fwd.x), Math.round(anchor.tile.ry + fwd.y));
            if (posOf(dog).distanceTo(screenPt) > 1.5) {
                this.submit(context, dog, BatchableAction.toPoint(dog.id, OrderType.Move, screenPt));
            }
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
            if (units.length >= Math.min(this.claimedIds.length, this.minClaimCount)) {
                this.stage = this.mode === "pincer" ? "advancing" : "engaging";
            } else if (tick - this.createdAt > 120) {
                reportFlankRaidStatus(game, player.name, false);
                return disbandMission("claim-timeout");
            } else {
                return requestSpecificUnits(this.claimedIds, 88);
            }
        }

        const missingClaimed =
            tick - this.createdAt <= 36
                ? this.claimedIds.filter((id) => {
                      if (liveIds.has(id)) return false;
                      const u = game.getUnitData(id);
                      return !!u && u.owner === player.name && u.hitPoints > 0;
                  })
                : [];
        if (missingClaimed.length > 0) {
            return requestSpecificUnits(missingClaimed, 88);
        }

        const tankUnits = units.filter((u) => FAST_MANEUVER_TANKS.has(u.name));
        if (units.length === 0 || (this.mode === "pincer" && tankUnits.length < 2 && units.length < 2)) {
            reportFlankRaidStatus(game, player.name, false);
            return disbandMission("wiped");
        }

        const maxLife = this.mode === "feint" ? 1050 : 2400;
        if (findBaseThreat(context) || tick - this.createdAt > maxLife) {
            reportFlankRaidStatus(game, player.name, false);
            return disbandMission("recalled-to-main");
        }
        if (this.mode === "pincer" && (!this.shouldKeepPincerActive() || tankUnits.length < 2)) {
            reportFlankRaidStatus(game, player.name, false);
            return disbandMission("pincer-merged");
        }

        reportFlankRaidStatus(game, player.name, true, this.objectivePos);

        const enemies = game
            .getVisibleUnits(player.name, "enemy")
            .map((id) => game.getUnitData(id))
            .filter((e): e is UnitData => isObservedLivingUnit(e) && !isOwnedByNeutral(e));

        const refUnits = tankUnits.length > 0 ? tankUnits : units;
        const squadCenter = new Vector2(
            refUnits.reduce((s, u) => s + u.tile.rx, 0) / refUnits.length,
            refUnits.reduce((s, u) => s + u.tile.ry, 0) / refUnits.length,
        );

        const enemyCombatVehiclesNear = enemies.filter(
            (e) =>
                ((e.type as any) === ObjectType.Vehicle || e.rules.type === ObjectType.Vehicle) &&
                e.rules.isSelectableCombatant &&
                !e.rules.harvester &&
                posOf(e).distanceTo(squadCenter) <= 11,
        );
        const heavyTowersNear = enemies.some((e) => {
            if (!isArmedEnemyStructure(e)) return false;
            const isHeavy = ["GTGCAN", "TESLA", "ATESLA"].includes(e.name);
            if (this.mode === "pincer" && !isHeavy) return false;
            const r = Math.max(6.5, estimatedDefenseRange(e, game));
            return posOf(e).distanceTo(squadCenter) <= r + 1.5;
        });

        if (this.mode === "feint") {
            const anyBadlyHurt = units.some((u) => u.hitPoints < u.maxHitPoints * 0.52);
            if (anyBadlyHurt || units.length < 2) {
                reportFlankRaidStatus(game, player.name, false);
                return disbandMission("feint-preserved-units");
            }
            const anyScratched = units.some((u) => u.hitPoints < u.maxHitPoints * 0.86);
            if (this.stage !== "luring" && (enemyCombatVehiclesNear.length >= 2 || heavyTowersNear || anyScratched)) {
                this.stage = "luring";
                this.lureUntil = tick + 105;
            } else if (this.stage === "luring" && tick >= this.lureUntil) {
                if (enemyCombatVehiclesNear.length >= 3) {
                    reportFlankRaidStatus(game, player.name, false);
                    return disbandMission("feint-lure-succeeded");
                }
                this.stage = "engaging";
            }
            if (this.stage === "luring") {
                this.retreatAlongSafeCorridor(context, units, squadCenter, this.retreatAnchor);
                return noop();
            }
            const pokeTarget = enemies
                .filter((e) => e.zone !== ZoneType.Air && !!getCombatWeapon(units[0], e, false, game))
                .sort((a, b) => posOf(a).distanceTo(squadCenter) - posOf(b).distanceTo(squadCenter) || a.id - b.id)[0];
            this.squad.setAttackArea(pokeTarget ? posOf(pokeTarget) : this.objectivePos);
            return this.squad.onAiUpdate(context, this, this.logger);
        }

        const badlyDamagedCount = tankUnits.filter((u) => u.hitPoints < u.maxHitPoints * 0.45).length;
        if (badlyDamagedCount >= 2 || tankUnits.every((u) => u.hitPoints < u.maxHitPoints * 0.52)) {
            reportFlankRaidStatus(game, player.name, false);
            return disbandMission("pincer-preserved-veterans");
        }

        const liveAssessment = game.getPlayers
            ? evaluateEngagementConfidence(game, player.name, units, squadCenter, 12)
            : undefined;
        const outnumberedLocally =
            enemyCombatVehiclesNear.length > units.length ||
            (tankUnits.length >= 3 && enemyCombatVehiclesNear.length >= tankUnits.length) ||
            (liveAssessment !== undefined && liveAssessment.winConfidence < 0.48 && enemyCombatVehiclesNear.length >= 2);

        if (enemyCombatVehiclesNear.length >= 2) {
            reportEnemyPulledToFlank(game, player.name, squadCenter, 225);
        }

        if (this.stage !== "luring" && (outnumberedLocally || heavyTowersNear)) {
            this.stage = "luring";
            this.lureUntil = tick + 96;
        } else if (this.stage === "luring" && tick >= this.lureUntil) {
            if (outnumberedLocally) {
                if (squadCenter.distanceTo(this.retreatAnchor) <= 14) {
                    reportFlankRaidStatus(game, player.name, false);
                    return disbandMission("pincer-extracted-cleanly");
                }
                this.lureUntil = tick + 75;
            } else {
                this.stage = "engaging";
            }
        }

        if (this.stage === "luring") {
            const safePull = squadCenter.distanceTo(this.flankWaypoint) > 10 ? this.flankWaypoint : this.retreatAnchor;
            this.retreatAlongSafeCorridor(context, units, squadCenter, safePull);
            return noop();
        }

        this.microDogScreen(context, units, enemies, this.objectivePos);

        if (this.stage === "advancing") {
            while (this.wpIndex < this.waypoints.length - 1 && squadCenter.distanceTo(this.waypoints[this.wpIndex]) <= 6) {
                this.wpIndex++;
            }
            const curWp = this.waypoints[this.wpIndex] ?? this.flankWaypoint;
            if (this.wpIndex >= this.waypoints.length - 1 && squadCenter.distanceTo(this.flankWaypoint) <= 6) {
                this.stage = "engaging";
            } else {
                for (const [idx, u] of units.entries()) {
                    if (isFiringBurst(u) || u.name === "DOG" || u.name === "ADOG") continue;
                    const isEscort = u.name === "HTK" || u.name === "FV";
                    const lateral = (idx - (units.length - 1) / 2) * 2;
                    const dir = curWp.clone().sub(squadCenter);
                    if (dir.length() < 0.5) dir.set(1, 0);
                    else dir.multiplyScalar(1 / dir.length());
                    const rearShift = isEscort ? -2.5 : 0;
                    const slot = new Vector2(
                        Math.round(curWp.x + dir.x * rearShift - dir.y * lateral),
                        Math.round(curWp.y + dir.y * rearShift + dir.x * lateral),
                    );
                    const valid = findPassableNear(game, slot.x, slot.y, 2);
                    this.submit(
                        context,
                        u,
                        BatchableAction.toPoint(u.id, OrderType.AttackMove, valid ? new Vector2(valid.rx, valid.ry) : curWp),
                    );
                }
                return noop();
            }
        }

        const primaryTank = tankUnits[0] ?? units[0];
        const flankTarget = enemies
            .filter((e) => e.zone !== ZoneType.Air && !!getCombatWeapon(primaryTank, e, false, game))
            .map((e) => {
                const pt = posOf(e);
                let score = -squadCenter.distanceTo(pt) * 2;
                if (e.rules.harvester) score += 135;
                else if ((e.rules.produceCashAmount ?? 0) > 0) score += 105;
                else if (e.rules.refinery) score += 95;
                else if ((e.rules.power ?? 0) > 0) score += 88;
                else if (e.rules.weaponsFactory) score += 85;
                else if ((e.type as any) === ObjectType.Vehicle) score += 60;
                return { e, score };
            })
            .sort((a, b) => b.score - a.score || a.e.id - b.e.id)[0]?.e;

        if (!flankTarget && squadCenter.distanceTo(this.objectivePos) <= 7 && game.getPlayers) {
            const knownBlds = getKnownEnemyBuildings(game, player.name);
            const nextSoftBldg = knownBlds
                .filter((b) => !b.isArmedDefense && new Vector2(b.tile.rx, b.tile.ry).distanceTo(squadCenter) > 8)
                .map((b) => {
                    const pt = new Vector2(b.tile.rx, b.tile.ry);
                    const conf = evaluateEngagementConfidence(game, player.name, units, pt, 13);
                    return { pt, conf: conf.winConfidence, dist: pt.distanceTo(squadCenter) };
                })
                .filter((x) => x.conf >= 0.65)
                .sort((a, b) => a.dist - b.dist)[0];

            if (nextSoftBldg) {
                this.objectivePos = nextSoftBldg.pt;
            } else {
                reportFlankRaidStatus(game, player.name, false);
                return disbandMission("flank-sector-cleared");
            }
        }

        const throatTarget = game.getPlayers && isDecisiveAllOutWindow(game, player.name)
            ? findDecisiveThroatTarget(game, player.name)
            : undefined;
        this.squad.setAttackArea(throatTarget ?? (flankTarget ? posOf(flankTarget) : this.objectivePos));
        return this.squad.onAiUpdate(context, this, this.logger);
    }
}

export class MultiProngMissionFactory {
    private lastCheck = -Infinity;
    private nextPincerTick = 4200;

    maybeCreateMissions(
        context: SupabotContext,
        controller: MissionController,
        logger: DebugLogger,
        fieldArmy?: Mission<any> & { isAttacking(): boolean; getAttackArea(): Vector2; isPressureCore?(id: number): boolean },
    ): void {
        if (context.difficulty !== "brutal" || !fieldArmy) return;
        const { game, player } = context;
        const tick = game.getCurrentTick();
        if (tick < this.lastCheck + 36 || tick < this.nextPincerTick) return;
        this.lastCheck = tick;

        if (
            controller.getMissions().some((m) => m.isActive() && (m instanceof MultiProngMission || m instanceof HarassmentMission)) ||
            findBaseThreat(context) ||
            isDecisiveAllOutWindow(game, player.name)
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
        const totalArmyTanks = armyUnits.filter((u) => ["MTNK", "HTNK", "MGTK", "APOC", "SREF"].includes(u.name)).length;
        const fastHealthyTanks = armyUnits
            .filter(
                (u) =>
                    FAST_MANEUVER_TANKS.has(u.name) &&
                    u.hitPoints >= u.maxHitPoints * 0.75 &&
                    u.canMove &&
                    !fieldArmy.isPressureCore?.(u.id),
            )
            .sort((a, b) => b.hitPoints / b.maxHitPoints - a.hitPoints / a.maxHitPoints || a.id - b.id);

        const wingTankCount = totalArmyTanks >= 13 ? 4 : 3;
        if (totalArmyTanks < 9 || fastHealthyTanks.length < wingTankCount || totalArmyTanks - wingTankCount < 6) {
            return;
        }

        const snap = getTacticalSnapshot(game, player.name);
        const knownBuildings = snap.knownBuildings;
        const visibleEnemies = snap.visibleEnemies;

        const enemyBasePt = knownBuildings[0]
            ? new Vector2(knownBuildings[0].tile.rx, knownBuildings[0].tile.ry)
            : visibleEnemies.find((e) => (e.type as any) === ObjectType.Building)
              ? posOf(visibleEnemies.find((e) => (e.type as any) === ObjectType.Building)!)
              : undefined;
        if (!enemyBasePt || enemyBasePt.distanceTo(home) < 20) return;

        const enemyMovement = getEnemyMovementSummary(game, player.name);
        const enemyMainHeadingToUs = Boolean(
            enemyMovement.mainArmy &&
                isVectorHeadingToward(
                    enemyMovement.mainArmy.centroid,
                    enemyMovement.mainArmy.velocity.x,
                    enemyMovement.mainArmy.velocity.y,
                    home,
                    55,
                    20,
                    0.028,
                ).approaching,
        );
        if (enemyMainHeadingToUs) return;

        const enemyMainOutOfPosition = Boolean(
            enemyMovement.mainArmy &&
                enemyMovement.mainArmy.count >= 4 &&
                enemyMovement.mainArmy.centroid.distanceTo(enemyBasePt) >= 20 &&
                enemyMovement.mainArmy.centroid.distanceTo(home) >= 38,
        );

        const frontPinning = fieldArmy.isAttacking() || isMainFrontPinningEnemy(game, player.name);
        if (!frontPinning && !enemyMainOutOfPosition) {
            return;
        }

        const selectedTanks = fastHealthyTanks.slice(0, wingTankCount);
        const escortAa = selectRaidEscortVehicle(game, player.name, armyUnits, armyCenter);
        const dogMission = controller.getMissions().find((m) => m.getUniqueName?.().startsWith("dogEscort"));
        const fieldDogs = dogMission ? dogMission.getUnits(game).filter((d) => d.hitPoints > 0 && d.canMove) : [];
        const escortDog = fieldDogs.length >= 3 ? fieldDogs[fieldDogs.length - 1] : undefined;

        const taskForceUnits: UnitData[] = [
            ...selectedTanks,
            ...(escortAa ? [escortAa] : []),
            ...(escortDog ? [escortDog] : []),
        ];

        const mfState = getMultiFrontState(game, player.name);
        const mainFrontFocus = mfState.mainFrontAnchor ?? (fieldArmy.isAttacking() ? fieldArmy.getAttackArea() : enemyBasePt);

        const mapSize = game.mapApi.getRealMapSize?.() ?? { width: 100, height: 100 };
        const clampX = (x: number) => Math.max(4, Math.min(mapSize.width - 5, Math.round(x)));
        const clampY = (y: number) => Math.max(4, Math.min(mapSize.height - 5, Math.round(y)));

        const rawObjectives: { pos: Vector2; baseBonus: number }[] = [];
        const doc = game.getPlayers ? evaluateOpponentDoctrine(game, player.name) : undefined;
        if (doc?.weakestAttackSector && doc.weakestAttackSector.sectorScore >= 80) {
            rawObjectives.push({ pos: doc.weakestAttackSector.focusPos, baseBonus: 145 });
        }
        for (const e of visibleEnemies) {
            if (e.rules.harvester) {
                rawObjectives.push({ pos: posOf(e), baseBonus: 140 });
            } else if ((e.rules.produceCashAmount ?? 0) > 0 || e.rules.refinery || (e.rules.power ?? 0) > 0) {
                rawObjectives.push({ pos: posOf(e), baseBonus: 95 });
            }
        }
        for (const b of knownBuildings) {
            if (b.isArmedDefense) continue;
            if (b.rules.refinery || (b.rules.power ?? 0) > 0 || (b.rules.produceCashAmount ?? 0) > 0) {
                rawObjectives.push({ pos: new Vector2(b.tile.rx, b.tile.ry), baseBonus: 85 });
            }
        }
        const axis = enemyBasePt.clone().sub(armyCenter);
        if (axis.length() >= 12) {
            const dir = axis.clone().multiplyScalar(1 / axis.length());
            const perpA = new Vector2(-dir.y, dir.x);
            const perpB = new Vector2(dir.y, -dir.x);
            for (const perp of [perpA, perpB]) {
                const wingPt = new Vector2(
                    clampX(enemyBasePt.x + perp.x * 14),
                    clampY(enemyBasePt.y + perp.y * 14),
                );
                rawObjectives.push({ pos: wingPt, baseBonus: 45 });
            }
        }

        const validOptions: {
            obj: Vector2;
            corridor: ReturnType<typeof planAttackCorridor>;
            confidence: number;
            utility: number;
        }[] = [];

        for (const cand of rawObjectives) {
            if (cand.pos.distanceTo(mainFrontFocus) < 13 && rawObjectives.length > 1) continue;
            const objTile = findPassableNear(game, clampX(cand.pos.x), clampY(cand.pos.y), 5);
            if (!objTile) continue;
            const objVec = new Vector2(objTile.rx, objTile.ry);

            const conf = evaluateEngagementConfidence(game, player.name, taskForceUnits, objVec, 13);
            if (conf.winConfidence < 0.65) continue;

            const corridor = planAttackCorridor(game, player.name, armyCenter, objVec, mainFrontFocus);
            if (!corridor.isSafe) continue;

            const retreatCheck = planRetreatCorridor(game, player.name, corridor.waypoints[0], rally);
            if (!retreatCheck.isSafe && retreatCheck.totalRisk > 220) continue;

            const distFromEnemyBall = enemyMovement.mainArmy
                ? objVec.distanceTo(enemyMovement.mainArmy.projectedPos)
                : 25;
            const utility =
                cand.baseBonus +
                conf.winConfidence * 120 +
                Math.min(60, distFromEnemyBall * 1.6) -
                corridor.totalRisk * 0.45;

            validOptions.push({ obj: objVec, corridor, confidence: conf.winConfidence, utility });
        }

        validOptions.sort((a, b) => b.utility - a.utility);
        const best = validOptions[0];
        if (!best) return;

        const firstWp = best.corridor.waypoints[0] ?? best.obj;
        const claimedIds = taskForceUnits.map((u) => u.id);
        const keepActiveFn = () => fieldArmy.isAttacking() || isMainFrontPinningEnemy(game, player.name) || enemyMainOutOfPosition;

        const mission = new MultiProngMission(
            `pincerWing_${tick}`,
            "pincer",
            claimedIds,
            rally,
            firstWp,
            best.obj,
            tick,
            keepActiveFn,
            logger,
            best.corridor.waypoints,
        ).withOnFinish(() => {
            reportFlankRaidStatus(game, player.name, false);
        });

        if (controller.addMission(mission)) {
            for (const u of selectedTanks) fieldArmy.removeUnit(u.id);
            if (escortAa) fieldArmy.removeUnit(escortAa.id);
            if (escortDog && dogMission) dogMission.removeUnit(escortDog.id);
            this.nextPincerTick = tick + 480;
            logger(
                `Thread#2 EscortedFlank launched: ${selectedTanks.length} tanks + ${escortAa ? 1 : 0} AA + ${escortDog ? 1 : 0} dog (winConf=${Math.round(best.confidence * 100)}%) via (${best.corridor.waypoints.map((w) => `${w.x},${w.y}`).join("->")})`,
            );
        }
    }
}
