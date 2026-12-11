import { Coords } from "@/game/Coords";
import { LosHelper } from "@/game/gameobject/unit/LosHelper";
import { sp } from "../../../../strategy/params";
import {
    ActionsApi,
    AttackState,
    BotContext,
    GameApi,
    GameMath,
    MovementZone,
    ObjectType,
    OrderType,
    PlayerData,
    StanceType,
    UnitData,
    Vector2,
    ZoneType,
} from "../../../../../game-api";
import { MatchAwareness } from "../../../awareness";
import { getAttackWeight, manageAttackMicro, manageMoveMicro } from "./common";
import { isObservedLivingUnit } from "../../../common/observedUnit";
import { DebugLogger, isOwnedByNeutral, maxBy, minBy } from "../../../common/utils";
import { getDistanceBetweenUnits } from "../../../map/map";
import { ActionBatcher, BatchableAction } from "../../actionBatcher";
import { Squad } from "./squad";
import { Mission, MissionAction, grabCombatants, noop } from "../../mission";
import { MissionContext } from "../../../common/context";
import { chooseTacticalTarget, getCombatWeapon, getTacticalRetreatPoint, isFiringBurst, isMissileArtillery } from "./tacticalTargeting";
import { DesolatorTactics } from "./desolatorTactics";
import { canSidestepCrusher, getInfantryCrushEscapePoint, getInfantryCrushPoint, isCrushableGroundGi, isObservedGroundCrusher, type VisibleCrusherTile } from "./infantryCrushing";
import { antiAirThreats, getAirEvasionPoint, getAirTransitWaypoint, isAirAttackApproachSafe } from "./airSafety";
import { selectTerrainAdvantageStagingPoint } from "../../../common/utilityEngine";
import { canShootPressureStructure, hasPressureArmorContact, type PressureApproach } from "../pressureObjective";
import { planAntiParasiteVolley } from "./antiParasiteVolley";
import { InfectionResponse } from "./infectionResponse";
import { getDisguisedMiragesNear } from "../../../common/mirageDetector";

const TARGET_UPDATE_INTERVAL_TICKS = 10;
const BRUTAL_UPDATE_INTERVAL_TICKS = 6;

// Units must be in a certain radius of the center of mass before attacking.
// This scales for number of units in the squad though.
const MIN_GATHER_RADIUS = 5;

// If the radius expands beyond this amount then we should switch back to gathering mode.
const MAX_GATHER_RADIUS = 15;

const GATHER_RATIO = 10;

/** Assault convoy: if the tail of the squad trails this far behind the front, the front waits
 * (`一个都不能少`). Measured from mirror-match losses where waves arrived in 3 groups 20-30 tiles
 * apart and died piecemeal against a compact defender. Kept above ordinary march spread so
 * day-to-day waves do not feel it. */
const MARCH_CONVOY_TAIL = 24;

const ATTACK_SCAN_AREA = 15;
const CORE_TANK_NAMES = new Set(["HTNK", "MTNK", "APOC", "MGTK", "SREF"]);
type CaptureDefense = { threats: readonly UnitData[]; deployedGiOnly?: boolean };

function isInWeaponRange(attacker: UnitData, target: UnitData, game: GameApi): boolean {
    const shot = getCombatWeapon(attacker, target, true, game);
    if (!shot) return false;
    const distance = getDistanceBetweenUnits(attacker, target);
    return distance <= shot.range && distance >= (shot.weapon.minRange ?? 0);
}

function hasTankContact(unit: UnitData, hostiles: UnitData[], game: GameApi): boolean {
    if (!isObservedLivingUnit(unit)) return false;
    if (isFiringBurst(unit) || (unit.attackState as any) === AttackState.JustFired) return true;
    return hostiles.some(target => {
        if (target.zone === ZoneType.Air || target.rules.harvester ||
            !(target.rules.isSelectableCombatant || target.rules.primary || target.rules.secondary)) return false;
        return isInWeaponRange(unit, target, game);
    });
}

enum SquadState {
    Gathering,
    Attacking,
}

type CrushEgress = {
    previousCrushers: ReadonlyMap<number, VisibleCrusherTile>;
    until: number;
    destination?: Vector2;
};

export class CombatSquad implements Squad {
    private lastCommand: number | null = null;
    private visibleCrusherTiles?: Map<number, VisibleCrusherTile>;
    private crushEgress = new Map<number, CrushEgress>();
    private state = SquadState.Gathering;

    private debugLastTarget: string | undefined;

    private lastOrderGiven: { [unitId: number]: BatchableAction } = {};
    private lastOrderTick = new Map<number, number>();
    private maneuverUntil = new Map<number, number>();
    private injuredReserveUntil = new Map<number, number>();
    private lastPeelTick = new Map<number, number>();
    private captureTargetIds = new Map<number, number>();
    private marchHolding = new Set<number>();
    private desolatorTactics = new DesolatorTactics();
    private protectAir = true;
    private readonly infectionResponse = new InfectionResponse();
    private cachedStageAnchor?: { tick: number; baseKey: string; anchor: Vector2 };

    /**
     *
     * @param rallyArea the initial location to grab combatants
     * @param targetArea
     * @param radius
     */
    constructor(
        private rallyArea: Vector2,
        private targetArea: Vector2,
        private radius: number,
        private defendArea = false,
    ) {}

    public getGlobalDebugText(): string | undefined {
        return this.debugLastTarget ?? "<none>";
    }

    public setAttackArea(targetArea: Vector2) {
        this.targetArea = targetArea;
    }

    public setAirSafety(enabled: boolean) { this.protectAir = enabled; }

    public setDefensiveRadius(radius: number | undefined) {
        this.defendArea = radius !== undefined;
        if (radius !== undefined) this.radius = radius;
    }

