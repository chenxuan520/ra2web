import { sp } from "../../strategy/params";
import { GameApi, OrderType, UnitData, Vector2 } from "../../../game-api";
import { getVisibleResourcePatches, scoreResourcePatchUtility } from "./baseStretchPlacement";
import { getKnownEnemyBuildings } from "../common/enemyIntel";

export type MinerOrderMemory = Map<number, { tick: number; activeSwitch: boolean }>;

const lastCashBridgeDumpTickByPlayer = new WeakMap<GameApi, Map<string, number>>();

/**
 * Risk-Distance-Yield Balanced Harvester Dispatcher (`储量价值 ÷ 往返路程 - 动态危险度`):
 * - Evaluates visible Gem and Gold Ore patches using `scoreResourcePatchUtility` (incorporating
 *   `BattlefieldField` enemy movement vectors, 45s miner ambush heat-memory, remaining richness,
 *   and `HARV` vs `CMIN` round-trip travel physics) instead of blindly chasing dangerous/distant gems!
 * - Preserves uninterrupted harvester transit (`never redirecting non-idle miners in open ground`).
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

    const enemyCombatants = enemies.filter((e) => e.rules.isSelectableCombatant && e.name !== "DOG" && e.name !== "ADOG");
    const knownEnemyBuildings = game.getPlayers ? getKnownEnemyBuildings(game, playerName) : [];
    const gemHomeRadius = sp(game, playerName, "economy.gemHomeRadius");
    const gemRefineryRadius = sp(game, playerName, "economy.gemRefineryRadius");
    const gemThreatRadius = sp(game, playerName, "economy.gemThreatRadius");
    const minHpRatio = sp(game, playerName, "economy.gemMinerHpRatio");

    const soleSlowMiner = allMiners.length === 1 && allMiners[0].name === "HARV";
    const effectiveHomeGemRadius = soleSlowMiner ? 34 : gemHomeRadius;
    const effectiveRefineryGemRadius = soleSlowMiner ? 26 : gemRefineryRadius;

    const patches = getVisibleResourcePatches(game, playerData);
    const bestHomeOreUtility = patches
        .filter((p) => !p.isGem && p.isSafe && p.distToRefinery <= 14)
        .reduce((best, p) => Math.max(best, scoreResourcePatchUtility(p, 0, false)), 0);

    // Filter candidate Gem patches by unified Risk-Distance-Yield Utility:
    // Reject gems that are actively enemy-occupied (`dangerScore >= 55`), nearly depleted (`< $150`),
    // or beyond viable round-trip distance vs adjacent lush Gold Ore!
    const highUtilityGemPatchTileKeys = new Set<string>();
    for (const p of patches) {
        if (p.gemValue < 150 || !p.isSafe || p.dangerScore >= 55) continue;
        const anyChrono = allMiners.some((m) => m.name === "CMIN");
        const gemUtil = scoreResourcePatchUtility(p, 0, anyChrono);
        if (bestHomeOreUtility > 0 && gemUtil < bestHomeOreUtility * 0.78) continue;
        for (const t of p.tiles) {
            if (t.gems > 0) highUtilityGemPatchTileKeys.add(`${t.tile.rx},${t.tile.ry}`);
        }
    }

    const gemResources = game.mapApi
        .getAllTilesResourceData()
        .filter(
            (res) =>
                game.mapApi.isVisibleTile(res.tile, playerName) &&
                res.gems > 0 &&
                highUtilityGemPatchTileKeys.has(`${res.tile.rx},${res.tile.ry}`) &&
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

    // 0. Pro Manual Cash-Bridge Dump (`兰博手动控牛：仅在<$80真卡钱时让几乎满载的超时空矿车瞬移或贴门矿车秒倒！`)
    // NEVER pull a walking `HARV` >5 tiles off the ore field (which previously doubled round-trip walking time)!
    if (tick >= 1800 && playerData.credits < 80 && refineries.length > 0) {
        let dumpByPlayer = lastCashBridgeDumpTickByPlayer.get(game);
        if (!dumpByPlayer) {
            dumpByPlayer = new Map();
            lastCashBridgeDumpTickByPlayer.set(game, dumpByPlayer);
        }
        const prevGlobalDump = dumpByPlayer.get(playerName) ?? -Infinity;
        const anyAlreadyDocking = allMiners.some((m) => isNearRefineryDock(m));
        if (!anyAlreadyDocking && (tick < prevGlobalDump || tick - prevGlobalDump >= 450)) {
            let bestPair: { miner: UnitData; ref: UnitData; score: number } | undefined;
            for (const m of allMiners) {
                if (m.id === excludedMinerId) continue;
                const prev = orderMemory.get(m.id);
                if (prev && tick - prev.tick < 600) continue;
                const isChrono = m.name === "CMIN";
                const cargoCash = (m.harvestedOre ?? 0) * 25 + (m.harvestedGems ?? 0) * 50;
                // Require >= 75% cargo (`$375+` for $500 CMIN; `$750+` for $1000 HARV already within 5.5 tiles!)
                if (cargoCash < (isChrono ? 375 : 750)) continue;
                for (const ref of refineries) {
                    const occupied = allMiners.some(
                        (o) => o.id !== m.id && (o.tile.rx - ref.tile.rx) ** 2 + (o.tile.ry - ref.tile.ry) ** 2 <= 12,
                    );
                    if (occupied) continue;
                    const dist = Math.hypot(m.tile.rx - ref.tile.rx, m.tile.ry - ref.tile.ry);
                    if (!isChrono && dist > 5.5) continue;
                    if (isChrono && dist > 45) continue;
                    const score = cargoCash - dist * 10;
                    if (!bestPair || score > bestPair.score) {
                        bestPair = { miner: m, ref, score };
                    }
                }
            }
            if (bestPair) {
                actions.orderUnits([bestPair.miner.id], OrderType.Dock, bestPair.ref.id);
                orderMemory.set(bestPair.miner.id, { tick, activeSwitch: true });
                dumpByPlayer.set(playerName, tick);
                return;
            }
        }
    }

    // 1. Utility-filtered Gem allocation (capped at 75% of fleet, never interrupting mid-road travel)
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

    // 3. Multi-patch load balancing when >= 3 miners and >= 2 safe served patches exist
    if (allMiners.length >= 3) {
        const servedPatches = patches.filter((p) => p.isSafe && p.dangerScore < 35 && p.isServed);
        if (servedPatches.length >= 2) {
            const countOnPatch = new Map<string, UnitData[]>();
            for (const p of servedPatches) countOnPatch.set(p.id, []);
            for (const m of allMiners) {
                const nearest = servedPatches
                    .map((p) => ({
                        p,
                        d: Math.min(...p.tiles.map((t) => (t.tile.rx - m.tile.rx) ** 2 + (t.tile.ry - m.tile.ry) ** 2)),
                    }))
                    .filter((x) => x.d <= 64)
                    .sort((a, b) => a.d - b.d)[0];
                if (nearest) countOnPatch.get(nearest.p.id)!.push(m);
            }
            const underServedPatch = servedPatches
                .filter((p) => (countOnPatch.get(p.id)?.length ?? 0) <= (allMiners.length >= 6 ? 1 : 0))
                .sort((a, b) => (countOnPatch.get(a.id)?.length ?? 0) - (countOnPatch.get(b.id)?.length ?? 0))[0];
            const crowdedEntry = [...countOnPatch.entries()]
                .filter(([, list]) => list.length >= 3)
                .sort((a, b) => b[1].length - a[1].length)[0];
            if (underServedPatch && crowdedEntry) {
                const candidateMiner = [...crowdedEntry[1]]
                    .sort((a, b) => a.id - b.id)
                    .find((m) => {
                        if (m.id === excludedMinerId || m.hitPoints < m.maxHitPoints * minHpRatio) return false;
                        const prev = orderMemory.get(m.id);
                        if (prev && tick - prev.tick < 240) return false;
                        const bails = (m.harvestedOre ?? 0) + (m.harvestedGems ?? 0);
                        return typeof m.harvestedOre === "number" && bails <= 4 && !isNearRefineryDock(m);
                    });
                const bestTile = underServedPatch.tiles.find((t) => candidateMiner && isReachable(candidateMiner, t.tile));
                if (candidateMiner && bestTile) {
                    actions.orderUnits([candidateMiner.id], OrderType.Gather, bestTile.tile.rx, bestTile.tile.ry);
                    orderMemory.set(candidateMiner.id, { tick, activeSwitch: true });
                }
            }
        }
    }

    // 4. Long-war ore depletion migration ranked by Risk-Distance-Yield Utility
    if (tick >= 6000) {
        const allSafePatches = patches.filter(
            (p) =>
                p.isSafe &&
                p.dangerScore < 42 &&
                p.oreValue + p.gemValue >= 400 &&
                !knownEnemyBuildings.some((b) => (b.tile.rx - p.center.x) ** 2 + (b.tile.ry - p.center.y) ** 2 <= 22 * 22),
        );
        const servedValue = allSafePatches
            .filter((p) => p.isServed)
            .reduce((sum, p) => sum + p.oreValue + p.gemValue, 0);
        if (servedValue < 800 && allSafePatches.length > 0) {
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
                const mPos = new Vector2(m.tile.rx, m.tile.ry);
                const expansionPatches = [...allSafePatches]
                    .filter((p) => !p.isServed)
                    .sort(
                        (a, b) =>
                            scoreResourcePatchUtility(b, mPos.distanceTo(b.center), m.name === "CMIN") -
                                scoreResourcePatchUtility(a, mPos.distanceTo(a.center), m.name === "CMIN") ||
                            a.id.localeCompare(b.id),
                    );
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
