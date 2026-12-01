import { Coords } from "@/game/Coords";
import { LosHelper } from "@/game/gameobject/unit/LosHelper";
import { ArmorType } from "@/game/type/ArmorType";
import { bresenham } from "@/util/bresenham";
import { GameApi, ObjectType, SpeedType, UnitData, Vector2, ZoneType } from "../../../../game-api";
import { isObservedLivingUnit } from "../../common/observedUnit";
import { getDistanceBetweenUnits } from "../../map/map";
import { getCombatWeapon } from "./squads/tacticalTargeting";

const MAX_CONTACT_ACTORS = 16;
const position = (unit: UnitData) => new Vector2(unit.tile.rx, unit.tile.ry);
const elevation = (unit: UnitData) => unit.tile.z + unit.tileElevation;
const sameLayer = (a: UnitData, b: UnitData) =>
    Number.isFinite(elevation(a)) && elevation(a) === elevation(b) && !!a.onBridge === !!b.onBridge;
const isVehicle = (unit: UnitData) => unit.rules.type === ObjectType.Vehicle;
const isGroundFighter = (unit: UnitData) =>
    unit.zone === ZoneType.Ground && !unit.rules.harvester && unit.rules.isSelectableCombatant;

const closestTo = (units: UnitData[], point: Vector2) => {
    let nearest: UnitData | undefined;
    let distance = Infinity;
    for (const unit of units) {
        const next = position(unit).distanceToSquared(point);
        if (!nearest || next < distance || (next === distance && unit.id < nearest.id)) {
            nearest = unit;
            distance = next;
        }
    }
    return nearest;
};

function firePower(game: GameApi, player: string, unit: UnitData, target: UnitData, approach: number, own: boolean) {
    const attack = getCombatWeapon(unit, target, true, game);
    if (!attack) return 0;
    const { weapon, damage, range, damageKnown } = attack;
    const warhead = weapon.warheadRules;
    // These attacks don't represent ordinary repeatable damage to a target.
    if (!damageKnown || warhead?.temporal || warhead?.mindControl || warhead?.parasite ||
        !Number.isFinite(weapon.rules.rof) || weapon.rules.rof <= 0 || !Number.isFinite(range) || range <= 0) return;
    const distance = weapon.rules.cellRangefinding ? getDistanceBetweenUnits(unit, target) :
        unit.worldPosition?.distanceTo(target.worldPosition) / Coords.LEPTONS_PER_TILE;
    if (!Number.isFinite(distance)) return;
    if (distance < (weapon.minRange ?? 0) || distance >= range + approach) return 0;
    let unseen = false;
    const visibleTile = (x: number, y: number) => {
        const tile = game.mapApi.getTile(x, y);
        if (tile && !game.mapApi.isVisibleTile(tile, player, unit.tileElevation)) {
            unseen = true;
            return;
        }
        return tile;
    };

    const gap = Math.max(0, distance - range);
    let firingTile = unit.tile;
    if (gap > 0) {
        // Estimate the short direct approach only where the corridor is observed.
        // A visible block denies support. An unseen tile leaves the estimate unknown.
        if ((own && !unit.canMove) || unit.rules.speedType === undefined || unit.onBridge) return 0;
        const step = position(target).sub(position(unit)).multiplyScalar((gap + 0.5) / distance);
        const x = Math.round(unit.tile.rx + step.x), y = Math.round(unit.tile.ry + step.y);
        for (const node of bresenham(unit.tile.rx, unit.tile.ry, x, y)) {
            if (node.x === unit.tile.rx && node.y === unit.tile.ry) continue;
            const tile = visibleTile(node.x, node.y);
            if (unseen) return;
            if (!tile || tile.z !== unit.tile.z || game.mapApi.hasBridgeOnTile?.(tile) ||
                !game.mapApi.isPassableTile(tile, unit.rules.speedType, false, !isVehicle(unit))) return 0;
        }
        firingTile = visibleTile(x, y);
        if (!firingTile) return unseen ? undefined : 0;
    }
    const los = new LosHelper({ getByMapCoords: visibleTile }, { getBridgeOnTile: () => undefined });
    if (!los.hasLineOfSight({ ...firingTile, z: elevation(unit) }, target.tile,
        { rules: weapon.rules, projectileRules: weapon.projectileRules, warhead: { rules: warhead ?? {} } })) return unseen ? undefined : 0;
    const cooldown = own && Number.isFinite(weapon.cooldownTicks) ? Math.max(0, weapon.cooldownTicks) : 0;
    return damage / (weapon.rules.rof + cooldown) * (1 - gap / approach);
}