    public onAiUpdate(context: MissionContext, mission: Mission<any>, logger: DebugLogger,
        giInterception?: { target: UnitData; enemies: UnitData[] }, captureDefense?: CaptureDefense,
        pressure?: PressureApproach, medicTarget?: number): MissionAction {
        const { game, actionBatcher, matchAwareness } = context;
        const brutal = context.difficulty === "brutal";
        const tick = game.getCurrentTick();
        const playerData = game.getPlayerData(context.player.name);
        if (brutal && this.crushEgress.size) this.continueCrushEgress(context, mission, tick);
        // Preparation is handled by the mission. Reinforcements must join the
        // battle without repeatedly pulling an established army back to its centroid.
        if (brutal) this.state = SquadState.Attacking;
        if (
            mission.getUnitIds().length > 0 &&
            (this.lastCommand === null || tick >= this.lastCommand + (brutal ? BRUTAL_UPDATE_INTERVAL_TICKS : TARGET_UPDATE_INTERVAL_TICKS))
        ) {
            const previousCrushers = this.lastCommand === tick - BRUTAL_UPDATE_INTERVAL_TICKS ? this.visibleCrusherTiles : undefined;
            this.visibleCrusherTiles = undefined;
            this.lastCommand = game.getCurrentTick();
            const centerOfMass = mission.getCenterOfMass();
            const maxDistance = mission.getMaxDistanceToCenterOfMass();
            const unitIds = mission.getUnitsMatchingByRule(game, (r) => r.isSelectableCombatant);
            const units = unitIds.map((unitId) => game.getUnitData(unitId)).filter((unit): unit is UnitData => !!unit);
            if (brutal) this.desolatorTactics.observe(context, units);
            const livingIds = new Set(unitIds);
            for (const id of this.lastOrderTick.keys()) {
                if (!livingIds.has(id)) {
                    delete this.lastOrderGiven[id];
                    this.lastOrderTick.delete(id);
                    this.maneuverUntil.delete(id);
                    this.injuredReserveUntil.delete(id);
                    this.lastPeelTick.delete(id);
                    this.captureTargetIds.delete(id);
                }
            }

            // Only use ground units for center of mass.
            const groundUnitIds = mission.getUnitsMatchingByRule(
                game,
                (r) =>
                    r.isSelectableCombatant &&
                    (brutal ? r.movementZone !== MovementZone.Fly && r.movementZone !== MovementZone.Water :
                    (r.movementZone === MovementZone.Infantry ||
                        r.movementZone === MovementZone.Normal ||
                        r.movementZone === MovementZone.InfantryDestroyer)),
            );

            if (this.state === SquadState.Gathering) {
                const requiredGatherRadius = GameMath.sqrt(groundUnitIds.length) * GATHER_RATIO + MIN_GATHER_RADIUS;
                if (!brutal &&
                    centerOfMass &&
                    maxDistance &&
                    game.mapApi.getTile(centerOfMass.x, centerOfMass.y) !== undefined &&
                    maxDistance > requiredGatherRadius
                ) {
                    units.forEach((unit) => {
                        if (brutal && isFiringBurst(unit)) return;
                        if (brutal) {
                            const deployment = this.desolatorTactics.decide(context, unit, [], units, centerOfMass);
                            if (deployment.handled) {
                                if (deployment.action) this.submitActionIfNew(actionBatcher, deployment.action, unit, tick);
                                return;
                            }
                        }
                        this.submitMovement(context, unit, centerOfMass, tick);
                    });
                } else {
                    logger(`CombatSquad ${mission.getUniqueName()} switching back to attack mode (${maxDistance})`);
                    this.state = SquadState.Attacking;
                }
            } else {
                const targetPoint = this.targetArea || playerData.startLocation;
                const requiredGatherRadius = GameMath.sqrt(groundUnitIds.length) * GATHER_RATIO + MAX_GATHER_RADIUS;
                if (!brutal &&
                    centerOfMass &&
                    maxDistance &&
                    game.mapApi.getTile(centerOfMass.x, centerOfMass.y) !== undefined &&
                    maxDistance > requiredGatherRadius
                ) {
                    // Switch back to gather mode
                    logger(`CombatSquad ${mission.getUniqueName()} switching back to gather (${maxDistance})`);
                    this.state = SquadState.Gathering;
                    return noop();
                }
                // The unit with the shortest range chooses the target. Otherwise, a base range of 5 is chosen.
                const getRangeForUnit = (unit: UnitData) =>
                    unit.primaryWeapon?.maxRange ?? unit.secondaryWeapon?.maxRange ?? 5;
                const attackLeader = minBy(units, getRangeForUnit);
                if (!attackLeader) {
                    return noop();
                }
                // Find units within double the range of the leader.
                const nearbyHostiles = matchAwareness
                    .getHostilesNearPoint(attackLeader.tile.rx, attackLeader.tile.ry, ATTACK_SCAN_AREA)
                    .map(({ unitId }) => game.getUnitData(unitId))
                    .filter((unit): unit is UnitData => !!unit && !isOwnedByNeutral(unit));

                const committedDamage = new Map<number, number>();
                const unitDataCache = new Map<number, UnitData | undefined>(nearbyHostiles.map(unit => [unit.id, unit]));
                const ownField = brutal && !!context.campaign && mission.getUniqueName() === "fieldArmy";
                const availableToForm = (unit: UnitData) => !ownField || unit.hasActiveParasite !== true;
                // F1 march cohesion: on the way to a distant objective the leading vanguard units wait for the vanguard body,
                // never freezing the front line for newly spawned reinforcements far back at base.
                const marchDistance = (unit: UnitData) => new Vector2(unit.tile.rx, unit.tile.ry).distanceTo(targetPoint);
                const marchCohesion = brutal && sp(game, context.player.name, 'assault.marchCohesion') === 1;
                const groundMarchers = marchCohesion && !this.defendArea
                    ? units.filter(unit => unit.zone !== ZoneType.Air && availableToForm(unit)) : [];
                const minMarchDist = groundMarchers.length >= 3 ? Math.min(...groundMarchers.map(marchDistance)) : 0;
                const marchers = groundMarchers.filter(unit => marchDistance(unit) <= minMarchDist + 28);
                const marchDistances = marchers.map(marchDistance).sort((a, b) => a - b);
                const marchMedian = marchers.length >= 3
                    ? marchDistances[Math.floor(marchers.length / 2)] : undefined;
                // Assault convoy (`一个都不能少`): fronts also hold whenever the squad's trailing
                // edge lags far behind the front, so scattered marches do not feed piecemeal into
                // a compact defense. Once >= 3 vanguard units have already formed up near the objective,
                // do not freeze the formed vanguard for a single late reinforcement trailing behind.
                const distantObjective =
                    !playerData?.startLocation || playerData.startLocation.distanceTo(targetPoint) >= 34;
                const formedAtObjective =
                    distantObjective &&
                    minMarchDist <= 22 &&
                    marchDistances.filter((d) => d <= minMarchDist + 10).length >= 3;
                const marchConvoyFront = marchers.length >= 3 && !formedAtObjective
                    ? marchDistances[marchers.length - 1] - MARCH_CONVOY_TAIL : undefined;
                const giCoverDistance = marchCohesion && giInterception
                    ? this.getGiSupportDistance(context, units, giInterception.target, giInterception.enemies) : undefined;
                const readyRank = (u: UnitData) =>
                    isFiringBurst(u) ? -1 : (u.primaryWeapon?.cooldownTicks ?? 0);
                const observations = (
                    brutal ? [...units].sort((a, b) => readyRank(a) - readyRank(b) || a.id - b.id) : units
                ).map(unit => {
                    // Each unit scans its own flank; a distant short-range leader must not blind artillery or AA.
                    const localHostiles = brutal ? matchAwareness.getHostilesNearPoint(unit.tile.rx, unit.tile.ry,
                        Math.max(ATTACK_SCAN_AREA, unit.primaryWeapon?.maxRange ?? 0, unit.secondaryWeapon?.maxRange ?? 0))
                        .map(({ unitId }) => {
                            if (!unitDataCache.has(unitId)) unitDataCache.set(unitId, game.getUnitData(unitId));
                            return unitDataCache.get(unitId);
                        }).filter((target): target is UnitData => !!target && !isOwnedByNeutral(target)) : nearbyHostiles;
                    const hostiles = brutal && this.defendArea ? localHostiles.filter(target =>
                        targetPoint.distanceTo(new Vector2(target.tile.rx, target.tile.ry)) <= this.radius ||
                        (new Vector2(unit.tile.rx, unit.tile.ry).distanceTo(new Vector2(target.tile.rx, target.tile.ry)) <= (unit.primaryWeapon?.maxRange ?? 5) + 1 &&
                         (!!target.rules.primary || !!target.rules.secondary || !!target.rules.isSelectableCombatant))) : localHostiles;
                    return { unit, hostiles, localHostiles };
                });
                // Spread on approach. Once the front has a shot, let the rear engage without reordering firing positions.
                const spreaders = brutal && sp(game, context.player.name, 'assault.engageSpread') === 1
                    ? units.filter(unit => (unit.type as any) === ObjectType.Vehicle && unit.zone !== ZoneType.Air &&
                        availableToForm(unit) && !!unit.primaryWeapon && !isMissileArtillery(unit)) : [];
                const spreadBeforeContact = spreaders.length >= 3 && !observations.some(({ unit, hostiles }) =>
                    unit.zone === ZoneType.Ground && CORE_TANK_NAMES.has(unit.name) && spreaders.includes(unit) &&
                    hasTankContact(unit, hostiles, game));
                const spreadCenter = spreadBeforeContact ? new Vector2(
                    spreaders.reduce((sum, unit) => sum + unit.tile.rx, 0) / spreaders.length,
                    spreaders.reduce((sum, unit) => sum + unit.tile.ry, 0) / spreaders.length) : undefined;
                const infection = ownField ? this.infectionResponse.plan(game, playerData, observations, targetPoint, this.lastOrderGiven,
                    (unit, point) => this.desolatorTactics.isSafeMove(unit, point), medicTarget) : undefined;
                const parasiteVolley = ownField
                    ? planAntiParasiteVolley(game, context.player.name, observations.filter(({ unit }) =>
                        CORE_TANK_NAMES.has(unit.name) && unit.hasActiveParasite !== true && !isFiringBurst(unit) && unit.canMove &&
                        unit.hitPoints >= unit.maxHitPoints * 0.3 && tick >= (this.maneuverUntil.get(unit.id) ?? 0) &&
                        this.desolatorTactics.isSafeMove(unit, new Vector2(unit.tile.rx, unit.tile.ry))))
                    : undefined;
                const ownShieldBunkers = brutal && game.getVisibleUnits
                    ? game
                          .getVisibleUnits(context.player.name, "self", (r) =>
                              ["GAPILL", "NALASR", "TESLA", "ATESLA", "GTGCAN"].includes(r.name),
                          )
                          .map((id) => game.getUnitData(id))
                          .filter((b): b is UnitData => !!b && !!b.tile && (b.hitPoints ?? 0) > 0)
                    : [];
                const disguisedMirages = brutal && centerOfMass
                    ? getDisguisedMiragesNear(game, context.player.name, centerOfMass, ATTACK_SCAN_AREA + 10)
                    : [];
                const disguisedMirageIdSet = new Set(disguisedMirages.map((m) => m.id));
                if (brutal) {
                    // Preserve focusLock (+58) across reload cycles for multi-shot matchups (e.g. MTNK vs HTNK) without triggering -340 overkill.
                    for (const { unit, hostiles } of observations) {
                        if (!CORE_TANK_NAMES.has(unit.name) || (unit.primaryWeapon?.cooldownTicks ?? 0) <= 12) {
                            continue;
                        }
                        const prevOrder = this.lastOrderGiven[unit.id];
                        if (prevOrder?.orderType !== OrderType.Attack || prevOrder.targetId === undefined) {
                            continue;
                        }
                        const prevTarget = hostiles.find((t) => t.id === prevOrder.targetId);
                        if (!prevTarget || prevTarget.hitPoints <= 0 || disguisedMirageIdSet.has(prevTarget.id)) {
                            continue;
                        }
                        const w = getCombatWeapon(unit, prevTarget, true, game);
                        if (!w) {
                            continue;
                        }
                        const dist = new Vector2(unit.tile.rx, unit.tile.ry).distanceTo(
                            new Vector2(prevTarget.tile.rx, prevTarget.tile.ry),
                        );
                        if (dist <= w.range + 1.5 && !committedDamage.has(prevTarget.id)) {
                            committedDamage.set(prevTarget.id, 1);
                        }
                    }
                }
                for (const { unit, hostiles, localHostiles } of observations) {
                    const reaction = infection?.get(unit.id);
                    const previous = this.lastOrderGiven[unit.id];
                    if (ownField && previous?.orderType === OrderType.ForceAttack &&
                        !disguisedMirageIdSet.has(previous.targetId ?? -1) &&
                        (reaction?.orderType !== OrderType.ForceAttack || reaction.targetId !== previous.targetId)) {
                        // A cured or reassigned host is no longer a friendly attack target.
                        this.submitActionIfNew(actionBatcher, reaction ?? BatchableAction.noTarget(unit.id, OrderType.Stop), unit, tick);
                        continue;
                    }
                    if (brutal && isCrushableGroundGi(unit)) {
                        const crushers = localHostiles.filter(isObservedGroundCrusher);
                        for (const { id, tile: { rx, ry, z } } of crushers) {
                            (this.visibleCrusherTiles ??= new Map()).set(id, { rx, ry, z });
                        }
                        if (this.crushEgress.has(unit.id)) continue;
                        const deployed = Number(unit.stance) === StanceType.Deployed;
                        const canUndeploy = deployed && Number.isFinite(unit.rules.speed) && unit.rules.speed > 0 && !isFiringBurst(unit);
                        const sidestep = (canUndeploy || canSidestepCrusher(unit)) && crushers.length && previousCrushers &&
                            tick >= (this.maneuverUntil.get(unit.id) ?? 0)
                            ? getInfantryCrushEscapePoint(unit, crushers, previousCrushers, game.mapApi, context.player.name,
                                point => this.desolatorTactics.isSafeMove(unit, point)) : null;
                        if (sidestep) {
                            if (deployed && previousCrushers) {
                                // Targeted self-deploy is a single-unit toggle. A mixed DeploySelected group skips undeploys.
                                this.submitActionIfNew(actionBatcher, BatchableAction.toTargetId(unit.id, OrderType.Deploy, unit.id), unit, tick);
                                this.crushEgress.set(unit.id, { previousCrushers, until: tick + 2 * BRUTAL_UPDATE_INTERVAL_TICKS });
                            } else {
                                this.submitActionIfNew(actionBatcher, BatchableAction.toPoint(unit.id, OrderType.Move, sidestep), unit, tick);
                                this.maneuverUntil.set(unit.id, tick + 12);
                            }
                            continue;
                        }
                    }
                    // Aggressive Infantry-Swarm Crush: allow crushing during cooldown/PrepareToFire while preserving active FireUp/Firing!
                    const crush = brutal && !isMissileArtillery(unit) &&
                        ![AttackState.FireUp, AttackState.Firing].includes(unit.attackState as any)
                        ? getInfantryCrushPoint(unit, hostiles, game.mapApi, game) : null;
                    if (crush && tick >= (this.maneuverUntil.get(unit.id) ?? 0) && this.desolatorTactics.isSafeMove(unit, crush)) {
                        this.submitActionIfNew(actionBatcher, BatchableAction.toPoint(unit.id, OrderType.Move, crush), unit, tick);
                        this.maneuverUntil.set(unit.id, tick + 12);
                        continue;
                    }
                    const airEscape = brutal && this.protectAir && !unit.isFiring && ![AttackState.FireUp, AttackState.Firing].includes(unit.attackState as any)
                        && tick >= (this.maneuverUntil.get(unit.id) ?? 0) ? getAirEvasionPoint(unit, hostiles, targetPoint, game.mapApi, game) : null;
                    if (airEscape) {
                        this.submitActionIfNew(actionBatcher, BatchableAction.toPoint(unit.id, OrderType.Move, airEscape), unit, tick);
                        this.maneuverUntil.set(unit.id, tick + 12);
                        continue;
                    }
                    if (brutal && isFiringBurst(unit)) {
                        if (captureDefense?.deployedGiOnly && captureDefense.threats.length) {
                            this.handleCaptureThreat(context, unit, captureDefense, tick, true);
                        }
                        if (previous?.orderType === OrderType.Attack && previous.targetId !== undefined) {
                            const prevTarget = hostiles.find((h) => h.id === previous.targetId);
                            if (prevTarget) {
                                const prevWeapon = getCombatWeapon(unit, prevTarget, true, game);
                                if (prevWeapon?.damageKnown) {
                                    committedDamage.set(
                                        prevTarget.id,
                                        (committedDamage.get(prevTarget.id) ?? 0) + prevWeapon.damage,
                                    );
                                }
                            }
                        }
                        continue;
                    }
                    if (brutal) {
                        const deployment = this.desolatorTactics.decide(context, unit, hostiles, units, targetPoint);
                        if (deployment.handled) {
                            if (deployment.action) this.submitActionIfNew(actionBatcher, deployment.action, unit, tick);
                            continue;
                        }
                    }
                    if (brutal && tick < (this.maneuverUntil.get(unit.id) ?? 0)) continue;
                    const ownPoint = new Vector2(unit.tile.rx, unit.tile.ry);
                    if (brutal && !this.desolatorTactics.isSafeMove(unit, ownPoint)) {
                        const escape = this.desolatorTactics.getSafeWaypoint(unit, ownPoint, game);
                        if (escape && unit.canMove) {
                            this.submitActionIfNew(actionBatcher, BatchableAction.toPoint(unit.id, OrderType.Move, escape), unit, tick);
                            this.maneuverUntil.set(unit.id, tick + 12);
                            continue;
                        }
                    }
                    if (parasiteVolley?.shooters.has(unit.id)) {
                        this.submitActionIfNew(actionBatcher,
                            BatchableAction.toTargetId(unit.id, OrderType.Attack, parasiteVolley.target.id), unit, tick);
                        continue;
                    }
                    if (reaction) {
                        this.submitActionIfNew(actionBatcher, reaction, unit, tick);
                        continue;
                    }
                    // 1.006 Anti-Bridge-Collapse Micro (`严禁坦克群停在可炸断木桥/高架桥上对轰被一炮炸桥全军淹死；立刻退回岸上实陆凹弧反架桥口!`):
                    if (
                        brutal &&
                        unit.onBridge &&
                        unit.canMove &&
                        (unit.type as any) === ObjectType.Vehicle &&
                        game.mapApi?.getTile &&
                        localHostiles.some(
                            (h) =>
                                ["HTNK", "MTNK", "APOC", "V3", "GTGCAN", "TESLA", "ATESLA", "GGI", "DTRUCK"].includes(h.name) &&
                                ownPoint.distanceTo(new Vector2(h.tile.rx, h.tile.ry)) <= 8.5,
                        )
                    ) {
                        const homeBank = typeof this.defendArea === "object" && this.defendArea ? this.defendArea : ownPoint;
                        let bestShore: Vector2 | null = null;
                        let bestShoreScore = -Infinity;
                        for (let dx = -6; dx <= 6; dx++) {
                            for (let dy = -6; dy <= 6; dy++) {
                                const distStep = Math.hypot(dx, dy);
                                if (distStep < 2 || distStep > 6.5) continue;
                                const tx = unit.tile.rx + dx;
                                const ty = unit.tile.ry + dy;
                                const t = game.mapApi.getTile(tx, ty);
                                if (!t || game.mapApi.hasBridgeOnTile?.(t)) continue;
                                if (game.mapApi.isPassableTile && !game.mapApi.isPassableTile(t, unit.rules.speedType, false, false)) continue;
                                const cand = new Vector2(tx, ty);
                                const sc = -cand.distanceTo(homeBank) * 2 - distStep;
                                if (sc > bestShoreScore) {
                                    bestShoreScore = sc;
                                    bestShore = cand;
                                }
                            }
                        }
                        if (bestShore) {
                            this.submitActionIfNew(actionBatcher, BatchableAction.toPoint(unit.id, OrderType.Move, bestShore), unit, tick);
                            this.maneuverUntil.set(unit.id, tick + 18);
                            continue;
                        }
                    }
                    const retreat = brutal ? getTacticalRetreatPoint(unit, hostiles, game.mapApi,
                        point => this.desolatorTactics.isSafeMove(unit, point), game) : null;
                    if (retreat) {
                        this.submitActionIfNew(actionBatcher, BatchableAction.toPoint(unit.id, OrderType.Move, retreat), unit, tick);
                        this.maneuverUntil.set(unit.id, tick + 12);
                        if ((unit.hitPoints ?? Infinity) < (unit.maxHitPoints ?? 0) * 0.3) {
                            this.injuredReserveUntil.set(unit.id, tick + 90);
                        }
                        continue;
                    }
                    const holdingReserve = brutal && (unit.hitPoints ?? Infinity) < (unit.maxHitPoints ?? 0) * 0.3 &&
                        tick < (this.injuredReserveUntil.get(unit.id) ?? 0);
                    if (giInterception && giCoverDistance !== undefined && unit.name === "MTNK" && unit.canMove &&
                        unit.hitPoints >= unit.maxHitPoints * sp(game, context.player.name, 'assault.lateAdvantageMinHpFraction') &&
                        getDistanceBetweenUnits(unit, giInterception.target) < giCoverDistance - sp(game, context.player.name, 'assault.marchResume')) {
                        if (!unit.isIdle) this.submitActionIfNew(actionBatcher, BatchableAction.noTarget(unit.id, OrderType.Stop), unit, tick);
                        continue;
                    }
                    if (captureDefense && this.handleCaptureThreat(context, unit, captureDefense, tick)) continue;
                    if (pressure?.coreIds.has(unit.id) && !holdingReserve &&
                        (unit.attackState as any) !== AttackState.JustFired && !hasPressureArmorContact(game, unit, hostiles)) {
                        if (canShootPressureStructure(game, context.player.name, unit, pressure.target)) {
                            this.submitActionIfNew(actionBatcher, manageAttackMicro(unit, pressure.target), unit, tick);
                        } else {
                            this.submitMovement(context, unit, pressure.firingPoint, tick, false);
                        }
                        this.debugLastTarget = `Press ${pressure.target.id}`;
                        continue;
                    }
                    const availableTargets = holdingReserve ? hostiles.filter(target => {
                        const weapon = getCombatWeapon(unit, target, true, game);
                        const distance = ownPoint.distanceTo(new Vector2(target.tile.rx, target.tile.ry));
                        return weapon && distance <= weapon.range && distance >= (weapon.weapon.minRange ?? 0);
                    }) : brutal && this.protectAir ? hostiles.filter(target => isAirAttackApproachSafe(unit, target, hostiles, game)) : hostiles;
                    // Filter null weights before maxBy: it returns an element even when all weights are null.
                    const prevReloadTarget =
                        brutal &&
                        CORE_TANK_NAMES.has(unit.name) &&
                        (unit.primaryWeapon?.cooldownTicks ?? 0) > 15 &&
                        previous?.orderType === OrderType.Attack &&
                        previous.targetId !== undefined
                            ? availableTargets.find((t) => {
                                  if (t.id !== previous.targetId) return false;
                                  const w = getCombatWeapon(unit, t, true, game);
                                  return !!w && ownPoint.distanceTo(new Vector2(t.tile.rx, t.tile.ry)) <= w.range + 1.0;
                              })
                            : undefined;
                    const bestUnit = prevReloadTarget
                        ? prevReloadTarget
                        : brutal
                          ? chooseTacticalTarget(unit, availableTargets, committedDamage, this.lastOrderGiven[unit.id]?.targetId, game)
                          : maxBy(hostiles.filter(target => getAttackWeight(unit, target) !== null), target => getAttackWeight(unit, target));

                    // 1.006 Disguised Mirage Tank `OrderType.ForceAttack` (`AI规则 §1.2 #1 & §5.3`):
                    if (
                        brutal &&
                        disguisedMirages.length > 0 &&
                        !isMissileArtillery(unit) &&
                        unit.primaryWeapon?.projectileRules?.isAntiGround
                    ) {
                        const wRange = unit.primaryWeapon.maxRange ?? 5;
                        const wDmg = Math.max(40, (unit.primaryWeapon.rules?.damage ?? 65) * (unit.primaryWeapon.rules?.burst ?? 1));
                        const nearMirage = disguisedMirages
                            .filter((m) => {
                                const dm = ownPoint.distanceTo(m.pos);
                                if (dm > wRange + 4.5) return false;
                                if ((committedDamage.get(m.id) ?? 0) >= 210) return false;
                                if (!bestUnit) return true;
                                const dBest = ownPoint.distanceTo(new Vector2(bestUnit.tile.rx, bestUnit.tile.ry));
                                return dm + 1.5 < dBest;
                            })
                            .sort((a, b) => ownPoint.distanceTo(a.pos) - ownPoint.distanceTo(b.pos) || a.id - b.id)[0];

                        if (nearMirage) {
                            this.submitActionIfNew(
                                actionBatcher,
                                BatchableAction.toTargetId(unit.id, OrderType.ForceAttack, nearMirage.id),
                                unit,
                                tick,
                            );
                            if (ownPoint.distanceTo(nearMirage.pos) <= wRange + 2.5) {
                                committedDamage.set(nearMirage.id, (committedDamage.get(nearMirage.id) ?? 0) + wDmg);
                            }
                            this.debugLastTarget = `MirageForce #${nearMirage.id}`;
                            continue;
                        }
                    }

                    if (bestUnit) {
                        const weapon = getCombatWeapon(unit, bestUnit, brutal, game);
                        const targetLocation = new Vector2(bestUnit.tile.rx, bestUnit.tile.ry);
                        const distToBest = ownPoint.distanceTo(targetLocation);
                        if (brutal && weapon && distToBest > weapon.range &&
                            !this.desolatorTactics.isSafeMove(unit, targetLocation)) {
                            this.submitMovement(context, unit, targetLocation, tick);
                            continue;
                        }

                        // Isolated French Grand Cannon `0–3` Minimum-Range Blind-Spot Dive (`AI规则 §4.4 & §5.5`):
                        if (
                            brutal &&
                            bestUnit.name === "GTGCAN" &&
                            ["MTNK", "HTNK", "APOC"].includes(unit.name) &&
                            distToBest >= 3.0 &&
                            distToBest <= 8.5 &&
                            tick >= (this.maneuverUntil.get(unit.id) ?? 0)
                        ) {
                            const hasInterlockingCannon = hostiles.some(
                                (other) =>
                                    other.id !== bestUnit.id &&
                                    other.name === "GTGCAN" &&
                                    new Vector2(other.tile.rx, other.tile.ry).distanceTo(targetLocation) <= 15,
                            );
                            if (!hasInterlockingCannon) {
                                const diveSlot = this.computeGrandCannonBlindSpotTile(game, unit, ownPoint, targetLocation);
                                if (diveSlot) {
                                    this.submitActionIfNew(actionBatcher, BatchableAction.toPoint(unit.id, OrderType.Move, diveSlot), unit, tick);
                                    this.maneuverUntil.set(unit.id, tick + 18);
                                    continue;
                                }
                            }
                        }

                        // Tank-Behind-Bunker Body-Block Formation (`被进攻时地堡在前面格挡吸伤害，坦克站在地堡后面安全输出!`):
                        if (
                            brutal &&
                            weapon &&
                            ownShieldBunkers.length > 0 &&
                            (bestUnit.type as any) === ObjectType.Vehicle &&
                            CORE_TANK_NAMES.has(unit.name) &&
                            tick >= (this.maneuverUntil.get(unit.id) ?? 0)
                        ) {
                            const shieldSlot = this.computeBehindBunkerShieldSlot(
                                game,
                                unit,
                                units.filter((u) => CORE_TANK_NAMES.has(u.name)),
                                ownShieldBunkers,
                                targetLocation,
                                weapon.range,
                            );
                            if (shieldSlot && ownPoint.distanceTo(shieldSlot) > 1.2) {
                                const cooldown = weapon.weapon?.cooldownTicks ?? 0;
                                const enemyAtBunker = distToBest < 4.0;
                                const canStepBehind =
                                    !enemyAtBunker &&
                                    (distToBest > weapon.range ||
                                        (cooldown >= 22 && distToBest < shieldSlot.distanceTo(targetLocation) - 1.5));
                                if (canStepBehind) {
                                    this.submitActionIfNew(actionBatcher, BatchableAction.toPoint(unit.id, OrderType.Move, shieldSlot), unit, tick);
                                    this.maneuverUntil.set(unit.id, tick + 10);
                                    continue;
                                }
                            }
                        }

                        // Keep tracking a fast Terror Drone until it jumps out of the world.
                        if (bestUnit.name !== "DRON" && spreadCenter && weapon && spreaders.includes(unit) &&
                            distToBest > weapon.range + 0.5 &&
                            tick >= (this.maneuverUntil.get(unit.id) ?? 0)) {
                            const slot = this.spreadSlot(game, unit, spreaders, spreadCenter, targetLocation, weapon.range, weapon.weapon.minRange ?? 0);
                            if (slot && ownPoint.distanceTo(slot) > 1.5) {
                                this.submitMovement(context, unit, slot, tick);
                                continue;
                            }
                        }
                        const action = manageAttackMicro(unit, bestUnit);
                        this.submitActionIfNew(actionBatcher, action, unit, tick);
                        if (brutal && action.orderType === OrderType.Attack && weapon?.damageKnown &&
                            (weapon.weapon?.cooldownTicks ?? 0) <= 12 &&
                            distToBest <= weapon.range + 1.0) {
                            committedDamage.set(bestUnit.id, (committedDamage.get(bestUnit.id) ?? 0) + weapon.damage);
                        }
                        this.debugLastTarget = `Unit ${bestUnit.id.toString()}`;
                    } else {
                        const mobileAntiAir = unit.name === "HTK" || unit.name === "FV";
                        if (brutal && (isMissileArtillery(unit) || (mobileAntiAir && units.some(other => CORE_TANK_NAMES.has(other.name))))) {
                            this.followTankEscort(context, unit, units, targetPoint, tick, mobileAntiAir);
                        } else if (holdingReserve) {
                            const depots = game.getVisibleUnits(context.player.name, "self", rules =>
                                rules.name === "GADEPT" || rules.name === "NADEPT");
                            if (depots.length > 0 && (unit.type as any) === ObjectType.Vehicle && !unit.rules.harvester) {
                                this.submitActionIfNew(actionBatcher, BatchableAction.toTargetId(unit.id, OrderType.Dock, depots[0]), unit, tick);
                            } else if (!unit.isIdle) {
                                this.submitActionIfNew(actionBatcher, BatchableAction.noTarget(unit.id, OrderType.Stop), unit, tick);
                            }
                        } else if (brutal && this.protectAir && antiAirThreats(unit, hostiles, game).length) {
                            const waypoint = getAirTransitWaypoint(unit, targetPoint, hostiles, game.mapApi, game);
                            if (waypoint) this.submitActionIfNew(actionBatcher, BatchableAction.toPoint(unit.id, OrderType.Move, waypoint), unit, tick);
                            else if (!unit.isIdle) this.submitActionIfNew(actionBatcher, BatchableAction.noTarget(unit.id, OrderType.Stop), unit, tick);
                        } else if (marchMedian !== undefined && unit.zone !== ZoneType.Air &&
                            marchDistance(unit) > sp(game, context.player.name, 'assault.marchArrive') &&
                            (marchDistance(unit) < marchMedian - (this.marchHolding.has(unit.id) ? sp(game, context.player.name, 'assault.marchResume') : sp(game, context.player.name, 'assault.marchLead')) ||
                                (marchConvoyFront !== undefined && marchDistance(unit) < marchConvoyFront - (this.marchHolding.has(unit.id) ? sp(game, context.player.name, 'assault.marchResume') : sp(game, context.player.name, 'assault.marchLead'))))) {
                            this.marchHolding.add(unit.id);
                            if (!unit.isIdle) this.submitActionIfNew(actionBatcher, BatchableAction.noTarget(unit.id, OrderType.Stop), unit, tick);
                        } else {
                            this.marchHolding.delete(unit.id);
                            let stageCenter = targetPoint;
                            if (brutal && hostiles.length === 0 && this.defendArea) {
                                const key = `${targetPoint.x},${targetPoint.y}`;
                                if (!this.cachedStageAnchor || this.cachedStageAnchor.baseKey !== key || tick - this.cachedStageAnchor.tick >= 45) {
                                    this.cachedStageAnchor = {
                                        tick,
                                        baseKey: key,
                                        anchor: selectTerrainAdvantageStagingPoint(game, playerData, targetPoint),
                                    };
                                }
                                stageCenter = this.cachedStageAnchor.anchor;
                            }
                            const rallySlot = brutal && hostiles.length === 0 && this.defendArea && spreaders.includes(unit)
                                ? this.rallyFormationSlot(game, playerData, unit, spreaders, stageCenter)
                                : null;
                            this.submitMovement(context, unit, rallySlot ?? stageCenter, tick);
                        }
                        this.debugLastTarget = `@${targetPoint.x},${targetPoint.y}`;
                    }
                }
            }
        }
        return noop();
    }

