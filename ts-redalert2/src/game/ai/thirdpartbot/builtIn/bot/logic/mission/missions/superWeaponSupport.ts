import { isObservedLivingUnit } from "../../common/observedUnit";
import { GameApi, LandType, ObjectType, OrderType, SpeedType, SuperWeaponStatus, SuperWeaponType, Tile, UnitData, Vector2, ZoneType } from "../../../../game-api";
import { SupabotContext } from "../../common/context";
import { isOwnedByNeutral } from "../../common/utils";
import { getKnownEnemyBuildings } from "../../common/enemyIntel";

const posOf = (u: { tile: { rx: number; ry: number } }) => new Vector2(u.tile.rx, u.tile.ry);

/**
 * Brutal SuperWeapon Tactical Controller:
 * Fires ready offensive/tactical superweapons that were previously built for $2500-$5000 and left unused:
 * - MultiMissile (Nuclear Strike) & LightningStorm (Weather Storm):
 *   Convolves known/visible enemy base structures & dense armor to strike the highest-value cluster
 *   while strictly avoiding friendly units/structures.
 * - IronCurtain:
 *   Casts 3x3 invulnerability on >= 3 engaging friendly non-organic combat vehicles (avoiding friendly infantry!).
 * - ChronoSphere:
 *   1) Sinks >= 2 clustered enemy tanks straight into visible water (instant kill), OR
 *   2) Telefrags >= 2 enemy tanks directly onto another distant enemy tank cluster!
 */
export class SuperWeaponSupport {
    private lastCheckTick = -Infinity;

    onAiUpdate(context: SupabotContext): void {
        if (context.difficulty !== "brutal") return;
        const { game, player } = context;
        const tick = game.getCurrentTick();
        if (tick < this.lastCheckTick + 30) return;
        this.lastCheckTick = tick;

        const allSw = game.getAllSuperWeaponData();
        const imminentEnemySw = allSw.some(
            (w) =>
                w.playerName !== player.name &&
                !game.areAlliedPlayers?.(player.name, w.playerName) &&
                (Number(w.type) === SuperWeaponType.MultiMissile || Number(w.type) === SuperWeaponType.LightningStorm) &&
                (Number(w.status) === SuperWeaponStatus.Ready || (typeof w.timerSeconds === "number" && w.timerSeconds > 0 && w.timerSeconds <= 7)),
        );
        if (imminentEnemySw) {
            const coreBlds = game
                .getVisibleUnits(player.name, "self", (r) => r.constructionYard || r.weaponsFactory)
                .map((id) => game.getUnitData(id))
                .filter((b): b is UnitData => !!b && !!b.tile);
            if (coreBlds.length > 0) {
                const clumpedIdleTanks = game
                    .getVisibleUnits(player.name, "self", (r) => r.type === ObjectType.Vehicle && r.isSelectableCombatant && !r.harvester)
                    .map((id) => game.getUnitData(id))
                    .filter(
                        (u): u is UnitData =>
                            !!u &&
                            !!u.tile &&
                            Boolean(u.isIdle) &&
                            coreBlds.some((b) => posOf(u).distanceTo(posOf(b)) <= 6),
                    );
                if (clumpedIdleTanks.length >= 3) {
                    player.actions.orderUnits(
                        clumpedIdleTanks.map((u) => u.id),
                        OrderType.Scatter,
                    );
                }
            }
        }

        const readyList = allSw
            .filter((w) => w.playerName === player.name && Number(w.status) === SuperWeaponStatus.Ready);
        if (readyList.length === 0) return;

        for (const sw of readyList) {
            const swType = Number(sw.type);
            if (swType === SuperWeaponType.MultiMissile || swType === SuperWeaponType.LightningStorm) {
                const targetTile = this.selectMassDestructionTile(game, player.name);
                if (targetTile) {
                    player.actions.activateSuperWeapon(swType, targetTile);
                    return;
                }
            } else if (swType === SuperWeaponType.IronCurtain) {
                const targetTile = this.selectIronCurtainTile(game, player.name);
                if (targetTile) {
                    player.actions.activateSuperWeapon(swType, targetTile);
                    return;
                }
            } else if (swType === SuperWeaponType.ChronoSphere) {
                const pair = this.selectChronoSphereTiles(game, player.name);
                if (pair) {
                    player.actions.activateSuperWeapon(swType, pair.source, pair.dest);
                    return;
                }
            }
        }
    }

