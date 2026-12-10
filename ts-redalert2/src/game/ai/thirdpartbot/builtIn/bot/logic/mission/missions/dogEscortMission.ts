import { sp } from "../../../strategy/params";
import { isObservedLivingUnit } from "../../common/observedUnit";
import { GameApi, ObjectType, OrderType, QueueType, SpeedType, StanceType, Tile, UnitData, Vector2, ZoneType } from "../../../../game-api";
import { MissionContext } from "../../common/context";
import { DebugLogger } from "../../common/utils";
import { Mission, noop, requestUnits } from "../mission";
import { BatchableAction } from "../actionBatcher";
import type { FieldArmyMission } from "./fieldArmyMission";
import { DesolatorTactics } from "./squads/desolatorTactics";
import { getCombatWeapon, isFiringBurst } from "./squads/tacticalTargeting";

const pointOf = (unit: UnitData) => new Vector2(unit.tile.rx, unit.tile.ry);

/** Keep a small dog screen with the real field army, without commanding its tanks. */
export class DogEscortMission extends Mission {
    private safety = new DesolatorTactics();
    private lastCheck = -Infinity;
    private orders = new Map<number, { action: BatchableAction; tick: number }>();

    constructor(private army: Pick<FieldArmyMission, "getUnitsOfTypes" | "getAttackArea">,
        logger: DebugLogger, private escortEnabled = true, private hasPerimeterDog: (game: GameApi) => boolean = () => false) {
        super("dogEscort", logger);
    }

    getPriority() { return 25; }
    getGlobalDebugText() { return this.escortEnabled ? "rhino dog screen" : "dog screen control disabled"; }