    private continueCrushEgress(context: MissionContext, mission: Mission<any>, tick: number): void {
        const { game, player, matchAwareness } = context;
        const members = mission.getUnitIds();
        for (const [id, egress] of this.crushEgress) {
            const unit = game.getUnitData(id);
            if (!unit || unit.owner !== player.name || !members.includes(id) || !isCrushableGroundGi(unit)) {
                this.crushEgress.delete(id);
                continue;
            }
            const origin = new Vector2(unit.tile.rx, unit.tile.ry);
            if (tick >= egress.until || (egress.destination?.equals(origin) && unit.isIdle)) {
                this.crushEgress.delete(id);
                this.maneuverUntil.set(id, tick + BRUTAL_UPDATE_INTERVAL_TICKS);
                continue;
            }
            if (egress.destination || !canSidestepCrusher(unit)) continue;
            const crushers = matchAwareness.getHostilesNearPoint(origin.x, origin.y, ATTACK_SCAN_AREA)
                .map(({ unitId }) => game.getUnitData(unitId)).filter((enemy): enemy is UnitData => !!enemy && isObservedGroundCrusher(enemy));
            const destination = getInfantryCrushEscapePoint(unit, crushers, egress.previousCrushers, game.mapApi, player.name,
                point => this.desolatorTactics.isSafeMove(unit, point));
            if (!destination) {
                this.crushEgress.delete(id);
                continue;
            }

            // A grouped Move can spread infantry off the proved tile, so dispatch this one step alone.
            const singleMove = new ActionBatcher();
            this.submitActionIfNew(singleMove, BatchableAction.toPoint(id, OrderType.Move, destination), unit, tick);
            singleMove.resolve(player.actions, game.mapApi);
            egress.destination = destination;
            egress.until = tick + Math.ceil(origin.distanceTo(destination) * Coords.LEPTONS_PER_TILE / unit.rules.speed) + 2 * BRUTAL_UPDATE_INTERVAL_TICKS;
        }
    }

