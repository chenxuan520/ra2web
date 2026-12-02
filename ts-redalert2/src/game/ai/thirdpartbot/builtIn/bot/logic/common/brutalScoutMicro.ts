import { isObservedLivingUnit } from "./observedUnit";
import { GameApi, ObjectType, OrderType, SpeedType, UnitData, Vector2 } from "../../../game-api";
import { MissionContext } from "./context";
import { estimatedDefenseRange, isArmedEnemyStructure } from "./enemyIntel";
import { getCombatWeapon } from "../mission/missions/squads/tacticalTargeting";

const posOf = (u: { tile: { rx: number; ry: number } }) => new Vector2(u.tile.rx, u.tile.ry);

/**
 * Brutal scout movement micro:
 * - Intercepts isolated enemy scout dogs / engineers within short range when safe.
 * - Uses pure OrderType.Move (never suicidal AttackMove) and steers tangentially around
 *   visible armed defenses and combat vehicles so the scout uncovers the full enemy base.
 */
export function issueBrutalScoutOrder(
    context: MissionContext,
    unit: UnitData,
    destination: Vector2,
): void {
    const { game, player } = context;
    const actionsApi = player.actions;
    const origin = posOf(unit);

    const enemies = game
        .getVisibleUnits(player.name, "enemy")
        .map((id) => game.getUnitData(id))
        .filter((e): e is UnitData => isObservedLivingUnit(e));

    const dangerousEnemies = enemies.filter((e) => {
        if (isArmedEnemyStructure(e)) return true;
        if (e.name === "DOG" || e.name === "ADOG" || e.name === "ENGINEER" || e.name === "SENGINEER") return false;
        return Boolean(getCombatWeapon(e, unit, false, game));
    });

    if (unit.name === "DOG" || unit.name === "ADOG") {
        const prey = enemies
            .filter((e) => {
                if (!["DOG", "ADOG", "ENGINEER", "SENGINEER", "SPY"].includes(e.name)) return false;
                const d = origin.distanceTo(posOf(e));
                if (d > 4.6) return false;
                const coveredByGun = dangerousEnemies.some((gun) => {
                    const gunRange = isArmedEnemyStructure(gun)
                        ? estimatedDefenseRange(gun, game)
                        : (getCombatWeapon(gun, unit, false, game)?.range ?? 5);
                    return posOf(e).distanceTo(posOf(gun)) <= gunRange + 2.8;
                });
                return !coveredByGun;
            })
            .sort((a, b) => origin.distanceTo(posOf(a)) - origin.distanceTo(posOf(b)) || a.id - b.id)[0];

        if (prey) {
            const dPrey = origin.distanceTo(posOf(prey));
            const isEnemyDog = prey.name === "DOG" || prey.name === "ADOG";
            if (isEnemyDog && dPrey > 2.2 && dPrey <= 3.8 && !unit.isIdle) {
                actionsApi.orderUnits([unit.id], OrderType.Stop);
                return;
            }
            actionsApi.orderUnits([unit.id], OrderType.Attack, prey.id);
            return;
        }
    }

    // Check if direct step toward destination enters an armed enemy tower/vehicle's weapon zone
    const stepLen = Math.min(7, origin.distanceTo(destination));
    if (stepLen <= 0.5) return;

    const dir = destination.clone().sub(origin).multiplyScalar(1 / origin.distanceTo(destination));
    const candidateDirections: Vector2[] = [
        dir,
        new Vector2(-dir.y, dir.x),
        new Vector2(dir.y, -dir.x),
        new Vector2(dir.x - dir.y * 0.7, dir.y + dir.x * 0.7),
        new Vector2(dir.x + dir.y * 0.7, dir.y - dir.x * 0.7),
        new Vector2(-dir.x, -dir.y),
    ];

    const riskAt = (pt: Vector2): number => {
        let risk = 0;
        for (const gun of dangerousEnemies) {
            const range = isArmedEnemyStructure(gun)
                ? estimatedDefenseRange(gun, game)
                : (getCombatWeapon(gun, unit, false, game)?.range ?? 5);
            const d = pt.distanceTo(posOf(gun));
            if (d <= range + 2.5) {
                risk += (range + 3 - d) * 30;
            }
        }
        return risk;
    };

    const directPoint = new Vector2(Math.round(origin.x + dir.x * stepLen), Math.round(origin.y + dir.y * stepLen));
    if (riskAt(directPoint) === 0 && riskAt(origin) === 0) {
        actionsApi.orderUnits([unit.id], OrderType.Move, destination.x, destination.y);
        return;
    }

    let bestPoint: Vector2 | null = null;
    let bestScore = Infinity;
    const speedType = unit.rules.speedType ?? SpeedType.Foot;
    const isInfantry = (unit.type as any) === ObjectType.Infantry;

    for (const v of candidateDirections) {
        const len = v.length();
        if (len < 0.01) continue;
        const pt = new Vector2(
            Math.round(origin.x + (v.x / len) * 6),
            Math.round(origin.y + (v.y / len) * 6),
        );
        const tile = game.mapApi.getTile(pt.x, pt.y);
        if (!tile) continue;
        if (game.mapApi.isPassableTile && !game.mapApi.isPassableTile(tile, speedType, !!unit.onBridge, isInfantry)) {
            continue;
        }
        const score = riskAt(pt) + pt.distanceTo(destination) * 1.5;
        if (score < bestScore) {
            bestScore = score;
            bestPoint = pt;
        }
    }

    const moveTarget = bestPoint ?? destination;
    actionsApi.orderUnits([unit.id], OrderType.Move, moveTarget.x, moveTarget.y);
}
