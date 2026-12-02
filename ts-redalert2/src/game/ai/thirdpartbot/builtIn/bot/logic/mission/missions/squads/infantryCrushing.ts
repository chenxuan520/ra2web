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

const HEAVY_ANTI_TANK_TOWERS = new Set(["GTGCAN", "TESLA", "ATESLA"]);
const MAIN_BATTLE_TANKS = new Set(["HTNK", "MTNK", "APOC", "MGTK", "TNKD", "TTNK", "SREF"]);
const HIGH_VALUE_INFANTRY = new Set(["YURI", "DESO", "SNIPE", "TANY", "ENGINEER", "SENGINEER", "SPY", "CLEG", "IVAN", "TERROR"]);

/**
 * Aggressive Tracked Infantry-Swarm Crusher (`坦克遇步兵群直接开碾，无视小机枪碉堡/哨戒炮威慑!`):
 * - Crushes high-value specialists (`YURI`, `DESO`, `ENGINEER`, `TANY`, `SNIPE`) or any `>= 2` crushable infantry cluster!
 * - Never intimidated by Pillboxes (`GAPILL`), Sentry Guns (`NALASR`), Flak Tracks (`HTK`), or IFVs (`FV`).
 */
export function getInfantryCrushPoint(unit: UnitData, enemies: UnitData[], map: MapApi, game?: GameApi): Vector2 | null {
    if (!unit.rules.crusher || !unit.canMove || unit.zone === ZoneType.Air || unit.onBridge ||
        (unit.passengerSlotCount ?? 0) > 0) return null;
    const origin = new Vector2(unit.tile.rx, unit.tile.ry);
    const infantry = enemies.filter(enemy => (enemy.type as any) === ObjectType.Infantry && enemy.rules.crushable &&
        enemy.zone !== ZoneType.Air && !enemy.onBridge && origin.distanceTo(new Vector2(enemy.tile.rx, enemy.tile.ry)) <= 11);
    if (infantry.length === 0) return null;

    const hasSpecialist = infantry.some(inf => HIGH_VALUE_INFANTRY.has(inf.name));
    if (infantry.length < 2 && !hasSpecialist) return null;

    const heavyTowers = enemies.filter(e => (e.type as any) === ObjectType.Building && HEAVY_ANTI_TANK_TOWERS.has(e.name));
    const enemyMbts = enemies.filter(enemy => MAIN_BATTLE_TANKS.has(enemy.name) && getCombatWeapon(enemy, unit, true, game) &&
        origin.distanceTo(new Vector2(enemy.tile.rx, enemy.tile.ry)) <= 9);
    const minHpFrac = infantry.length >= 6 && enemyMbts.length === 0 && heavyTowers.length === 0 ? 0.2 : 0.45;
    if (unit.hitPoints < unit.maxHitPoints * minHpFrac) return null;
    // Defer crushing if enemy main battle tanks are right there, UNLESS facing a massive >= 6 infantry swarm!
    if (enemyMbts.length >= 1 && infantry.length < 6) return null;

    const target = [...infantry]
        .filter(inf => {
            const pt = new Vector2(inf.tile.rx, inf.tile.ry);
            return !heavyTowers.some(tw => {
                const r = tw.name === "GTGCAN" ? 15.5 : 8.8;
                const d = pt.distanceTo(new Vector2(tw.tile.rx, tw.tile.ry));
                return d >= (tw.name === "GTGCAN" ? 3 : 0) && d <= r;
            });
        })
        .sort((a, b) => {
            const pa = new Vector2(a.tile.rx, a.tile.ry);
            const pb = new Vector2(b.tile.rx, b.tile.ry);
            const ca = infantry.filter(o => o.id !== a.id && pa.distanceTo(new Vector2(o.tile.rx, o.tile.ry)) <= 2.5).length;
            const cb = infantry.filter(o => o.id !== b.id && pb.distanceTo(new Vector2(o.tile.rx, o.tile.ry)) <= 2.5).length;
            const sa = (HIGH_VALUE_INFANTRY.has(a.name) ? 35 : 0) + ca * 14 - origin.distanceTo(pa) * 5;
            const sb = (HIGH_VALUE_INFANTRY.has(b.name) ? 35 : 0) + cb * 14 - origin.distanceTo(pb) * 5;
            return sb - sa || a.id - b.id;
        })[0];
    if (!target) return null;

    const targetPos = new Vector2(target.tile.rx, target.tile.ry);
    const direction = targetPos.clone().sub(origin);
    if (!direction.length()) direction.set(1, 0);
    else direction.multiplyScalar(1 / direction.length());

    for (const overshoot of [2, 1, 0]) {
        const destination = new Vector2(
            Math.round(targetPos.x + direction.x * overshoot),
            Math.round(targetPos.y + direction.y * overshoot),
        );
        const steps = Math.max(1, Math.max(Math.abs(destination.x - origin.x), Math.abs(destination.y - origin.y)));
        let valid = true;
        for (let step = 1; step <= steps; step++) {
            const tile = map.getTile(
                Math.round(origin.x + (destination.x - origin.x) * step / steps),
                Math.round(origin.y + (destination.y - origin.y) * step / steps),
            );
            if (!tile || Math.abs((tile.z ?? 0) - (unit.tile.z ?? 0)) > 1 || map.hasBridgeOnTile?.(tile) ||
                !map.isPassableTile(tile, unit.rules.speedType, false, false)) {
                valid = false;
                break;
            }
        }
        if (valid) return destination;
    }
    return null;
}