    private handleCaptureThreat(context: MissionContext, defender: UnitData, defense: CaptureDefense, tick: number,
        coolingShotOnly = false): boolean {
        if ((defender.name !== "E1" && defender.name !== "E2") || defender.owner !== context.player.name ||
            !isObservedLivingUnit(defender)) return false;
        const { game, player, actionBatcher } = context;
        const elevation = defender.tile.z + defender.tileElevation;
        const canRespond = defender.ammo !== 0 && (!defense.deployedGiOnly ||
            (defender.name === "E1" && Number(defender.stance) === StanceType.Deployed));
        const target = canRespond ? defense.threats.find(engineer => {
            if (defender.zone !== engineer.zone || !!defender.onBridge !== !!engineer.onBridge ||
                elevation !== engineer.tile.z + engineer.tileElevation) return false;
            const shot = getCombatWeapon(defender, engineer, true, game);
            if (!shot) return false;
            // A deployed GI can aim at the engineer while its previous single shot cools down.
            // A first aim, burst in progress, or zero/unknown cooldown stays uninterrupted.
            if (coolingShotOnly && (defender.isFiring !== false || Number(defender.attackState) !== AttackState.PrepareToFire ||
                !(shot.weapon.cooldownTicks > 0) || (shot.weapon.rules.burst ?? 1) !== 1)) return false;
            const distance = shot.weapon.rules.cellRangefinding ? getDistanceBetweenUnits(defender, engineer) :
                defender.worldPosition.distanceTo(engineer.worldPosition) / Coords.LEPTONS_PER_TILE;
            if (distance < (shot.weapon.minRange ?? 0) || distance > shot.range) return false;
            const lineOfSight = new LosHelper({
                getByMapCoords(x, y) {
                    const tile = game.mapApi.getTile(x, y);
                    return tile && game.mapApi.isVisibleTile(tile, player.name, defender.tileElevation) ? tile : undefined;
                },
            }, { getBridgeOnTile: () => undefined });
            return lineOfSight.hasLineOfSight({ ...defender.tile, z: elevation }, engineer.tile,
                { ...shot.weapon, warhead: { rules: shot.weapon.warheadRules } });
        }) : undefined;
        if (target) {
            this.submitActionIfNew(actionBatcher, BatchableAction.toTargetId(defender.id, OrderType.Attack, target.id), defender, tick);
            this.captureTargetIds.set(defender.id, target.id);
            return true;
        }
        if (coolingShotOnly) return false;
        const previousTarget = this.captureTargetIds.get(defender.id);
        if (previousTarget === undefined) return false;
        this.captureTargetIds.delete(defender.id);
        const order = this.lastOrderGiven[defender.id];
        if (defender.isIdle || order?.orderType !== OrderType.Attack || order.targetId !== previousTarget) return false;
        // An ordinary Attack can start moving when its target leaves weapon range.
        this.submitActionIfNew(actionBatcher, BatchableAction.noTarget(defender.id, OrderType.Stop), defender, tick);
        return true;
    }

