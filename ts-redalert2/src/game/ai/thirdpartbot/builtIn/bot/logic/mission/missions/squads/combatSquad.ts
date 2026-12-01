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
    UnitData,
    Vector2,
    ZoneType,
} from "../../../../../game-api";
import { MatchAwareness } from "../../../awareness";
import { getAttackWeight, manageAttackMicro, manageMoveMicro } from "./common";
import { DebugLogger, isOwnedByNeutral, maxBy, minBy } from "../../../common/utils";
import { ActionBatcher, BatchableAction } from "../../actionBatcher";
import { Squad } from "./squad";
import { Mission, MissionAction, grabCombatants, noop } from "../../mission";
import { MissionContext } from "../../../common/context";
import { chooseTacticalTarget, getCombatWeapon, getTacticalRetreatPoint, isFiringBurst, isMissileArtillery } from "./tacticalTargeting";
import { DesolatorTactics } from "./desolatorTactics";
import { getInfantryCrushPoint } from "./infantryCrushing";
import { antiAirThreats, getAirEvasionPoint, getAirTransitWaypoint, isAirAttackApproachSafe } from "./airSafety";
import { selectTerrainAdvantageStagingPoint } from "../../../common/utilityEngine";

const TARGET_UPDATE_INTERVAL_TICKS = 10;

// Units must be in a certain radius of the center of mass before attacking.
// This scales for number of units in the squad though.
const MIN_GATHER_RADIUS = 5;

// If the radius expands beyond this amount then we should switch back to gathering mode.
const MAX_GATHER_RADIUS = 15;

const GATHER_RATIO = 10;

const ATTACK_SCAN_AREA = 15;

enum SquadState {
    Gathering,
    Attacking,
}

export class CombatSquad implements Squad {
    private lastCommand: number | null = null;
    private state = SquadState.Gathering;

    private debugLastTarget: string | undefined;

    private lastOrderGiven: { [unitId: number]: BatchableAction } = {};
    private lastOrderTick = new Map<number, number>();
    private maneuverUntil = new Map<number, number>();
    private injuredReserveUntil = new Map<number, number>();
    private marchHolding = new Set<number>();
    private desolatorTactics = new DesolatorTactics();
    private protectAir = true;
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