    _onAiUpdate(context: MissionContext) {
        const { game, player, matchAwareness } = context;
        if (context.difficulty !== "brutal") return noop();
        const tick = game.getCurrentTick();
        const dogs = this.getUnitsOfTypes(game, "DOG", "ADOG").filter(unit => unit.hitPoints > 0 && !unit.isWarpedOut);
        const tanks = this.army.getUnitsOfTypes(game, "HTNK", "MTNK", "APOC", "MGTK").filter(unit => unit.hitPoints > 0 &&
            !unit.isWarpedOut && unit.zone !== ZoneType.Air).sort((a, b) => a.id - b.id);
        if (tick >= this.lastCheck + 12) {
            this.lastCheck = tick;
            this.safety.observe(context, dogs);
            const live = new Set(dogs.map(unit => unit.id));
            for (const id of this.orders.keys()) if (!live.has(id)) this.orders.delete(id);
            const hunt = sp(context.game, context.player.name, 'assault.dogHunt') === 1;
            const claimed = new Set<number>();
            const captureResponse = this.escortEnabled && dogs.length && !this.hasPerimeterDog(game)
                ? this.findCaptureResponse(context, dogs) : undefined;
            if (captureResponse) claimed.add(captureResponse.engineer.id);
            for (const [index, dog] of [...dogs].sort((a, b) => a.id - b.id).entries()) {
                if (isFiringBurst(dog)) continue;
                if (dog.id === captureResponse?.dog.id) {
                    this.submit(context, dog, BatchableAction.toTargetId(dog.id, OrderType.Attack, captureResponse.engineer.id));
                    continue;
                }
                const anchor = tanks.length ? tanks[index % tanks.length] : undefined;
                const goal = this.army.getAttackArea();
                // The ablation uses identical production and assignment with
                // ordinary attack-move instead of dog escort micro.
                if (!this.escortEnabled) {
                    this.submit(context, dog, BatchableAction.toPoint(dog.id, OrderType.AttackMove,
                        anchor ? goal : matchAwareness.getMainRallyPoint()));
                    continue;
                }
                const near = anchor ? game.getVisibleUnits(player.name, "enemy")
                    .map(id => game.getUnitData(id)).filter((enemy): enemy is UnitData => isObservedLivingUnit(enemy) &&
                        pointOf(enemy).distanceTo(pointOf(anchor)) <= 12) : [];
                const bite = anchor && near.filter(enemy => (enemy.type as any) === ObjectType.Infantry &&
                    pointOf(enemy).distanceTo(pointOf(dog)) <= (hunt ? sp(context.game, context.player.name, 'assault.dogBiteRange') : 1.75) &&
                    pointOf(enemy).distanceTo(pointOf(anchor)) <= (hunt ? sp(context.game, context.player.name, 'assault.dogLeash') : 4) && !claimed.has(enemy.id) &&
                    getCombatWeapon(dog, enemy, true, game) && this.safety.isSafeMove(dog, pointOf(enemy)))
                    .sort((a, b) => {
                        const threatValue = (inf: UnitData) => {
                            if (["DESO", "YURI", "TANY", "SNIPE"].includes(inf.name)) return 120;
                            if (["ENGINEER", "SENGINEER", "SPY", "IVAN", "TERROR", "CLEG"].includes(inf.name)) return 105;
                            if (inf.name === "GGI" || (inf.stance as any) === StanceType.Deployed) return 65;
                            return 25;
                        };
                        const scoreA = threatValue(a) - pointOf(a).distanceTo(pointOf(dog)) * 12;
                        const scoreB = threatValue(b) - pointOf(b).distanceTo(pointOf(dog)) * 12;
                        return scoreB - scoreA || a.id - b.id;
                    })[0];
                if (bite) {
                    if (hunt) claimed.add(bite.id);
                    this.submit(context, dog, BatchableAction.toTargetId(dog.id, OrderType.Attack, bite.id));
                    continue;
                }
                const destination = anchor ? dogEscortPoint(dog, anchor, near, goal, index,
                    point => {
                        const tile = game.mapApi.getTile(point.x, point.y);
                        return !!tile && game.mapApi.isVisibleTile(tile, player.name) &&
                            game.mapApi.isPassableTile(tile, dog.rules.speedType, !!dog.onBridge, true) &&
                            this.safety.isSafeMove(dog, point);
                    }, game) : matchAwareness.getMainRallyPoint();
                const safe = destination && this.safety.getSafeWaypoint(dog, destination, game);
                if (safe && pointOf(dog).distanceTo(safe) > 1) {
                    this.submit(context, dog, BatchableAction.toPoint(dog.id, OrderType.Move, safe));
                } else if (!dog.isIdle) this.submit(context, dog, BatchableAction.noTarget(dog.id, OrderType.Stop));
            }
        }
        // A dedicated small budget; leave the locked scout and all old infantry,
        // tank, miner and tech policies unchanged for this first experiment.
        const playerData = game.getPlayerData(player.name);
        const available = player.production.getAvailableObjects().find(rule => rule.name === "DOG" || rule.name === "ADOG");
        const miners = game.getVisibleUnits(player.name, "self", rule => rule.harvester).length;
        const totalDogs = game.getVisibleUnits(player.name, "self", rule => rule.name === "DOG" || rule.name === "ADOG").length;
        const huntBudget = sp(context.game, context.player.name, 'assault.dogHunt') === 1;
        const baseDesired = !tanks.length ? 0 : huntBudget
            ? Math.min(sp(context.game, context.player.name, 'assault.dogMax'), Math.max(1, Math.ceil(tanks.length * sp(context.game, context.player.name, 'assault.dogsPerTank'))))
            : Math.min(6, Math.max(1, Math.floor(tanks.length / 2)));
        const desired = huntBudget && tanks.length >= 9
            ? Math.max(baseDesired, Math.min(5, Math.floor(tanks.length / 3)))
            : baseDesired;
        const maxTotalDogs = huntBudget
            ? Math.max(sp(context.game, context.player.name, 'assault.dogMax') + 2, Math.min(6, 2 + Math.floor(tanks.length / 3)))
            : 8;
        const committed = player.production.getQueueData?.(QueueType.Infantry).items[0]?.rules.name === available?.name;
        return available && miners >= 1 && tanks.length >= 1 && dogs.length < desired && totalDogs < maxTotalDogs &&
            (committed || playerData.credits >= available.cost) ? requestUnits({ [available.name]: huntBudget ? 70 : 25 }) : noop();
    }