    private getGiSupportDistance(context: MissionContext, units: UnitData[], target: UnitData, enemies: UnitData[]): number | undefined {
        const { game, player } = context;
        const distance = (unit: UnitData) => getDistanceBetweenUnits(unit, target);
        const tanks = units.filter(unit => unit.name === "MTNK" && isObservedLivingUnit(unit));
        const lead = minBy(tanks, distance);
        if (!lead) return undefined;
        const localLimit = distance(lead) + sp(game, player.name, 'assault.marchArrive');
        const giDistances = units.filter(gi => gi.name === "E1" && isObservedLivingUnit(gi) && gi.canMove && gi.velocity &&
            gi.zone === ZoneType.Ground && gi.tile.z === lead.tile.z && Boolean(gi.onBridge) === Boolean(lead.onBridge) &&
            distance(gi) <= localLimit &&
            // Horizontal world velocity uses x/z, in the same directions as map rx/ry.
            gi.velocity.x * (target.tile.rx - gi.tile.rx) + gi.velocity.z * (target.tile.ry - gi.tile.ry) > 0)
            .map(distance).sort((a, b) => a - b);
        if (giDistances.length < 2) return undefined;
        const hostiles = enemies.filter(enemy => !isOwnedByNeutral(enemy));
        if (tanks.some(tank => hasTankContact(tank, hostiles, game) || hostiles.some(enemy => isInWeaponRange(enemy, tank, game)))) {
            return undefined;
        }
        return giDistances[Math.floor(giDistances.length / 2)];
    }

