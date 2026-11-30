import { sp } from "../../../strategy/params";
import { estimatedCombatWeapons } from "../../common/observedUnit";
import { ObjectType, OrderType, UnitData, Vector2 } from "../../../../game-api";
import { SupabotContext } from "../../common/context";
import { getInfantryCrushPoint } from "./squads/infantryCrushing";
import { distributeBrutalMiners, type MinerOrderMemory } from "../../building/minerDistribution";

/** Briefly use one nearby armored miner to break an infantry rush, then resume income. */
export class MinerDefence {
    private active?: { id: number; until: number; lastOrder: number; destination?: Vector2 };
    private nextDefenceAt = 0;
    private gemOrderMemory: MinerOrderMemory = new Map();

    onAiUpdate(context: SupabotContext) {
        if (context.difficulty !== "brutal") return;
        const { game, player } = context;
        const tick = game.getCurrentTick();
        if (tick % 6) return;
        const home = game.getPlayerData(player.name).startLocation;
        const enemies = game.getVisibleUnits(player.name, "enemy").map(id => game.getUnitData(id))
            .filter((unit): unit is UnitData => !!unit);
        const approaching = enemies.filter(unit => (unit.type as any) === ObjectType.Infantry && unit.rules.crushable &&
            home.distanceTo(new Vector2(unit.tile.rx, unit.tile.ry)) <= sp(game, player.name, 'defense.minerInfantryWarningRadius'));
        const armorThreat = enemies.some(unit => (unit.type as any) !== ObjectType.Infantry && !unit.rules.harvester &&
            !!estimatedCombatWeapons(unit, game)[0] && home.distanceTo(new Vector2(unit.tile.rx, unit.tile.ry)) <= sp(game, player.name, 'defense.minerArmorWarningRadius'));
        const miners = game.getVisibleUnits(player.name, "self", rules => rules.harvester && rules.crusher)
            .map(id => game.getUnitData(id)).filter((unit): unit is UnitData => !!unit && unit.canMove && !unit.isWarpedOut);
        let miner = this.active ? miners.find(unit => unit.id === this.active!.id) : undefined;
        if (this.active && !miner) {
            this.active = undefined;
            this.nextDefenceAt = tick + sp(game, player.name, 'defense.minerDefenseCooldownTicks');
        }
        if (!this.active && tick >= this.nextDefenceAt && approaching.length >= sp(game, player.name, 'defense.minerDefenseInfantryCount') && !armorThreat) {
            miner = miners.filter(unit => unit.hitPoints >= unit.maxHitPoints * sp(game, player.name, 'defense.minerDefenseStartHpRatio') &&
                home.distanceTo(new Vector2(unit.tile.rx, unit.tile.ry)) <= sp(game, player.name, 'defense.minerDefenseLeashRadius')).sort((a, b) => a.id - b.id)[0];
            if (miner) this.active = { id: miner.id, until: tick + sp(game, player.name, 'defense.minerDefenseDurationTicks'), lastOrder: -Infinity };
        }
        if (this.active && miner) {
            let destination: Vector2 | null = null;
            if (tick < this.active.until && !armorThreat && approaching.length >= sp(game, player.name, 'defense.minerDefenseContinueCount') && miner.hitPoints >= miner.maxHitPoints * sp(game, player.name, 'defense.minerDefenseContinueHpRatio') &&
                home.distanceTo(new Vector2(miner.tile.rx, miner.tile.ry)) <= sp(game, player.name, 'defense.minerDefenseLeashRadius')) {
                destination = getInfantryCrushPoint(miner, enemies, game.mapApi, game);
                if (!destination) {
                    const center = new Vector2(approaching.reduce((sum, unit) => sum + unit.tile.rx, 0) / approaching.length,
                        approaching.reduce((sum, unit) => sum + unit.tile.ry, 0) / approaching.length);
                    const forward = center.sub(home);
                    if (forward.length() > 10) forward.multiplyScalar(10 / forward.length());
                    destination = home.clone().add(forward);
                    destination.set(Math.round(destination.x), Math.round(destination.y));
                }
            }
            if (!destination) {
                // Only known ore is a legal Gather target. Docking is a fallback when
                // no resource tile remains visible; the engine handles unloading.
                const ore = game.mapApi.getAllTilesResourceData().filter(resource => game.mapApi.isVisibleTile(resource.tile, player.name) &&
                    resource.ore + resource.gems > 0).sort((a, b) =>
                    (a.tile.rx - miner!.tile.rx) ** 2 + (a.tile.ry - miner!.tile.ry) ** 2 -
                    ((b.tile.rx - miner!.tile.rx) ** 2 + (b.tile.ry - miner!.tile.ry) ** 2))[0];
                if (ore) player.actions.orderUnits([miner.id], OrderType.Gather, ore.tile.rx, ore.tile.ry);
                else {
                    const refinery = game.getVisibleUnits(player.name, "self", rules => rules.refinery)[0];
                    if (refinery !== undefined) player.actions.orderUnits([miner.id], OrderType.Dock, refinery);
                }
                this.active = undefined;
                this.nextDefenceAt = tick + sp(game, player.name, 'defense.minerDefenseCooldownTicks');
            } else if (tick - this.active.lastOrder >= 18 &&
                (miner.isIdle || !this.active.destination?.equals(destination))) {
                player.actions.orderUnits([miner.id], OrderType.Move, destination.x, destination.y);
                this.active.lastOrder = tick;
                this.active.destination = destination;
            }
        }

        // Harvester safety: if an endangered harvester (< 50% HP) is under direct hostile threat, dock at nearest safe refinery
        if (tick % 30 === 0) {
            const allMiners = game.getVisibleUnits(player.name, "self", rules => rules.harvester)
                .map(id => game.getUnitData(id)).filter((unit): unit is UnitData => !!unit && unit.canMove && !unit.isWarpedOut);
            for (const m of allMiners) {
                if (m.hitPoints < m.maxHitPoints * sp(game, player.name, 'defense.minerRetreatHpRatio')) {
                    const nearbyHostiles = enemies.filter(e => e.rules.isSelectableCombatant && !e.rules.harvester &&
                        new Vector2(e.tile.rx, e.tile.ry).distanceTo(new Vector2(m.tile.rx, m.tile.ry)) <= sp(game, player.name, 'defense.minerRetreatThreatRadius'));
                    if (nearbyHostiles.length > 0) {
                        const refinery = game.getVisibleUnits(player.name, "self", rules => rules.refinery)
                            .map(id => game.getUnitData(id)).filter((unit): unit is UnitData => !!unit && !enemies.some(enemy =>
                                enemy.rules.isSelectableCombatant && !enemy.rules.harvester &&
                                (enemy.tile.rx - unit.tile.rx) ** 2 + (enemy.tile.ry - unit.tile.ry) ** 2 <= sp(game, player.name, 'defense.safeRefineryThreatRadius') ** 2))
                            .sort((a, b) => (a.tile.rx - m.tile.rx) ** 2 + (a.tile.ry - m.tile.ry) ** 2 -
                                ((b.tile.rx - m.tile.rx) ** 2 + (b.tile.ry - m.tile.ry) ** 2) || a.id - b.id)[0];
                        if (refinery) {
                            player.actions.orderUnits([m.id], OrderType.Dock, refinery.id);
                        }
                    }
                }
            }

            // Active Gem Prioritization & Multi-Patch Harvester Balancing
            distributeBrutalMiners(game, player.name, player.actions, allMiners, enemies, this.gemOrderMemory, this.active?.id);
        }
    }
}
