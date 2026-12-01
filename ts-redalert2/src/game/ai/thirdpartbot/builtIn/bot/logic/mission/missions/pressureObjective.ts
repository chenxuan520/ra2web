import { Coords } from "@/game/Coords";
import { LosHelper } from "@/game/gameobject/unit/LosHelper";
import { sp } from "../../../strategy/params";
import { GameApi, ObjectType, Tile, UnitData, Vector2, ZoneType } from "../../../../game-api";
import { estimatedDefenseRange, isArmedEnemyStructure } from "../../common/enemyIntel";
import { isObservedLivingUnit } from "../../common/observedUnit";
import { getDistanceBetweenUnits } from "../../map/map";
import { getCombatWeapon } from "./squads/tacticalTargeting";

const ROUTE_NODE_BUDGET = 128;
const pointOf = (unit: UnitData) => new Vector2(unit.tile.rx, unit.tile.ry);

export type PressureApproach = { target: UnitData; firingPoint: Vector2; coreIds: ReadonlySet<number> };

export function isPressureStructure(unit: UnitData): boolean {
    return isObservedLivingUnit(unit) && unit.rules.type === ObjectType.Building &&
        !(unit.rules.produceCashAmount > 0) &&
        !!(unit.rules.weaponsFactory || unit.rules.refinery || unit.rules.constructionYard || unit.rules.power > 0);
}

export function isPressureCoreReady(game: GameApi, player: string, unit: UnitData, target: UnitData): boolean {
    return isObservedLivingUnit(unit) && unit.hasActiveParasite !== true && unit.zone === ZoneType.Ground && !unit.onBridge && unit.canMove === true &&
        unit.maxHitPoints! > 0 && unit.hitPoints! >= unit.maxHitPoints! * sp(game, player, 'assault.lateAdvantageMinHpFraction') &&
        !!directWeapon(game, unit, target);
}

function directWeapon(game: GameApi, unit: UnitData, target: UnitData) {
    const attack = getCombatWeapon(unit, target, true, game);
    if (!attack?.damageKnown || !(attack.damage > 0) || !(attack.range > 0)) return;
    const warhead = attack.weapon.warheadRules;
    if (warhead?.temporal || warhead?.mindControl || warhead?.parasite) return;
    return attack;
}

export function hasPressureArmorContact(game: GameApi, unit: UnitData, enemies: UnitData[]): boolean {
    const canTrade = (a: UnitData, b: UnitData, distance: number) => {
        const shot = getCombatWeapon(a, b, true, game);
        // Preserve existing tactics for an elevation-dependent shot near its nominal range.
        const highGround = a.tile.z + a.tileElevation > b.tile.z + b.tileElevation;
        return shot && distance >= (shot.weapon.minRange ?? 0) && distance <= shot.range + (highGround ? 2 : 0);
    };
    return enemies.some(enemy => {
        if (!isObservedLivingUnit(enemy) || enemy.zone !== ZoneType.Ground || enemy.rules.type !== ObjectType.Vehicle ||
            !enemy.rules.isSelectableCombatant || enemy.rules.harvester) return false;
        const distance = getDistanceBetweenUnits(unit, enemy);
        return canTrade(unit, enemy, distance) || canTrade(enemy, unit, distance);
    });
}

/** Same-layer firing geometry at a visible position, using the building's observed foundation. */
function hasBuildingShot(game: GameApi, player: string, unit: UnitData, target: UnitData, from: Tile): boolean {
    const attack = directWeapon(game, unit, target);
    if (!attack) return false;
    const { weapon, range } = attack;
    const width = target.foundation?.width ?? 1, height = target.foundation?.height ?? 1;
    const x = target.tile.rx, y = target.tile.ry;
    const center = game.mapApi.getTile(x + Math.floor((width - 1) / 2), y + Math.floor((height - 1) / 2));
    if (!center || center.z !== from.z || !game.mapApi.isVisibleTile(center, player)) return false;
    const footprintDistance = new Vector2(from.rx - Math.max(x, Math.min(from.rx, x + width - 1)),
        from.ry - Math.max(y, Math.min(from.ry, y + height - 1))).length();
    if (footprintDistance === 0) return false;
    const world = from.rx === unit.tile.rx && from.ry === unit.tile.ry ? unit.worldPosition :
        Coords.tile3dToWorld(from.rx + 0.5, from.ry + 0.5, from.z);
    const distance = weapon.rules.cellRangefinding ? footprintDistance :
        target.worldPosition && world?.distanceTo(target.worldPosition) / Coords.LEPTONS_PER_TILE;
    // Omit the engine's optional building range bonus. A slot must work at nominal range.
    if (!Number.isFinite(distance) || distance < (weapon.minRange ?? 0) || distance > range) return false;
    const los = new LosHelper({
        getByMapCoords(rx, ry) {
            const tile = game.mapApi.getTile(rx, ry);
            return tile && game.mapApi.isVisibleTile(tile, player) ? tile : undefined;
        },
    }, { getBridgeOnTile: () => undefined });
    return los.hasLineOfSight(from, center, {
        rules: weapon.rules, projectileRules: weapon.projectileRules, warhead: { rules: weapon.warheadRules ?? {} },
    });
}