    /** A firing position at weapon range from the target, with the outer wings curving forward. */
    private spreadSlot(game: GameApi, unit: UnitData, spreaders: UnitData[], center: Vector2, target: Vector2, range: number, minRange = 0): Vector2 | null {
        const approach = target.clone().sub(center);
        if (approach.length() < 1 || range <= 0 || minRange > range) return null;
        approach.multiplyScalar(1 / approach.length());
        const lateral = (other: UnitData) => (other.tile.rx - center.x) * -approach.y + (other.tile.ry - center.y) * approach.x;
        const own = lateral(unit);
        const rank = spreaders.filter(other => lateral(other) < own || (lateral(other) === own && other.id < unit.id)).length;
        const halfCount = (spreaders.length - 1) / 2;
        const spacing = sp(game, unit.owner, 'assault.spreadSpacing');
        const cap = sp(game, unit.owner, 'assault.spreadMaxOffset');
        const offset = Math.max(-cap, Math.min(cap, (rank - halfCount) * spacing));
        const flatDepth = Math.max(Math.min(1, range), range - 1);
        const wingDepth = Math.abs(offset) > 4
            ? Math.min(flatDepth, GameMath.sqrt(Math.max(2.25, range * range - offset * offset * 0.65)))
            : flatDepth;
        const depth = Math.max(minRange, wingDepth);
        const halfWidth = Math.min(cap, halfCount * spacing);
        const reachableWidth = GameMath.sqrt(Math.max(0, range * range - depth * depth));
        // Keep the line and its lateral rank while fitting all positions inside weapon range.
        const spread = halfWidth > reachableWidth ? offset * reachableWidth / halfWidth : offset;
        const preferred = new Vector2(target.x - approach.x * depth - approach.y * spread,
            target.y - approach.y * depth + approach.x * spread);
        const { mapApi } = game;
        if (unit.onBridge) return null;
        const onBridge = false;
        const xs = [...new Set([Math.floor(preferred.x), Math.ceil(preferred.x)])];
        const ys = [...new Set([Math.floor(preferred.y), Math.ceil(preferred.y)])];
        const slots = xs.flatMap(x => ys.map(y => new Vector2(x, y)))
            .sort((a, b) => a.distanceToSquared(preferred) - b.distanceToSquared(preferred) || a.x - b.x || a.y - b.y);
        for (const slot of slots) {
            const distance = slot.distanceToSquared(target);
            if (distance > range * range || distance < minRange * minRange) continue;
            const tile = mapApi.getTile(slot.x, slot.y);
            if (!tile || (mapApi.isVisibleTile && !mapApi.isVisibleTile(tile, unit.owner))) continue;
            if (tile.z !== unit.tile.z || !mapApi.isPassableTile(tile, unit.rules.speedType, onBridge, false)) continue;
            if (mapApi.findPath) {
                const path = mapApi.findPath(unit.rules.speedType, { tile: unit.tile, onBridge }, { tile, onBridge }, {
                    maxExpandedNodes: 128, bestEffort: false,
                    excludeNodes: node => !!mapApi.isVisibleTile && !mapApi.isVisibleTile(node.tile, unit.owner),
                });
                if (!path.some(node => node.tile.rx === slot.x && node.tile.ry === slot.y && node.onBridge === onBridge)) continue;
            }
            return slot;
        }
        return null;
    }