    private selectMassDestructionTile(game: GameApi, playerName: string): Tile | undefined {
        const allies = game
            .getVisibleUnits(playerName, "allied")
            .map((id) => game.getUnitData(id))
            .filter((u): u is UnitData => !!u && !!u.tile);

        const knownBuildings = getKnownEnemyBuildings(game, playerName);
        const visibleEnemies = game
            .getVisibleUnits(playerName, "enemy")
            .map((id) => game.getUnitData(id))
            .filter((u): u is UnitData => isObservedLivingUnit(u) && !isOwnedByNeutral(u));

        type TargetItem = { rx: number; ry: number; weight: number };
        const items: TargetItem[] = [];

        for (const b of knownBuildings) {
            const cx = b.tile.rx + Math.floor((b.foundation.width ?? 2) / 2);
            const cy = b.tile.ry + Math.floor((b.foundation.height ?? 2) / 2);
            let weight = b.rules.cost ?? 1000;
            if (b.rules.superWeapon) weight += 3000;
            else if (b.rules.constructionYard) weight += 2500;
            else if (b.rules.weaponsFactory) weight += 2200;
            else if (b.name === "NATECH" || b.name === "GATECH") weight += 1800;
            else if (b.rules.refinery) weight += 1200;
            items.push({ rx: cx, ry: cy, weight });
        }

        for (const u of visibleEnemies) {
            if ((u.type as any) === ObjectType.Building) continue;
            if (u.zone === ZoneType.Air) continue;
            items.push({ rx: u.tile.rx, ry: u.tile.ry, weight: (u.rules.cost ?? 500) * 0.8 });
        }

        if (items.length === 0) return undefined;

        let bestTile: Tile | undefined;
        let bestScore = 1500; // Minimum value threshold so we don't nuke a lone scout dog

        for (const center of items) {
            const tile = game.mapApi.getTile(center.rx, center.ry);
            if (!tile) continue;
            // Never nuke within 9 tiles of friendly units or buildings
            const hitsFriendlies = allies.some(
                (a) => (a.tile.rx - center.rx) ** 2 + (a.tile.ry - center.ry) ** 2 <= 81,
            );
            if (hitsFriendlies) continue;

            let score = 0;
            for (const other of items) {
                const dSq = (other.rx - center.rx) ** 2 + (other.ry - center.ry) ** 2;
                if (dSq <= 25) {
                    score += other.weight * (1 - Math.sqrt(dSq) / 7);
                }
            }
            if (score > bestScore) {
                bestScore = score;
                bestTile = tile;
            }
        }

        return bestTile;
    }

    private selectIronCurtainTile(game: GameApi, playerName: string): Tile | undefined {
        const ownUnits = game
            .getVisibleUnits(playerName, "self")
            .map((id) => game.getUnitData(id))
            .filter((u): u is UnitData => !!u && !!u.tile && (u.hitPoints ?? 0) > 0 && !u.isWarpedOut);

        const enemies = game
            .getVisibleUnits(playerName, "enemy")
            .map((id) => game.getUnitData(id))
            .filter((u): u is UnitData => isObservedLivingUnit(u) && !isOwnedByNeutral(u));

        if (enemies.length === 0) return undefined;

        const ownTanks = ownUnits.filter(
            (u) =>
                (u.type as any) === ObjectType.Vehicle &&
                u.zone !== ZoneType.Air &&
                !u.rules.harvester &&
                !u.rules.organic &&
                Boolean(u.primaryWeapon || u.secondaryWeapon),
        );
        const ownOrganic = ownUnits.filter((u) => (u.type as any) === ObjectType.Infantry || Boolean(u.rules.organic));

        let bestTile: Tile | undefined;
        let bestScore = 2200; // At least ~3 Rhino/Grizzly tanks or 2 Apocalypse tanks in active combat

        for (const anchor of ownTanks) {
            // Must be actively engaging or breaching within 9 tiles of enemy forces/structures
            const inCombat = enemies.some((e) => posOf(e).distanceTo(posOf(anchor)) <= 9);
            if (!inCombat) continue;

            const cx = anchor.tile.rx;
            const cy = anchor.tile.ry;
            const tile = game.mapApi.getTile(cx, cy);
            if (!tile) continue;

            // Never cast Iron Curtain on a 3x3 box containing friendly infantry (Iron Curtain kills organic units!)
            const killsOwnInfantry = ownOrganic.some(
                (inf) => Math.abs(inf.tile.rx - cx) <= 1 && Math.abs(inf.tile.ry - cy) <= 1,
            );
            if (killsOwnInfantry) continue;

            let score = 0;
            let count = 0;
            for (const t of ownTanks) {
                if (Math.abs(t.tile.rx - cx) <= 1 && Math.abs(t.tile.ry - cy) <= 1) {
                    count++;
                    score += t.rules.cost ?? 800;
                }
            }
            if (count >= 3 || score >= 2800) {
                if (score > bestScore) {
                    bestScore = score;
                    bestTile = tile;
                }
            }
        }

        if (bestTile) return bestTile;

        const criticalCoreBldg = ownUnits
            .filter(
                (u) =>
                    (u.type as any) === ObjectType.Building &&
                    Boolean(u.rules.constructionYard || u.rules.weaponsFactory) &&
                    (u.maxHitPoints ?? 0) > 0 &&
                    u.hitPoints < u.maxHitPoints * 0.52 &&
                    enemies.some((e) => posOf(e).distanceTo(posOf(u)) <= 10),
            )
            .sort((a, b) => a.hitPoints / a.maxHitPoints - b.hitPoints / b.maxHitPoints)[0];
        if (criticalCoreBldg) {
            return game.mapApi.getTile(criticalCoreBldg.tile.rx, criticalCoreBldg.tile.ry);
        }

        return bestTile;
    }