    private findCaptureResponse(context: MissionContext, dogs: UnitData[]) {
        const { game, player } = context;
        const { mapApi } = game;
        const visibleEngineers = game.getVisibleUnits(player.name, "enemy", rules => rules.engineer)
            .map(id => game.getUnitData(id)).filter((unit): unit is UnitData =>
                isObservedLivingUnit(unit) && unit.zone === ZoneType.Ground && !unit.onBridge);
        if (!visibleEngineers.length) return undefined;
        const anchors = game.getVisibleUnits(player.name, "self", rules =>
            rules.capturable && (rules.constructionYard || rules.weaponsFactory))
            .map(id => game.getUnitData(id)).filter(isObservedLivingUnit);
        const radius = sp(game, player.name, 'defense.directBaseAssaultRadius');
        const threats = visibleEngineers.map(engineer => {
            const point = pointOf(engineer);
            const nearbyAnchors = anchors.filter(anchor => pointOf(anchor).distanceTo(point) <= radius);
            return { engineer, point, nearbyAnchors, nearYard: nearbyAnchors.some(anchor => anchor.rules.constructionYard) };
        });
        const chaseLimit = sp(game, player.name, 'pressure.armyHomeThreatRadius');
        const candidates = dogs.filter(dog => dog.canMove).flatMap(dog => {
            const origin = pointOf(dog);
            return threats.filter(threat => threat.nearYard ||
                threat.nearbyAnchors.some(anchor => pointOf(anchor).distanceTo(origin) <= radius))
                .map(({ engineer, point, nearYard }) => ({ dog, engineer, nearYard, distance: origin.distanceTo(point) }));
        }).filter(({ distance }) => distance <= chaseLimit)
            .sort((a, b) => Number(b.nearYard) - Number(a.nearYard) ||
                a.distance - b.distance || a.dog.id - b.dog.id || a.engineer.id - b.engineer.id);
        return candidates.find(({ dog, engineer, distance }) => {
            if (isFiringBurst(dog)) {
                const order = this.orders.get(dog.id)?.action;
                return order?.orderType === OrderType.Attack && order.targetId === engineer.id;
            }
            const weapon = getCombatWeapon(dog, engineer, true, game);
            if (!weapon || !this.safety.isSafeMove(dog, pointOf(engineer))) return false;
            if (distance <= weapon.range) return true;
            if (!mapApi.findPath) return false;
            const visibleSafe = ({ tile }: { tile: Tile }) =>
                mapApi.isVisibleTile(tile, player.name) && this.safety.isSafeMove(dog, new Vector2(tile.rx, tile.ry));
            const path = mapApi.findPath(dog.rules.speedType ?? SpeedType.Foot, { tile: dog.tile, onBridge: !!dog.onBridge },
                { tile: engineer.tile, onBridge: !!engineer.onBridge },
                { bestEffort: false, maxExpandedNodes: 256, excludeNodes: (node: { tile: Tile }) => !visibleSafe(node) });
            return path.some(({ tile, onBridge }) => tile.rx === engineer.tile.rx && tile.ry === engineer.tile.ry &&
                onBridge === !!engineer.onBridge) && path.every(visibleSafe);
        });
    }

    private submit(context: MissionContext, unit: UnitData, action: BatchableAction) {
        const previous = this.orders.get(unit.id);
        const tick = context.game.getCurrentTick();
        if (!previous || !previous.action.isSameAs(action) || (unit.isIdle && tick >= previous.tick + 45)) {
            context.actionBatcher.push(action);
            this.orders.set(unit.id, { action, tick });
        }
    }
}

/** Short, legal screen positions, with a rear fallback against crush/anti-infantry. */
export function dogEscortPoint(dog: UnitData, tank: UnitData, enemies: UnitData[], goal: Vector2,
    index: number, safe: (point: Vector2) => boolean, game?: GameApi): Vector2 | null {
    const origin = pointOf(tank);
    const threat = enemies.filter(enemy => enemy.zone !== ZoneType.Air &&
        ((enemy.type as any) === ObjectType.Vehicle || (enemy.type as any) === ObjectType.Building) &&
        getCombatWeapon(enemy, tank, true, game))
        .sort((a, b) => pointOf(a).distanceTo(origin) - pointOf(b).distanceTo(origin) || a.id - b.id)[0];
    const forward = (threat ? pointOf(threat) : goal.clone()).sub(origin);
    if (forward.length() < 0.1) forward.set(1, 0);
    forward.multiplyScalar(1 / forward.length());
    const exposed = enemies.some(enemy => {
        const weapon = getCombatWeapon(enemy, dog, true, game);
        const dist = pointOf(enemy).distanceTo(origin);
        return (enemy.rules.crusher && dist < 3) ||
            (!!weapon && ((enemy.type as any) === ObjectType.Infantry || enemy.rules.harvester) &&
                dist <= weapon.range + 2) ||
            (!!weapon && ((enemy.type as any) === ObjectType.Vehicle || (enemy.type as any) === ObjectType.Building) &&
                dist <= Math.max(9.5, weapon.range + 2.5));
    });
    const side = index % 2 ? 1 : -1;
    for (const [ahead, lateral] of exposed ? [[-2, side], [-3, side * 2], [-1, -side]] :
        [[1, side], [1, -side], [0, side * 2], [-1, side]]) {
        const point = new Vector2(Math.round(origin.x + forward.x * ahead - forward.y * lateral),
            Math.round(origin.y + forward.y * ahead + forward.x * lateral));
        if (safe(point)) return point;
    }
    return null;
}