    /**
     * Stable 2-row armored line formation when staging at rally (`defendArea`):
     * Uses a time-invariant axis (`target - startLocation`) and stable ID rank so tanks stand in a neat
     * wide formation without ever re-pathing or blocking harvesters!
     */
    private rallyFormationSlot(
        game: GameApi,
        playerData: PlayerData,
        unit: UnitData,
        spreaders: UnitData[],
        target: Vector2,
    ): Vector2 | null {
        const ownPt = new Vector2(unit.tile.rx, unit.tile.ry);
        if (ownPt.distanceTo(target) > 12) return null;

        const dir = playerData.startLocation ? target.clone().sub(playerData.startLocation) : new Vector2(1, 0);
        if (dir.length() < 0.5) dir.set(1, 0);
        else dir.multiplyScalar(1 / dir.length());

        const sorted = [...spreaders].sort((a, b) => a.id - b.id);
        const rank = sorted.findIndex((u) => u.id === unit.id);
        if (rank < 0) return null;

        const cols = Math.min(5, sorted.length);
        const col = rank % cols;
        const row = Math.floor(rank / cols);
        const colCentered = col - (cols - 1) / 2;

        const slot = new Vector2(
            Math.round(target.x - dir.x * (row * 2) - dir.y * (colCentered * 2)),
            Math.round(target.y - dir.y * (row * 2) + dir.x * (colCentered * 2)),
        );
        const tile = game.mapApi.getTile(slot.x, slot.y);
        if (!tile || !game.mapApi.isPassableTile(tile, unit.rules.speedType, false, false)) {
            return null;
        }
        if (ownPt.distanceTo(slot) <= 1.2) {
            return ownPt;
        }
        return slot;
    }