export function canShootPressureStructure(game: GameApi, player: string, unit: UnitData, target: UnitData): boolean {
    return !!game.mapApi.isVisibleTile && unit.zone === ZoneType.Ground && !unit.onBridge &&
        hasBuildingShot(game, player, unit, target, unit.tile);
}

/** Verify an already grouped force and one visible route to a legitimate firing tile. */
export function findPressureApproach(game: GameApi, player: string, armor: UnitData[],
    enemies: UnitData[], target: UnitData): PressureApproach | undefined {
    const map = game.mapApi;
    if (!map.isPassableTile || !map.isVisibleTile) return;
    const targetPoint = pointOf(target);
    const healthy = armor.filter(unit => isPressureCoreReady(game, player, unit, target) && unit.tile.z === target.tile.z)
        .sort((a, b) => pointOf(a).distanceToSquared(targetPoint) - pointOf(b).distanceToSquared(targetPoint) || a.id - b.id);
    const lead = healthy[0];
    if (!lead || lead.rules.speedType === undefined) return;
    const origin = pointOf(lead);
    const range = directWeapon(game, lead, target)!.range;
    if (range > sp(game, player, 'assault.nearbyDefenseRadius') ||
        origin.distanceTo(targetPoint) - range > sp(game, player, 'pressure.armyApproachRadius')) return;
    const formed = sp(game, player, 'assault.formedArmor');
    const force = healthy.filter(unit => pointOf(unit).distanceTo(origin) <= sp(game, player, 'assault.marchArrive')).slice(0, formed);
    if (force.length < formed || force.some(unit => hasPressureArmorContact(game, unit, enemies))) return;
    const coreIds = new Set(force.map(unit => unit.id));
    const defenses = enemies.filter(isArmedEnemyStructure).map(defense =>
        ({ point: pointOf(defense), range: estimatedDefenseRange(defense, game) }));
    const covered = (point: Vector2) => defenses.some(defense =>
        point.distanceTo(defense.point) <= defense.range);
    if (!covered(origin) && canShootPressureStructure(game, player, lead, target)) return { target, firingPoint: origin, coreIds };

    const radius = Math.ceil(range);
    const width = target.foundation?.width ?? 1, height = target.foundation?.height ?? 1;
    // Shortlisted by geometry and distance before any pathfinding.
    const slots: Vector2[] = [];
    for (let dx = -radius; dx < width + radius; dx++) {
        for (let dy = -radius; dy < height + radius; dy++) {
            slots.push(new Vector2(targetPoint.x + dx, targetPoint.y + dy));
        }
    }
    slots.sort((a, b) => a.distanceToSquared(origin) - b.distanceToSquared(origin) || a.x - b.x || a.y - b.y);
    const end = slots.find(point => {
        const tile = map.getTile(point.x, point.y);
        return tile && tile.z === lead.tile.z && map.isVisibleTile(tile, player) && !map.hasBridgeOnTile?.(tile) &&
            !covered(point) && map.isPassableTile(tile, lead.rules.speedType, false, false) &&
            hasBuildingShot(game, player, lead, target, tile);
    });
    if (!end || !map.findPath) return;
    const tile = map.getTile(end.x, end.y)!;
    const path = map.findPath(lead.rules.speedType, { tile: lead.tile, onBridge: false }, { tile, onBridge: false }, {
        bestEffort: false, maxExpandedNodes: ROUTE_NODE_BUDGET,
        excludeNodes: node => node.onBridge || node.tile.z !== lead.tile.z || !map.isVisibleTile(node.tile, player) ||
            covered(new Vector2(node.tile.rx, node.tile.ry)),
    });
    if (path.some(node => node.tile.rx === end.x && node.tile.ry === end.y && !node.onBridge)) return { target, firingPoint: end, coreIds };
}