/**
 * A short-range contact estimate against actually observed armor, using own current
 * stance and public apparent enemy weapons. Distant armies and unclear geometry
 * have no verdict. Hit points of participating core tanks are kept apart from firepower.
 */
export function estimateLocalEngagement(game: GameApi, player: string, units: UnitData[], core: UnitData[],
    enemies: UnitData[], objective: Vector2, approach: number, contactRadius: number) {
    if (!(approach > 0) || !game.mapApi.isPassableTile || !core.length || units.length > MAX_CONTACT_ACTORS) return;
    const enemyGround = enemies.filter(enemy => isGroundFighter(enemy) &&
        position(enemy).distanceTo(objective) <= contactRadius);
    const enemyTank = closestTo(enemyGround.filter(enemy => isVehicle(enemy) && enemy.rules.armor === ArmorType.Heavy), objective);
    if (!enemyTank || enemyGround.length > MAX_CONTACT_ACTORS) return;
    const homeFront = core.filter(unit => isObservedLivingUnit(unit) && isGroundFighter(unit) && sameLayer(unit, enemyTank));
    const lead = closestTo(homeFront, position(enemyTank));
    if (!lead || (!lead.primaryWeapon && !lead.secondaryWeapon) ||
        lead.rules.armor === undefined || !enemyTank.rules.primary ||
        getDistanceBetweenUnits(lead, enemyTank) > Math.max(lead.primaryWeapon?.maxRange ?? 0, lead.secondaryWeapon?.maxRange ?? 0) + approach) return;

    const tanks = new Set(homeFront.map(unit => unit.id));
    let friendlyFire = 0, enemyFire = 0, hitPoints = 0, maxHitPoints = 0;
    for (const unit of units) {
        if (!isObservedLivingUnit(unit) || !isGroundFighter(unit) || !sameLayer(unit, enemyTank)) continue;
        const fire = firePower(game, player, unit, enemyTank, approach, true);
        if (fire === undefined) return;
        friendlyFire += fire;
        if (fire > 0 && tanks.has(unit.id)) {
            if (!(unit.hitPoints! > 0) || !(unit.maxHitPoints! > 0)) return;
            hitPoints += unit.hitPoints!;
            maxHitPoints += unit.maxHitPoints!;
        }
    }
    for (const enemy of enemyGround) {
        if (!sameLayer(enemy, lead)) {
            if (enemy.rules.primary || enemy.rules.secondary) return;
            continue;
        }
        const fire = firePower(game, player, enemy, lead, approach, false);
        if (fire === undefined) return;
        enemyFire += fire;
    }
    if (enemyFire <= 0) return;
    return { fireRatio: friendlyFire / enemyFire, coreHpRatio: maxHitPoints ? hitPoints / maxHitPoints : 0 };
}

/** Find a visible ground staging slot on the friendly side of the owned asset. */
export function getProtectedRally(game: GameApi, player: string, asset: UnitData, threat: Vector2,
    home: Vector2, radius: number, anchors: UnitData[]): Vector2 | undefined {
    const map = game.mapApi;
    if (!map.isPassableTile || !Number.isFinite(asset.tile.z)) return;
    const anchor = position(asset);
    const towardsHome = anchor.clone().sub(threat);
    if (!towardsHome.length()) towardsHome.copy(home).sub(anchor);
    const desired = anchor.clone().add(towardsHome.setLength(radius / 2));
    const taken = (x: number, y: number) => anchors.some(unit =>
        x >= unit.tile.rx && x < unit.tile.rx + (unit.foundation?.width ?? 1) &&
        y >= unit.tile.ry && y < unit.tile.ry + (unit.foundation?.height ?? 1));
    let best: Vector2 | undefined;
    let bestDist = Infinity;
    const reach = Math.floor(radius);
    for (let dx = -reach; dx <= reach; dx++) {
        for (let dy = -reach; dy <= reach; dy++) {
            const point = new Vector2(anchor.x + dx, anchor.y + dy);
            const distance = point.distanceToSquared(desired);
            if (dx * dx + dy * dy > radius * radius || distance >= bestDist ||
                point.distanceToSquared(threat) < anchor.distanceToSquared(threat)) continue;
            const tile = map.getTile(point.x, point.y);
            if (!tile || tile.z !== asset.tile.z || !map.isVisibleTile(tile, player) ||
                map.hasBridgeOnTile?.(tile) || taken(point.x, point.y) ||
                !map.isPassableTile(tile, SpeedType.Track, false, false)) continue;
            best = point;
            bestDist = distance;
        }
    }
    return best;
}