    private computeBehindBunkerShieldSlot(
        game: GameApi,
        unit: UnitData,
        tankPeers: UnitData[],
        bunkers: UnitData[],
        enemyTarget: Vector2,
        weaponRange: number,
    ): Vector2 | null {
        const ownPt = new Vector2(unit.tile.rx, unit.tile.ry);
        const shieldBunker = bunkers
            .filter((b) => {
                const bp = new Vector2(b.tile.rx, b.tile.ry);
                const dEnemy = bp.distanceTo(enemyTarget);
                const dOwn = bp.distanceTo(ownPt);
                return dEnemy >= 1.2 && dEnemy <= weaponRange - 1.2 && dOwn <= 7.5;
            })
            .sort(
                (a, b) =>
                    new Vector2(a.tile.rx, a.tile.ry).distanceTo(enemyTarget) -
                        new Vector2(b.tile.rx, b.tile.ry).distanceTo(enemyTarget) || a.id - b.id,
            )[0];
        if (!shieldBunker) return null;

        const bp = new Vector2(shieldBunker.tile.rx, shieldBunker.tile.ry);
        const awayFromEnemy = bp.clone().sub(enemyTarget);
        const dBunkerEnemy = awayFromEnemy.length();
        if (dBunkerEnemy < 0.5) return null;
        awayFromEnemy.multiplyScalar(1 / dBunkerEnemy);

        const maxBehind = Math.max(1.2, Math.min(2.4, weaponRange - 0.25 - dBunkerEnemy));
        const nearTanks = tankPeers
            .filter((u) => new Vector2(u.tile.rx, u.tile.ry).distanceTo(bp) <= 8)
            .sort((a, b) => a.id - b.id);
        const rank = Math.max(0, nearTanks.findIndex((u) => u.id === unit.id));
        const lateral = (rank - (nearTanks.length - 1) / 2) * 1.8;

        const slot = new Vector2(
            Math.round(bp.x + awayFromEnemy.x * maxBehind - awayFromEnemy.y * lateral),
            Math.round(bp.y + awayFromEnemy.y * maxBehind + awayFromEnemy.x * lateral),
        );
        if (slot.distanceTo(enemyTarget) > weaponRange) return null;
        const tile = game.mapApi.getTile(slot.x, slot.y);
        if (!tile || tile.z !== unit.tile.z || !game.mapApi.isPassableTile(tile, unit.rules.speedType, false, false)) {
            return null;
        }
        return slot;
    }

    private computeGrandCannonBlindSpotTile(
        game: GameApi,
        unit: UnitData,
        ownPoint: Vector2,
        cannonPos: Vector2,
    ): Vector2 | null {
        const dir = ownPoint.clone().sub(cannonPos);
        if (dir.length() < 0.5) dir.set(1, 0);
        else dir.multiplyScalar(1 / dir.length());
        for (const r of [1.8, 2.2]) {
            for (const [vx, vy] of [[dir.x, dir.y], [-dir.y, dir.x], [dir.y, -dir.x]]) {
                const pt = new Vector2(Math.round(cannonPos.x + vx * r), Math.round(cannonPos.y + vy * r));
                if (pt.distanceTo(cannonPos) >= 2.9 || pt.distanceTo(cannonPos) < 1.2) continue;
                const tile = game.mapApi.getTile(pt.x, pt.y);
                if (tile && tile.z === unit.tile.z && game.mapApi.isPassableTile(tile, unit.rules.speedType, false, false)) {
                    return pt;
                }
            }
        }
        return null;
    }

    private followTankEscort(context: MissionContext, unit: UnitData, units: UnitData[], target: Vector2, tick: number, preferCoreTanks: boolean) {
        const origin = new Vector2(unit.tile.rx, unit.tile.ry);
        const eligible = units.filter(other => other.id !== unit.id && (other.type as any) === ObjectType.Vehicle &&
            !isMissileArtillery(other) && other.zone !== ZoneType.Air && other.primaryWeapon && !other.rules.harvester);
        // Keep mobile AA with the armor instead of letting nearby AA vehicles escort each other.
        const coreTanks = preferCoreTanks ? eligible.filter(other => CORE_TANK_NAMES.has(other.name)) : [];
        const escort = (coreTanks.length ? coreTanks : eligible).sort((a, b) =>
            origin.distanceTo(new Vector2(a.tile.rx, a.tile.ry)) -
            origin.distanceTo(new Vector2(b.tile.rx, b.tile.ry)) || a.id - b.id)[0];
        if (escort) {
            const escortPoint = new Vector2(escort.tile.rx, escort.tile.ry);
            const away = escortPoint.clone().sub(target);
            if (away.length() > 0) away.multiplyScalar(3 / away.length());
            const rear = escortPoint.clone().add(away);
            rear.set(Math.round(rear.x), Math.round(rear.y));
            if (origin.distanceTo(rear) > 2) {
                this.submitMovement(context, unit, rear, tick, false);
                return;
            }
        }
        if (!unit.isIdle) this.submitActionIfNew(context.actionBatcher, BatchableAction.noTarget(unit.id, OrderType.Stop), unit, tick);
    }

    private submitMovement(context: MissionContext, unit: UnitData, destination: Vector2, tick: number, attackMove = true) {
        if (context.difficulty === "brutal") {
            const safePoint = this.desolatorTactics.getSafeWaypoint(unit, destination, context.game);
            if (!safePoint) {
                if (!unit.isIdle) this.submitActionIfNew(context.actionBatcher, BatchableAction.noTarget(unit.id, OrderType.Stop), unit, tick);
                return;
            }
            if (!safePoint.equals(destination)) {
                this.submitActionIfNew(context.actionBatcher, BatchableAction.toPoint(unit.id, OrderType.Move, safePoint), unit, tick);
                this.maneuverUntil.set(unit.id, tick + 12);
                return;
            }
        }
        this.submitActionIfNew(context.actionBatcher, attackMove ? manageMoveMicro(unit, destination) :
            BatchableAction.toPoint(unit.id, OrderType.Move, destination), unit, tick);
    }

    /**
     * Sends an action to the actionBatcher if and only if the action is different from the last action we submitted to it.
     * Prevents spamming redundant orders, which affects performance and can also cause the unit to sit around doing nothing.
     */
    private submitActionIfNew(actionBatcher: ActionBatcher, action: BatchableAction, unit: UnitData, tick: number) {
        const lastAction = this.lastOrderGiven[action.unitId];
        // An idle unit may have lost an order to a blocked path; retry slowly, without resetting active attacks.
        if (!lastAction || !lastAction.isSameAs(action) ||
            (unit.isIdle && tick >= (this.lastOrderTick.get(unit.id) ?? 0) + 30)) {
            actionBatcher.push(action);
            this.lastOrderGiven[action.unitId] = action;
            this.lastOrderTick.set(action.unitId, tick);
        }
    }
}
