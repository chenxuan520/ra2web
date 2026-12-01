import { Coords } from "@/game/Coords";
import { LosHelper } from "@/game/gameobject/unit/LosHelper";
import { GameApi, UnitData, ZoneType } from "../../../../../game-api";
import { estimatedMaxHitPoints, isObservedLivingUnit } from "../../../common/observedUnit";
import { getDistanceBetweenUnits } from "../../../map/map";
import { getCombatWeapon } from "./tacticalTargeting";

interface Contact {
    unit: UnitData;
    hostiles: UnitData[];
}

/** Find a point-defense volley that the armored line can fire from its current positions. */
export function planAntiParasiteVolley(game: GameApi, player: string, contacts: Contact[]): {
    target: UnitData;
    shooters: ReadonlySet<number>;
} | undefined {
    if (!game.mapApi.isVisibleTile) return;
    const drones = new Map<number, UnitData>();
    for (const { hostiles } of contacts) {
        for (const unit of hostiles) {
            if (unit.name === "DRON" && unit.zone === ZoneType.Ground && !unit.onBridge && isObservedLivingUnit(unit)) {
                drones.set(unit.id, unit);
            }
        }
    }
    const threats = Array.from(drones.values()).flatMap(target => {
        const closingDistance = contacts.reduce((closest, { unit, hostiles }) => {
            if (!hostiles.some(enemy => enemy.id === target.id) || unit.tile.z !== target.tile.z || unit.onBridge) return closest;
            const attack = getCombatWeapon(target, unit, true, game);
            if (!attack?.weapon.warheadRules?.parasite) return closest;
            return Math.min(closest, getDistanceBetweenUnits(unit, target) - attack.range);
        }, Infinity);
        return closingDistance <= 3 ? [{ target, closingDistance }] : [];
    }).sort((a, b) => a.closingDistance - b.closingDistance || a.target.id - b.target.id);

    for (const { target } of threats) {
        const health = estimatedMaxHitPoints(target);
        if (!health || !game.mapApi.isVisibleTile(target.tile, player)) continue;
        const los = new LosHelper({
            getByMapCoords(x, y) {
                const tile = game.mapApi.getTile(x, y);
                return tile && game.mapApi.isVisibleTile(tile, player) ? tile : undefined;
            },
        }, { getBridgeOnTile: () => undefined });
        const ready = contacts.flatMap(({ unit, hostiles }) => {
            if (!hostiles.some(enemy => enemy.id === target.id) || unit.zone !== ZoneType.Ground || unit.onBridge ||
                unit.tile.z + unit.tileElevation !== target.tile.z + target.tileElevation) return [];
            const attack = getCombatWeapon(unit, target, true, game);
            if (!attack?.damageKnown || attack.weapon.cooldownTicks !== 0 || (attack.weapon.rules.burst ?? 1) !== 1 ||
                attack.weapon.warheadRules?.parasite) return [];
            const distance = attack.weapon.rules.cellRangefinding ? getDistanceBetweenUnits(unit, target) :
                unit.worldPosition?.distanceTo(target.worldPosition) / Coords.LEPTONS_PER_TILE;
            if (!Number.isFinite(distance) || distance > attack.range || distance < (attack.weapon.minRange ?? 0) ||
                !los.hasLineOfSight(unit.tile, target.tile, { ...attack.weapon, warhead: { rules: attack.weapon.warheadRules } })) return [];
            return [{ id: unit.id, damage: attack.damage }];
        }).sort((a, b) => b.damage - a.damage || a.id - b.id);

        let combinedDamage = 0;
        const shooters = new Set<number>();
        for (const shot of ready) {
            shooters.add(shot.id);
            combinedDamage += shot.damage;
            if (combinedDamage >= health) return { target, shooters };
        }
    }
}
