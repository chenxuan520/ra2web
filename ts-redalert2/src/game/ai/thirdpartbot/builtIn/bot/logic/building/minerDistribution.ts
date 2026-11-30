import { sp } from "../../strategy/params";
import { GameApi, OrderType, UnitData, Vector2 } from "../../../game-api";
import { getVisibleResourcePatches } from "./baseStretchPlacement";
import { getKnownEnemyBuildings } from "../common/enemyIntel";

export type MinerOrderMemory = Map<number, { tick: number; activeSwitch: boolean }>;

/**
 * Actively guide healthy Brutal harvesters to double-income Gem fields:
 * - Idle harvesters redirect to the nearest reachable safe gem tile (bounded to once per 90 ticks).
 * - Non-idle real-engine harvesters actively digging normal ore (`ore > 0 && gems === 0`) with light cargo
 *   (`<= 5` bails) switch to safe visible gems (bounded to once per 420 ticks so travel is never interrupted).
 * - Multi-patch load balancing spreads overcrowded low-cargo miners across empty served patches.
 */
export function distributeBrutalMiners(
    game: GameApi,
    playerName: string,
    actions: { orderUnits(ids: number[], order: OrderType, x?: any, y?: any): void },
    allMiners: UnitData[],
    enemies: UnitData[],
    orderMemory: MinerOrderMemory,
    excludedMinerId?: number,
): void {
    if (!allMiners.length || !game.mapApi?.getAllTilesResourceData || !game.mapApi?.isVisibleTile) {
        return;
    }
    const tick = game.getCurrentTick();
    const liveIds = new Set(allMiners.map((m) => m.id));
    for (const id of orderMemory.keys()) {
        if (!liveIds.has(id)) orderMemory.delete(id);
    }

    const playerData = game.getPlayerData(playerName);
    const home = playerData.startLocation;
    const refineries = game
        .getVisibleUnits(playerName, "self", (r) => r.refinery)
        .map((id) => game.getUnitData(id))
        .filter((u): u is UnitData => !!u && !!u.tile);

    const enemyCombatants = enemies.filter((e) => e.rules.isSelectableCombatant);
    const knownEnemyBuildings = game.getPlayers ? getKnownEnemyBuildings(game, playerName) : [];
    const gemHomeRadius = sp(game, playerName, "economy.gemHomeRadius");
    const gemRefineryRadius = sp(game, playerName, "economy.gemRefineryRadius");
    const gemThreatRadius = sp(game, playerName, "economy.gemThreatRadius");
    const minHpRatio = sp(game, playerName, "economy.gemMinerHpRatio");

    // Only slow non-teleporting War Miners (`HARV`) suffer two-way travel starvation when alone;
    // Chrono Miners (`CMIN`) teleport back to the refinery in 0 travel ticks!
    const soleSlowMiner = allMiners.length === 1 && allMiners[0].name === "HARV";
    const effectiveHomeGemRadius = soleSlowMiner ? 34 : gemHomeRadius;
    const effectiveRefineryGemRadius = soleSlowMiner ? 26 : gemRefineryRadius;

    const gemResources = game.mapApi
        .getAllTilesResourceData()
        .filter(
            (res) =>
                game.mapApi.isVisibleTile(res.tile, playerName) &&
                res.gems > 0 &&
                (home.distanceTo(new Vector2(res.tile.rx, res.tile.ry)) <= effectiveHomeGemRadius ||
                    refineries.some(
                        (ref) =>
                            new Vector2(ref.tile.rx, ref.tile.ry).distanceTo(new Vector2(res.tile.rx, res.tile.ry)) <=
                            effectiveRefineryGemRadius,
                    )) &&
                !enemyCombatants.some(
                    (e) => (e.tile.rx - res.tile.rx) ** 2 + (e.tile.ry - res.tile.ry) ** 2 <= gemThreatRadius ** 2,
                ) &&
                !knownEnemyBuildings.some(
                    (b) => (b.tile.rx - res.tile.rx) ** 2 + (b.tile.ry - res.tile.ry) ** 2 <= 22 * 22,
                ),
        );

    const maxAllowedPathLen = soleSlowMiner ? 38 : 52;
    const isReachable = (m: UnitData, targetTile: any): boolean => {
        if (!game.mapApi.findPath || m.rules.speedType === undefined) return true;
        const path = game.mapApi.findPath(
            m.rules.speedType,
            { tile: m.tile, onBridge: !!m.onBridge },
            { tile: targetTile, onBridge: false },
            { bestEffort: false, maxExpandedNodes: 512 },
        );
        return (
            path.length > 0 &&
            path.length <= maxAllowedPathLen &&
            path.some((node) => node.tile.rx === targetTile.rx && node.tile.ry === targetTile.ry)
        );
    };

    const isNearRefineryDock = (m: UnitData): boolean =>
        refineries.some((ref) => (ref.tile.rx - m.tile.rx) ** 2 + (ref.tile.ry - m.tile.ry) ** 2 <= 16);

    if (gemResources.length > 0) {
        const desiredGemMiners = Math.min(gemResources.length, Math.max(1, Math.ceil(allMiners.length * 0.75)));
        let activeGemMiners = 0;
        const claimedGemTiles = new Set<string>();

        for (const m of allMiners) {
            const currentTileRes = game.mapApi.getTileResourceData?.(m.tile);
            if ((currentTileRes && currentTileRes.gems > 0) || (m.harvestedGems ?? 0) > 0) {
                activeGemMiners++;
                if (currentTileRes && currentTileRes.gems > 0) {
                    claimedGemTiles.add(`${m.tile.rx},${m.tile.ry}`);
                }
            }
        }

        const sortedMiners = [...allMiners].sort((a, b) => a.id - b.id);
        for (const m of sortedMiners) {
            if (m.id === excludedMinerId || m.hitPoints < m.maxHitPoints * minHpRatio) continue;
            const currentTileRes = game.mapApi.getTileResourceData?.(m.tile);
            const isMiningGems = Boolean(currentTileRes && currentTileRes.gems > 0);
            if (isMiningGems) continue;

            // Real-engine active switch: miner is non-idle because HarvesterTrait auto-sent it to dig normal ore
            const bails = (m.harvestedOre ?? 0) + (m.harvestedGems ?? 0);
            const isDiggingNormalOre =
                !m.isIdle &&
                typeof m.harvestedOre === "number" &&
                Boolean(currentTileRes && currentTileRes.ore > 0 && currentTileRes.gems === 0) &&
                bails <= 5 &&
                !isNearRefineryDock(m) &&
                activeGemMiners < desiredGemMiners;

            if (!m.isIdle && !isDiggingNormalOre) continue;

            const prev = orderMemory.get(m.id);
            const cooldown = prev?.activeSwitch && !m.isIdle ? 420 : 90;
            if (prev && tick - prev.tick < cooldown) continue;

            const mPos = new Vector2(m.tile.rx, m.tile.ry);
            const targetGem = [...gemResources]
                .sort((a, b) => {
                    const aClaimed = claimedGemTiles.has(`${a.tile.rx},${a.tile.ry}`) ? 1 : 0;
                    const bClaimed = claimedGemTiles.has(`${b.tile.rx},${b.tile.ry}`) ? 1 : 0;
                    if (aClaimed !== bClaimed) return aClaimed - bClaimed;
                    return (
                        mPos.distanceToSquared(new Vector2(a.tile.rx, a.tile.ry)) -
                            mPos.distanceToSquared(new Vector2(b.tile.rx, b.tile.ry)) ||
                        a.tile.rx - b.tile.rx ||
                        a.tile.ry - b.tile.ry
                    );
                })
                .find((res) => isReachable(m, res.tile));

            if (targetGem) {
                actions.orderUnits([m.id], OrderType.Gather, targetGem.tile.rx, targetGem.tile.ry);
                orderMemory.set(m.id, { tick, activeSwitch: !m.isIdle });
                claimedGemTiles.add(`${targetGem.tile.rx},${targetGem.tile.ry}`);
                activeGemMiners++;
            }
        }
    }

    // Multi-patch load balancing when >= 3 miners and >= 2 safe served patches exist
    if (allMiners.length >= 3) {
        const patches = getVisibleResourcePatches(game, playerData).filter((p) => p.isSafe && p.isServed);
        if (patches.length >= 2) {
            const countOnPatch = new Map<string, UnitData[]>();
            for (const p of patches) countOnPatch.set(p.id, []);
            for (const m of allMiners) {
                const nearest = patches
                    .map((p) => ({
                        p,
                        d: Math.min(...p.tiles.map((t) => (t.tile.rx - m.tile.rx) ** 2 + (t.tile.ry - m.tile.ry) ** 2)),
                    }))
                    .filter((x) => x.d <= 64)
                    .sort((a, b) => a.d - b.d)[0];
                if (nearest) countOnPatch.get(nearest.p.id)!.push(m);
            }
            const emptyPatch = patches.find((p) => (countOnPatch.get(p.id)?.length ?? 0) === 0);
            const crowdedEntry = [...countOnPatch.entries()]
                .filter(([, list]) => list.length >= 3)
                .sort((a, b) => b[1].length - a[1].length)[0];
            if (emptyPatch && crowdedEntry) {
                const candidateMiner = [...crowdedEntry[1]]
                    .sort((a, b) => a.id - b.id)
                    .find((m) => {
                        if (m.id === excludedMinerId || m.hitPoints < m.maxHitPoints * minHpRatio) return false;
                        const prev = orderMemory.get(m.id);
                        if (prev && tick - prev.tick < 450) return false;
                        const bails = (m.harvestedOre ?? 0) + (m.harvestedGems ?? 0);
                        return typeof m.harvestedOre === "number" && bails <= 4 && !isNearRefineryDock(m);
                    });
                const bestTile = emptyPatch.tiles.find((t) => candidateMiner && isReachable(candidateMiner, t.tile));
                if (candidateMiner && bestTile) {
                    actions.orderUnits([candidateMiner.id], OrderType.Gather, bestTile.tile.rx, bestTile.tile.ry);
                    orderMemory.set(candidateMiner.id, { tick, activeSwitch: true });
                }
            }
        }
    }

    // Long-war ore depletion migration: when all served home patches run dry, guide idle empty miners
    // to safe secondary/tertiary visible ore or gem patches across the map (up to 72-tile path).
    if (tick >= 6000) {
        const allSafePatches = getVisibleResourcePatches(game, playerData).filter(
            (p) =>
                p.isSafe &&
                p.oreValue + p.gemValue >= 400 &&
                !knownEnemyBuildings.some((b) => (b.tile.rx - p.center.x) ** 2 + (b.tile.ry - p.center.y) ** 2 <= 22 * 22),
        );
        const servedValue = allSafePatches
            .filter((p) => p.isServed)
            .reduce((sum, p) => sum + p.oreValue + p.gemValue, 0);
        if (servedValue < 800 && allSafePatches.length > 0) {
            const expansionPatches = [...allSafePatches]
                .filter((p) => !p.isServed)
                .sort((a, b) => Number(b.isGem) - Number(a.isGem) || a.distToStart - b.distToStart || a.id.localeCompare(b.id));
            if (expansionPatches.length > 0) {
                const isLongReachable = (m: UnitData, targetTile: any): boolean => {
                    if (!game.mapApi.findPath || m.rules.speedType === undefined) return true;
                    const path = game.mapApi.findPath(
                        m.rules.speedType,
                        { tile: m.tile, onBridge: !!m.onBridge },
                        { tile: targetTile, onBridge: false },
                        { bestEffort: false, maxExpandedNodes: 1024 },
                    );
                    return (
                        path.length > 0 &&
                        path.length <= 72 &&
                        path.some((node) => node.tile.rx === targetTile.rx && node.tile.ry === targetTile.ry)
                    );
                };
                for (const m of [...allMiners].sort((a, b) => a.id - b.id)) {
                    if (m.id === excludedMinerId || !m.isIdle || m.hitPoints < m.maxHitPoints * minHpRatio) continue;
                    const bails = (m.harvestedOre ?? 0) + (m.harvestedGems ?? 0);
                    if (bails > 0 || isNearRefineryDock(m)) continue;
                    const prev = orderMemory.get(m.id);
                    if (prev && tick - prev.tick < 240) continue;
                    for (const patch of expansionPatches) {
                        const dest = patch.tiles.find((t) => isLongReachable(m, t.tile));
                        if (dest) {
                            actions.orderUnits([m.id], OrderType.Gather, dest.tile.rx, dest.tile.ry);
                            orderMemory.set(m.id, { tick, activeSwitch: false });
                            break;
                        }
                    }
                }
            }
        }
    }
}
