import { GameApi, MapApi, ObjectType, SpeedType, StanceType, UnitData, Vector2, ZoneType } from "../../../../../game-api";
import { isObservedLivingUnit } from "../../../common/observedUnit";
import { distanceToSegment } from "./desolatorTactics";
import { getCombatWeapon, isFiringBurst } from "./tacticalTargeting";

export type VisibleCrusherTile = Pick<UnitData["tile"], "rx" | "ry" | "z">;

const CRUSH_LOOKAHEAD = 4;
const LATERAL_STEPS = [[0, -1], [-1, 0], [1, 0], [0, 1], [-1, -1], [1, -1], [-1, 1], [1, 1]];

export function isCrushableGroundGi(unit: UnitData): boolean {
    return unit.name === "E1" && unit.rules.crushable && unit.zone === ZoneType.Ground &&
        !unit.onBridge && isObservedLivingUnit(unit);
}

export function canSidestepCrusher(unit: UnitData): boolean {
    return isCrushableGroundGi(unit) && unit.canMove && !isFiringBurst(unit) &&
        [StanceType.None, StanceType.Guard].includes(unit.stance as any);
}

export function isObservedGroundCrusher(unit: UnitData): boolean {
    return (unit.name === "HTNK" || unit.name === "MTNK" || unit.name === "HTK") && unit.rules.crusher && unit.zone === ZoneType.Ground &&
        !unit.onBridge && isObservedLivingUnit(unit);
}

export function getInfantryCrushEscapePoint(unit: UnitData, crushers: UnitData[], previous: ReadonlyMap<number, VisibleCrusherTile>,
    map: MapApi, playerName: string, isSafe: (point: Vector2) => boolean): Vector2 | null {
    const origin = new Vector2(unit.tile.rx, unit.tile.ry);
    const lanes = crushers.flatMap(crusher => {
        const before = previous.get(crusher.id);
        const { rx, ry, z } = crusher.tile;
        if (!before || z !== before.z || z !== unit.tile.z) return [];
        const direction = new Vector2(rx - before.rx, ry - before.ry);
        if (Math.max(Math.abs(direction.x), Math.abs(direction.y)) !== 1) return [];
        direction.normalize();
        const start = new Vector2(rx, ry);
        const end = start.clone().addScaledVector(direction, CRUSH_LOOKAHEAD);
        return [{ id: crusher.id, start, end, direction }];
    });
    const incoming = lanes.filter(({ start, end, direction }) => origin.distanceTo(start) <= CRUSH_LOOKAHEAD &&
        origin.clone().sub(start).dot(direction) > 0 && distanceToSegment(origin, start, end) <= 1)
        .sort((a, b) => a.start.distanceToSquared(origin) - b.start.distanceToSquared(origin) || a.id - b.id)[0];
    if (!incoming) return null;

    const from = map.getTile(origin.x, origin.y);
    if (!from || from.z !== unit.tile.z || map.hasBridgeOnTile(from) || !map.isVisibleTile(from, playerName)) return null;

    for (const [dx, dy] of LATERAL_STEPS) {
        const step = new Vector2(dx, dy);
        if (Math.abs(incoming.direction.cross(step)) <= Math.abs(incoming.direction.dot(step))) continue;
        const point = origin.clone().add(step);
        if (!isSafe(point) || point.distanceToSquared(incoming.start) < origin.distanceToSquared(incoming.start)) continue;
        if (lanes.some(({ start, end, direction }) => {
            const clearance = distanceToSegment(origin, start, end);
            if (clearance > 2 && distanceToSegment(point, start, end) > 2) return false;
            const before = direction.cross(origin.clone().sub(start));
            const after = direction.cross(point.clone().sub(start));
            // Leaving an occupied lane is allowed. Entering or crossing another lane is not.
            return before * after < 0 || Math.abs(after) <= 1 || (clearance > 1 && Math.abs(before) <= 1);
        })) continue;

        const tile = map.getTile(point.x, point.y);
        if (!tile || tile.z !== from.z || map.hasBridgeOnTile(tile) || !map.isVisibleTile(tile, playerName) ||
            !map.isPassableTile(tile, SpeedType.Foot, false, true)) continue;
        const path = map.findPath(SpeedType.Foot, { tile: from, onBridge: false }, { tile, onBridge: false }, {
            bestEffort: false,
            excludeNodes: node => node.onBridge || (node.tile !== from && node.tile !== tile),
            maxExpandedNodes: 2,
        });
        if (path[0]?.tile === tile && path.every(node => !node.onBridge && (node.tile === from || node.tile === tile))) return point;
    }
    return null;
}

/** Use tracked armor against a local infantry mass instead of trading cannon shells with rifles. */
export function getInfantryCrushPoint(unit: UnitData, enemies: UnitData[], map: MapApi, game?: GameApi): Vector2 | null {
    if (!unit.rules.crusher || !unit.canMove || unit.zone === ZoneType.Air || unit.onBridge ||
        (unit.passengerSlotCount ?? 0) > 0 || unit.hitPoints < unit.maxHitPoints * 0.55) return null;
    const origin = new Vector2(unit.tile.rx, unit.tile.ry);
    const infantry = enemies.filter(enemy => (enemy.type as any) === ObjectType.Infantry && enemy.rules.crushable &&
        enemy.zone !== ZoneType.Air && !enemy.onBridge && origin.distanceTo(new Vector2(enemy.tile.rx, enemy.tile.ry)) <= 8);
    if (infantry.length < 2) return null;
    if (enemies.some(enemy => (enemy.type as any) !== ObjectType.Infantry && !enemy.rules.harvester && getCombatWeapon(enemy, unit, true, game) &&
        origin.distanceTo(new Vector2(enemy.tile.rx, enemy.tile.ry)) <= 9)) return null;
    const target = [...infantry].sort((a, b) => origin.distanceTo(new Vector2(a.tile.rx, a.tile.ry)) -
        origin.distanceTo(new Vector2(b.tile.rx, b.tile.ry)) || a.id - b.id)[0];
    const direction = new Vector2(target.tile.rx, target.tile.ry).sub(origin);
    if (!direction.length()) direction.set(1, 0);
    direction.multiplyScalar(2 / direction.length());
    const destination = new Vector2(Math.round(target.tile.rx + direction.x), Math.round(target.tile.ry + direction.y));
    const steps = Math.max(Math.abs(destination.x - origin.x), Math.abs(destination.y - origin.y));
    for (let step = 1; step <= steps; step++) {
        const tile = map.getTile(Math.round(origin.x + (destination.x - origin.x) * step / steps),
            Math.round(origin.y + (destination.y - origin.y) * step / steps));
        if (!tile || tile.z !== unit.tile.z || map.hasBridgeOnTile(tile) ||
            !map.isPassableTile(tile, unit.rules.speedType, false, false)) return null;
    }
    return destination;
}