    private selectChronoSphereTiles(game: GameApi, playerName: string): { source: Tile; dest: Tile } | undefined {
        const ownUnits = game
            .getVisibleUnits(playerName, "allied")
            .map((id) => game.getUnitData(id))
            .filter((u): u is UnitData => !!u && !!u.tile);

        const enemyVehicles = game
            .getVisibleUnits(playerName, "enemy")
            .map((id) => game.getUnitData(id))
            .filter(
                (u): u is UnitData =>
                    isObservedLivingUnit(u) &&
                    !isOwnedByNeutral(u) &&
                    ((u.type as any) === ObjectType.Vehicle || u.rules?.type === ObjectType.Vehicle) &&
                    u.zone !== ZoneType.Air &&
                    !u.onBridge,
            );

        if (enemyVehicles.length < 2) return undefined;

        // Find best 3x3 cluster of >= 2 enemy ground vehicles with zero friendly units inside
        let bestSource: Tile | undefined;
        let bestCluster: UnitData[] = [];
        let bestValue = 1300;

        for (const anchor of enemyVehicles) {
            const cx = anchor.tile.rx;
            const cy = anchor.tile.ry;
            const tile = game.mapApi.getTile(cx, cy);
            if (!tile) continue;

            const touchesAlly = ownUnits.some(
                (a) => Math.abs(a.tile.rx - cx) <= 1 && Math.abs(a.tile.ry - cy) <= 1,
            );
            if (touchesAlly) continue;

            const group = enemyVehicles.filter(
                (e) => Math.abs(e.tile.rx - cx) <= 1 && Math.abs(e.tile.ry - cy) <= 1,
            );
            const value = group.reduce((sum, e) => sum + (e.rules.cost ?? 800), 0);
            if (group.length >= 2 && value > bestValue) {
                bestValue = value;
                bestSource = tile;
                bestCluster = group;
            }
        }

        if (!bestSource) return undefined;

        // Option 1: Sink enemy tank cluster into a visible 3x3 water patch (instant 100% kill!)
        const mapSize = game.mapApi.getRealMapSize?.();
        if (mapSize && game.mapApi.isVisibleTile) {
            for (let x = 3; x < mapSize.width - 3; x += 4) {
                for (let y = 3; y < mapSize.height - 3; y += 4) {
                    const centerTile = game.mapApi.getTile(x, y);
                    if (!centerTile || !game.mapApi.isVisibleTile(centerTile, playerName)) continue;
                    let allPureWater = true;
                    for (let dx = -1; dx <= 1 && allPureWater; dx++) {
                        for (let dy = -1; dy <= 1 && allPureWater; dy++) {
                            const wt = game.mapApi.getTile(x + dx, y + dy);
                            if (
                                !wt ||
                                wt.landType !== LandType.Water ||
                                game.mapApi.hasBridgeOnTile?.(wt) ||
                                (game.mapApi.isPassableTile && game.mapApi.isPassableTile(wt, SpeedType.Track, false, false))
                            ) {
                                allPureWater = false;
                            }
                        }
                    }
                    if (allPureWater) {
                        return { source: bestSource, dest: centerTile };
                    }
                }
            }
        }

        // Option 2 (Dry land maps): Telefrag another enemy vehicle outside the 3x3 source box!
        const clusterIds = new Set(bestCluster.map((u) => u.id));
        const telefragVictim = enemyVehicles
            .filter(
                (e) =>
                    !clusterIds.has(e.id) &&
                    (Math.abs(e.tile.rx - bestSource!.rx) > 3 || Math.abs(e.tile.ry - bestSource!.ry) > 3) &&
                    !ownUnits.some((a) => Math.abs(a.tile.rx - e.tile.rx) <= 2 && Math.abs(a.tile.ry - e.tile.ry) <= 2),
            )
            .sort((a, b) => (b.rules.cost ?? 700) - (a.rules.cost ?? 700) || a.id - b.id)[0];

        if (telefragVictim) {
            const destTile = game.mapApi.getTile(telefragVictim.tile.rx, telefragVictim.tile.ry);
            if (destTile) {
                return { source: bestSource, dest: destTile };
            }
        }

        return undefined;
    }
}
