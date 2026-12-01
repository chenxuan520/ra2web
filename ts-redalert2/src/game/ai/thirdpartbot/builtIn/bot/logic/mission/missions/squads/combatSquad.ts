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

const TARGET_UPDATE_INTERVAL_TICKS = 10;
const BRUTAL_UPDATE_INTERVAL_TICKS = 6;

// Units must be in a certain radius of the center of mass before attacking.
// This scales for number of units in the squad though.
const MIN_GATHER_RADIUS = 5;

// If the radius expands beyond this amount then we should switch back to gathering mode.
const MAX_GATHER_RADIUS = 15;

const GATHER_RATIO = 10;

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
                const marchMedian = marchers.length >= 3
                    ? marchers.map(marchDistance).sort((a, b) => a - b)[Math.floor(marchers.length / 2)] : undefined;
                const giCoverDistance = marchCohesion && giInterception
                    ? this.getGiSupportDistance(context, units, giInterception.target, giInterception.enemies) : undefined;
                const observations = (brutal ? [...units].sort((a, b) => a.id - b.id) : units).map(unit => {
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
                for (const { unit, hostiles, localHostiles } of observations) {
                    const reaction = infection?.get(unit.id);
                    const previous = this.lastOrderGiven[unit.id];
                    if (ownField && previous?.orderType === OrderType.ForceAttack &&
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
                    // AttackMove may have acquired a target autonomously. Preserve its live firing sequence before retargeting.
                    const crush = brutal && !unit.isFiring &&
                        ![AttackState.FireUp, AttackState.Firing].includes(unit.attackState as any)
                        ? getInfantryCrushPoint(unit, hostiles, game.mapApi, game) : null;
                    if (crush && tick >= (this.maneuverUntil.get(unit.id) ?? 0) && this.desolatorTactics.isSafeMove(unit, crush)) {
                        this.submitActionIfNew(actionBatcher, BatchableAction.toPoint(unit.id, OrderType.Move, crush), unit, tick);
                        this.maneuverUntil.set(unit.id, tick + 36);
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
                    const bestUnit = brutal
                        ? chooseTacticalTarget(unit, availableTargets, committedDamage, this.lastOrderGiven[unit.id]?.targetId, game)
                        : maxBy(hostiles.filter(target => getAttackWeight(unit, target) !== null), target => getAttackWeight(unit, target));
                    if (bestUnit) {
                        const weapon = getCombatWeapon(unit, bestUnit, brutal, game);
                        const targetLocation = new Vector2(bestUnit.tile.rx, bestUnit.tile.ry);
                        if (brutal && weapon && ownPoint.distanceTo(targetLocation) > weapon.range &&
                            !this.desolatorTactics.isSafeMove(unit, targetLocation)) {
                            this.submitMovement(context, unit, targetLocation, tick);
                            continue;
                        }
                        // Keep tracking a fast Terror Drone until it jumps out of the world.
                        if (bestUnit.name !== "DRON" && spreadCenter && weapon && spreaders.includes(unit) &&
                            ownPoint.distanceTo(targetLocation) > weapon.range + 0.5 &&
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
                            new Vector2(unit.tile.rx, unit.tile.ry).distanceTo(new Vector2(bestUnit.tile.rx, bestUnit.tile.ry)) <= weapon.range) {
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
                            marchDistance(unit) < marchMedian - (this.marchHolding.has(unit.id) ? sp(game, context.player.name, 'assault.marchResume') : sp(game, context.player.name, 'assault.marchLead'))) {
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
        const onBridge = Boolean(unit.onBridge);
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