    public onAiUpdate(context: MissionContext, mission: Mission<any>, logger: DebugLogger): MissionAction {
        const { game, actionBatcher, matchAwareness } = context;
        const brutal = context.difficulty === "brutal";
        const tick = game.getCurrentTick();
        const playerData = game.getPlayerData(context.player.name);
        // Preparation is handled by the mission. Reinforcements must join the
        // battle without repeatedly pulling an established army back to its centroid.
        if (brutal) this.state = SquadState.Attacking;
        if (
            mission.getUnitIds().length > 0 &&
            (this.lastCommand === null || tick >= this.lastCommand + (brutal ? 6 : TARGET_UPDATE_INTERVAL_TICKS))
        ) {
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
                // F1 march cohesion: on the way to a distant objective the leading vanguard units wait for the vanguard body,
                // never freezing the front line for newly spawned reinforcements far back at base.
                const marchDistance = (unit: UnitData) => new Vector2(unit.tile.rx, unit.tile.ry).distanceTo(targetPoint);
                const groundMarchers = brutal && !this.defendArea && sp(game, context.player.name, 'assault.marchCohesion') === 1
                    ? units.filter(unit => unit.zone !== ZoneType.Air) : [];
                const minMarchDist = groundMarchers.length >= 3 ? Math.min(...groundMarchers.map(marchDistance)) : 0;
                const marchers = groundMarchers.filter(unit => marchDistance(unit) <= minMarchDist + 28);
                const marchMedian = marchers.length >= 3
                    ? marchers.map(marchDistance).sort((a, b) => a - b)[Math.floor(marchers.length / 2)] : undefined;
                // F2 engagement spread: ground vehicles close on their targets abreast instead of in a column.
                const spreaders = brutal && sp(game, context.player.name, 'assault.engageSpread') === 1
                    ? units.filter(unit => (unit.type as any) === ObjectType.Vehicle && unit.zone !== ZoneType.Air && !!unit.primaryWeapon && !isMissileArtillery(unit)) : [];
                const spreadCenter = spreaders.length >= 3 ? new Vector2(
                    spreaders.reduce((sum, unit) => sum + unit.tile.rx, 0) / spreaders.length,
                    spreaders.reduce((sum, unit) => sum + unit.tile.ry, 0) / spreaders.length) : undefined;
                for (const unit of brutal ? [...units].sort((a, b) => a.id - b.id) : units) {
                    // AttackMove may have acquired a target autonomously. The API does
                    // not expose it, so preserve the live firing sequence before retargeting.
                    // Each unit scans its own flank; a distant short-range leader must not blind artillery or AA.
                    const hostiles = brutal ? matchAwareness.getHostilesNearPoint(unit.tile.rx, unit.tile.ry,
                        Math.max(ATTACK_SCAN_AREA, unit.primaryWeapon?.maxRange ?? 0, unit.secondaryWeapon?.maxRange ?? 0))
                        .map(({ unitId }) => {
                            if (!unitDataCache.has(unitId)) unitDataCache.set(unitId, game.getUnitData(unitId));
                            return unitDataCache.get(unitId);
                        }).filter((target): target is UnitData => !!target && !isOwnedByNeutral(target) &&
                            (!this.defendArea || targetPoint.distanceTo(new Vector2(target.tile.rx, target.tile.ry)) <= this.radius ||
                             (new Vector2(unit.tile.rx, unit.tile.ry).distanceTo(new Vector2(target.tile.rx, target.tile.ry)) <= (unit.primaryWeapon?.maxRange ?? 5) + 1 &&
                              (!!target.rules.primary || !!target.rules.secondary || !!target.rules.isSelectableCombatant)))) : nearbyHostiles;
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
                    if (brutal && isFiringBurst(unit)) continue;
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
                        if (spreadCenter && weapon && spreaders.includes(unit) && ownPoint.distanceTo(targetLocation) > weapon.range + 0.5 &&
                            tick >= (this.maneuverUntil.get(unit.id) ?? 0)) {
                            const slot = this.spreadSlot(game, unit, spreaders, spreadCenter, targetLocation, weapon.range);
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
                        if (brutal && (isMissileArtillery(unit) || ((unit.name === "HTK" || unit.name === "FV") &&
                            units.some(other => ["HTNK", "MTNK", "APOC", "MGTK", "SREF"].includes(other.name))))) {
                            this.followTankEscort(context, unit, units, targetPoint, tick);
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

    /** A firing position at weapon range from the target, curving outer wings into a concave arc for large armies. */
    private spreadSlot(game: GameApi, unit: UnitData, spreaders: UnitData[], center: Vector2, target: Vector2, range: number): Vector2 | null {
        const approach = target.clone().sub(center);
        if (approach.length() < 1) return null;
        approach.multiplyScalar(1 / approach.length());
        const lateral = (other: UnitData) => (other.tile.rx - center.x) * -approach.y + (other.tile.ry - center.y) * approach.x;
        const own = lateral(unit);
        const rank = spreaders.filter(other => lateral(other) < own || (lateral(other) === own && other.id < unit.id)).length;
        const offset = Math.max(-sp(game, unit.owner, 'assault.spreadMaxOffset'), Math.min(sp(game, unit.owner, 'assault.spreadMaxOffset'),
            (rank - (spreaders.length - 1) / 2) * sp(game, unit.owner, 'assault.spreadSpacing')));
        const baseReach = Math.max(1, range - 1);
        // For outer flanks (|offset| > 4 in 6+ tank armies), curve wings forward onto the concave circle so every wing barrel stays in range!
        const reach = Math.abs(offset) > 4
            ? Math.max(1.5, GameMath.sqrt(Math.max(2.25, range * range - Math.min(range * range - 2.25, offset * offset * 0.65))))
            : baseReach;
        const slot = new Vector2(Math.round(target.x - approach.x * reach - approach.y * offset),
            Math.round(target.y - approach.y * reach + approach.x * offset));
        const tile = game.mapApi.getTile(slot.x, slot.y);
        return tile && tile.z === unit.tile.z && game.mapApi.isPassableTile(tile, unit.rules.speedType, false, false) ? slot : null;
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

    private followTankEscort(context: MissionContext, unit: UnitData, units: UnitData[], target: Vector2, tick: number) {
        const origin = new Vector2(unit.tile.rx, unit.tile.ry);
        const escort = units.filter(other => other.id !== unit.id && (other.type as any) === ObjectType.Vehicle &&
            !isMissileArtillery(other) && other.zone !== ZoneType.Air && other.primaryWeapon && !other.rules.harvester)
            .sort((a, b) => origin.distanceTo(new Vector2(a.tile.rx, a.tile.ry)) -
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
