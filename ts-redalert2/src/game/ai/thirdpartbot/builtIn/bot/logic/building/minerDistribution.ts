import { BuildStatus } from "@/game/gameobject/Building";
import { sp } from "../../strategy/params";
import { GameApi, OrderType, Tile, UnitData, Vector2 } from "../../../game-api";
import { getVisibleResourcePatches, getVisibleResourceTilesNear, scoreResourcePatchUtility } from "./baseStretchPlacement";
import { getKnownEnemyBuildings } from "../common/enemyIntel";
import type { ResourceTransitionPlan } from "./resourceTransition";

export type MinerOrderMemory = Map<number, {
    tick: number;
    activeSwitch: boolean;
    localOre?: { tile: Tile; refineryId: number };
    transitionId?: number;
}>;

const ORE_MIGRATION_TICK = 6000;
const PATCH_ORDER_COOLDOWN = 450;
const MAX_LOCAL_ROUTE_CANDIDATES = 4;
/** A patch feeds at most this many miners — overflow finds the next patch (`一个矿区3台矿车最多了`). */
const MAX_MINERS_PER_PATCH = 3;

const lastCashBridgeDumpTickByPlayer = new WeakMap<GameApi, Map<string, number>>();
const minerIdleWatchByGame = new WeakMap<GameApi, Map<string, Map<number, { rx: number; ry: number; bails: number; sinceTick: number; lastRescueTick: number }>>>();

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
    transition?: ResourceTransitionPlan,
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

    // A lone War Miner drives both legs of each trip. A Chrono Miner still spends time on the way out.
    const soleSlowMiner = allMiners.length === 1 && allMiners[0].name === "HARV";
    const effectiveHomeGemRadius = soleSlowMiner ? 34 : gemHomeRadius;
    const effectiveRefineryGemRadius = soleSlowMiner ? 26 : gemRefineryRadius;
    const withinRefineryGemRadius = (tile: Tile): boolean => refineries.some(ref =>
        (ref.tile.rx - tile.rx) ** 2 + (ref.tile.ry - tile.ry) ** 2 <= effectiveRefineryGemRadius ** 2);
    const isSafeResourceTile = (tile: Tile): boolean =>
        !enemyCombatants.some(e => (e.tile.rx - tile.rx) ** 2 + (e.tile.ry - tile.ry) ** 2 <= gemThreatRadius ** 2) &&
        !knownEnemyBuildings.some(b => (b.tile.rx - tile.rx) ** 2 + (b.tile.ry - tile.ry) ** 2 <= 22 * 22);
    const isSafeVisibleTile = (tile: Tile): boolean => game.mapApi.isVisibleTile(tile, playerName) && isSafeResourceTile(tile);

    const order = transition?.gather;
    const transitionMiner = order && allMiners.find(miner => miner.id === order.minerId && miner.id !== excludedMinerId &&
        miner.canMove && !miner.onBridge && miner.hitPoints >= miner.maxHitPoints * minHpRatio && isSafeVisibleTile(miner.tile));
    if (order && transition && transitionMiner?.isIdle && transitionMiner.harvestedOre === 0 && transitionMiner.harvestedGems === 0 &&
        orderMemory.get(transitionMiner.id)?.transitionId !== transition.id && isSafeVisibleTile(order.tile)) {
        const resource = game.mapApi.getTileResourceData?.(order.tile);
        if (resource && resource.ore + resource.gems > 0) {
            actions.orderUnits([transitionMiner.id], OrderType.Gather, order.tile.rx, order.tile.ry);
            orderMemory.set(transitionMiner.id, { tick, activeSwitch: false, transitionId: transition.id });
        }
    }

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
                    withinRefineryGemRadius(res.tile)) &&
                isSafeResourceTile(res.tile),
        );

    const maxAllowedPathLen = soleSlowMiner ? 38 : 52;
    const isReachable = (m: UnitData, targetTile: Tile, maxPathLength = maxAllowedPathLen, requireSafeVisible = false): boolean => {
        if (!game.mapApi.findPath || m.rules.speedType === undefined) return !requireSafeVisible;
        // Neighbor links move at most one tile per axis, and paths include both endpoints.
        if (requireSafeVisible && 1 + Math.max(Math.abs(m.tile.rx - targetTile.rx),
            Math.abs(m.tile.ry - targetTile.ry)) > maxPathLength) return false;
        const path = game.mapApi.findPath(
            m.rules.speedType,
            { tile: m.tile, onBridge: !!m.onBridge },
            { tile: targetTile, onBridge: false },
            { bestEffort: false, maxExpandedNodes: 512,
                excludeNodes: requireSafeVisible ? ({ tile }: { tile: Tile }) => !isSafeVisibleTile(tile) : () => false },
        );
        return (
            path.length > 0 &&
            path.length <= maxPathLength &&
            path.some(node => node.tile.rx === targetTile.rx && node.tile.ry === targetTile.ry &&
                (!requireSafeVisible || !node.onBridge)) &&
            (!requireSafeVisible || path.every(node => isSafeVisibleTile(node.tile)))
        );
    };

    const isNearRefineryDock = (m: UnitData): boolean =>
        refineries.some((ref) => (ref.tile.rx - m.tile.rx) ** 2 + (ref.tile.ry - m.tile.ry) ** 2 <= 16);

    const reserveLocalWarMiner = (): number | undefined => {
        if (tick < ORE_MIGRATION_TICK || allMiners.length < 3 || !game.mapApi.findPath || !game.mapApi.getTile) return;
        const miners = allMiners.filter(m => m.name === "HARV" && m.id !== excludedMinerId && m.id !== transitionMiner?.id &&
            !m.onBridge && m.hitPoints >= m.maxHitPoints * minHpRatio && m.rules.storage > 0 &&
            m.rules.speedType !== undefined).sort((a, b) => a.id - b.id);
        if (miners.length < 3) return;
        const { speedType, storage } = miners[0].rules;
        const maxPathLength = sp(game, playerName, "economy.refineryServiceRadius") * 2;
        const sameTile = (a: Tile, b: Tile) => a.rx === b.rx && a.ry === b.ry;
        const distance = (a: Tile, b: Tile) => Math.max(Math.abs(a.rx - b.rx), Math.abs(a.ry - b.ry));
        const safeGround = (tile: Tile) => isSafeVisibleTile(tile) && !tile.onBridgeLandType;
        const safeNode = (node: { tile: Tile; onBridge?: boolean }) => !node.onBridge && safeGround(node.tile);
        const shortPath = (from: Tile, to: Tile) => {
            if (distance(from, to) >= maxPathLength || !safeGround(from) || !safeGround(to)) return false;
            if (sameTile(from, to)) return true;
            const path = game.mapApi.findPath(speedType, { tile: from, onBridge: false },
                { tile: to, onBridge: false }, { bestEffort: false, maxExpandedNodes: 128,
                    excludeNodes: (node: Parameters<typeof safeNode>[0]) => !safeNode(node) });
            return path.length <= maxPathLength && path.every(safeNode) &&
                path.some(node => sameTile(node.tile, from)) && path.some(node => sameTile(node.tile, to));
        };
        const docks = refineries.flatMap(ref => {
            if (Number(ref.buildStatus) !== BuildStatus.Ready || !(ref.hitPoints > 0) || ref.isWarpedOut || !ref.foundation) return [];
            // ReturnOreTask docks inside the last column. Use the adjacent queueing tile for pathfinding.
            const exit = game.mapApi.getTile(ref.tile.rx + ref.foundation.width, ref.tile.ry + Math.floor(ref.foundation.height / 2));
            return exit && safeGround(exit) && safeGround(ref.tile) ? [{ exit, refineryId: ref.id }] : [];
        });
        if (!miners.some(m => docks.some(({ exit }) => distance(m.tile, exit) <= (maxPathLength - 1) * 2))) return;
        const routes = docks.flatMap(({ exit, refineryId }) => {
            const resources = getVisibleResourceTilesNear(game, playerData, exit, maxPathLength - 1)
                .filter(resource => resource.patch.isSafe && safeGround(resource.tile));
            const loads = new Map<string, { ore: number; gems: number }>();
            for (const r of resources) {
                const load = loads.get(r.patch.id) ?? { ore: 0, gems: 0 };
                load.ore += r.ore;
                load.gems += r.gems;
                loads.set(r.patch.id, load);
            }
            return resources.flatMap(r => {
                const load = loads.get(r.patch.id)!;
                const hasLoad = r.gems > 0 ? load.gems >= storage : load.ore >= storage;
                return hasLoad ? [{ ...r, exit, refineryId, distance: distance(exit, r.tile) }] : [];
            });
        }).sort((a, b) => a.distance - b.distance || a.refineryId - b.refineryId || a.tile.rx - b.tile.rx || a.tile.ry - b.tile.ry);
        const roundTrip = (route: (typeof routes)[number]) => shortPath(route.exit, route.tile) && shortPath(route.tile, route.exit);
        const gems = routes.filter(route => route.gems > 0);
        // A large nearby gem field remains preferable without probing all its tiles.
        if (gems.length > MAX_LOCAL_ROUTE_CANDIDATES) return;
        const ore = routes.filter(route => route.ore > 0 && route.gems === 0);
        if (!ore.length) return;
        const occupied = miners.flatMap(m => {
            const previous = orderMemory.get(m.id);
            const intent = previous?.localOre;
            const route = ore.find(route => sameTile(route.tile, m.tile) ||
                (previous && intent && tick - previous.tick < PATCH_ORDER_COOLDOWN && route.refineryId === intent.refineryId &&
                    sameTile(route.tile, intent.tile) && distance(m.tile, route.tile) < maxPathLength));
            return route ? [{ miner: m, route }] : [];
        });
        const available = miners.filter(m => {
            if (m.harvestedOre !== 0 || m.harvestedGems !== 0 || !(m.isIdle || m.velocity?.length?.() === 0) ||
                !safeGround(m.tile) || isNearRefineryDock(m) || docks.some(({ exit }) => distance(m.tile, exit) <= 1) ||
                tick - (orderMemory.get(m.id)?.tick ?? -Infinity) < PATCH_ORDER_COOLDOWN) return false;
            const resource = game.mapApi.getTileResourceData?.(m.tile);
            return !resource || (resource.ore === 0 && resource.gems === 0);
        });
        const destinations = ore.slice(0, MAX_LOCAL_ROUTE_CANDIDATES).flatMap(route => {
            // Patch saturation bound: assignments stop once a patch already feeds its cap
            // (`一个矿区3台矿车最多了`). Nearby-site assignees count both standing and intended.
            const assigned = miners.filter(m => distance(m.tile, route.tile) <= 3).length +
                [...orderMemory.values()].filter(mem => mem.localOre && sameTile(mem.localOre.tile, route.tile)).length;
            if (assigned >= MAX_MINERS_PER_PATCH) return [];
            const close = available.filter(m => distance(m.tile, route.tile) < maxPathLength);
            return close.length ? [{ route, close }] : [];
        });
        if ((!occupied.length && !destinations.length) || gems.some(roundTrip)) return;
        for (const { miner, route } of occupied) {
            if (roundTrip(route) && shortPath(miner.tile, route.tile)) return miner.id;
        }
        for (const { route, close } of destinations) {
            if (!roundTrip(route)) continue;
            const miner = close.sort((a, b) => distance(a.tile, route.tile) - distance(b.tile, route.tile) || a.id - b.id)
                .slice(0, MAX_LOCAL_ROUTE_CANDIDATES).find(m => shortPath(m.tile, route.tile));
            if (!miner) continue;
            actions.orderUnits([miner.id], OrderType.Gather, route.tile.rx, route.tile.ry);
            orderMemory.set(miner.id, { tick, activeSwitch: true, localOre: { tile: route.tile, refineryId: route.refineryId } });
            return miner.id;
        }
    };
    const localWarMiner = reserveLocalWarMiner();
    const retainMiner = (m: UnitData) => m.id === excludedMinerId || m.id === localWarMiner || m.id === transitionMiner?.id;

    // Unload a near-full miner when the production queues have almost no cash.
    if (tick >= 1800 && playerData.credits < 80 && refineries.length && game.mapApi.getTile) {
        let dumpByPlayer = lastCashBridgeDumpTickByPlayer.get(game);
        if (!dumpByPlayer) {
            dumpByPlayer = new Map();
            lastCashBridgeDumpTickByPlayer.set(game, dumpByPlayer);
        }
        const previousDump = dumpByPlayer.get(playerName) ?? -Infinity;
        if (tick < previousDump || tick - previousDump >= PATCH_ORDER_COOLDOWN) {
            // Evacuating miners are ineligible to redirect but can still occupy a dock.
            const fleet = game.getVisibleUnits(playerName, "self", rules => rules.harvester)
                .map(id => game.getUnitData(id))
                .filter((unit): unit is UnitData => !!unit?.tile && unit.hitPoints > 0 && !unit.isWarpedOut);
            const safeGround = (tile: Tile) => !tile.onBridgeLandType && isSafeVisibleTile(tile);
            const distanceSq = (a: Tile, b: Tile) => (a.rx - b.rx) ** 2 + (a.ry - b.ry) ** 2;
            const docks = refineries.flatMap(ref => {
                if (Number(ref.buildStatus) !== BuildStatus.Ready || !(ref.hitPoints > 0) || ref.isWarpedOut || !ref.foundation) return [];
                const y = ref.tile.ry + Math.floor(ref.foundation.height / 2);
                const dock = game.mapApi.getTile(ref.tile.rx + ref.foundation.width - 1, y);
                const queue = game.mapApi.getTile(ref.tile.rx + ref.foundation.width, y);
                if (!dock || !queue || !safeGround(dock) || !safeGround(queue)) return [];
                const nearby = fleet.filter(miner => distanceSq(miner.tile, dock) <= 12 || distanceSq(miner.tile, queue) <= 12);
                return [{ ref, dock, queue, nearby }];
            });
            if (docks.length && !fleet.some(isNearRefineryDock)) {
                const prices = game.mapApi.getResourceCreditValues?.() ?? { ore: 25, gems: 50 };
                const loaded = allMiners.flatMap(miner => {
                    if (retainMiner(miner) || !miner.canMove || miner.onBridge || miner.hitPoints < miner.maxHitPoints * minHpRatio ||
                        !safeGround(miner.tile) || tick - (orderMemory.get(miner.id)?.tick ?? -Infinity) < 600) return [];
                    const chrono = miner.name === "CMIN" && miner.rules.teleporter;
                    const cargo = (miner.harvestedOre ?? 0) * prices.ore + (miner.harvestedGems ?? 0) * prices.gems;
                    return cargo >= (chrono ? 375 : 750) ? [{ miner, chrono, cargo }] : [];
                });
                const pairs = loaded.flatMap(({ miner, chrono, cargo }) => docks.flatMap(({ ref, dock, queue, nearby }) => {
                    const distance = Math.sqrt(distanceSq(miner.tile, dock));
                    if (distance > (chrono ? 45 : 5.5) || nearby.some(other => other.id !== miner.id)) return [];
                    return [{ miner, ref, queue, chrono: chrono && distance > 1, score: cargo - distance * 10 }];
                })).sort((a, b) => b.score - a.score || a.miner.id - b.miner.id || a.ref.id - b.ref.id);
                // Chronoshift is a native forced Dock return. Walking miners require a
                // verified short track route to the exterior cell of the real dock.
                const best = pairs.slice(0, MAX_LOCAL_ROUTE_CANDIDATES).find(({ miner, queue, chrono }) =>
                    chrono || distanceSq(miner.tile, queue) === 0 || isReachable(miner, queue, 7, true));
                if (best) {
                    actions.orderUnits([best.miner.id], OrderType.Dock, best.ref.id);
                    orderMemory.set(best.miner.id, { tick, activeSwitch: true });
                    dumpByPlayer.set(playerName, tick);
                    return;
                }
            }
        }
    }

    // Utility-filtered gem allocation preserves a dedicated local miner's route.
    if (gemResources.length > 0) {
        // A safe patch with a full ore load keeps slow War Miners within the refinery's gem radius.
        const warMinerStorage = allMiners.find(m => m.name === "HARV")?.rules.storage;
        const keepWarMinersLocal = warMinerStorage > 0 && gemResources.some(res => !withinRefineryGemRadius(res.tile)) &&
            patches.some(patch => patch.isSafe && patch.isServed &&
                patch.tiles.reduce((bails, tile) => bails + tile.ore, 0) >= warMinerStorage);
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
            if (retainMiner(m) || m.hitPoints < m.maxHitPoints * minHpRatio) continue;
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
            const soleOpeningChrono = m.name === "CMIN" && allMiners.length === 1 && !m.onBridge && m.rules.storage > 0 &&
                tick < sp(game, playerName, "economy.safeRefineryExpansionTick") &&
                gemResources.some(res => !withinRefineryGemRadius(res.tile)) &&
                game.getVisibleUnits(playerName, "self", rules => rules.harvester).length === 1;
            let localOre: Tile | undefined;
            if (soleOpeningChrono && game.mapApi.findPath && m.rules.speedType !== undefined) {
                const serviceRadius = sp(game, playerName, "economy.refineryServiceRadius");
                const readyRefineries = refineries.filter(ref => Number(ref.buildStatus) === BuildStatus.Ready &&
                    ref.hitPoints > 0 && !ref.isWarpedOut);
                if (readyRefineries.length) {
                    const localTiles = patches.filter(patch => patch.isSafe).flatMap(patch => {
                        const ore = patch.tiles.filter(res => res.ore > 0 && res.gems === 0 && isSafeVisibleTile(res.tile) &&
                            readyRefineries.some(ref => (ref.tile.rx - res.tile.rx) ** 2 +
                                (ref.tile.ry - res.tile.ry) ** 2 <= serviceRadius ** 2));
                        return ore.reduce((total, res) => total + res.ore, 0) >= m.rules.storage ? ore : [];
                    });
                    localOre = localTiles.map(res => res.tile).sort((a, b) =>
                        mPos.distanceToSquared(new Vector2(a.rx, a.ry)) - mPos.distanceToSquared(new Vector2(b.rx, b.ry)) ||
                        a.rx - b.rx || a.ry - b.ry).find(tile => (tile.rx === m.tile.rx && tile.ry === m.tile.ry) ||
                            isReachable(m, tile, serviceRadius * 2, true));
                }
            }
            const allowRemoteGems = !(keepWarMinersLocal && m.name === "HARV") && !localOre;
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
                .find(res => (allowRemoteGems || withinRefineryGemRadius(res.tile)) &&
                    isReachable(m, res.tile));

            if (targetGem) {
                actions.orderUnits([m.id], OrderType.Gather, targetGem.tile.rx, targetGem.tile.ry);
                orderMemory.set(m.id, { tick, activeSwitch: !m.isIdle });
                claimedGemTiles.add(`${targetGem.tile.rx},${targetGem.tile.ry}`);
                activeGemMiners++;
            } else if (localOre && m.isIdle && bails === 0 && !isNearRefineryDock(m)) {
                actions.orderUnits([m.id], OrderType.Gather, localOre.rx, localOre.ry);
                orderMemory.set(m.id, { tick, activeSwitch: false });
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
            const patchById = new Map(servedPatches.map((p) => [p.id, p]));
            const underCount = underServedPatch ? (countOnPatch.get(underServedPatch.id)?.length ?? 0) : 0;
            const underValue = underServedPatch ? underServedPatch.oreValue + underServedPatch.gemValue : 0;
            const crowdedEntry = [...countOnPatch.entries()]
                .filter(([id, list]) => {
                    if (list.length >= 3) return true;
                    if (
                        list.length >= 2 &&
                        underServedPatch &&
                        id !== underServedPatch.id &&
                        underCount === 0 &&
                        underValue >= 1200
                    ) {
                        const patch = patchById.get(id);
                        const patchValue = patch ? patch.oreValue + patch.gemValue : 0;
                        const hasLightMiner = list.some(
                            (m) => (m.harvestedOre ?? 0) + (m.harvestedGems ?? 0) <= 4,
                        );
                        return hasLightMiner && (patchValue < 1800 || patchValue * 2 <= underValue);
                    }
                    return false;
                })
                .sort((a, b) => b[1].length - a[1].length)[0];
            if (underServedPatch && crowdedEntry) {
                const candidateMiner = [...crowdedEntry[1]]
                    .sort((a, b) => a.id - b.id)
                    .find((m) => {
                        if (retainMiner(m) || m.hitPoints < m.maxHitPoints * minHpRatio) return false;
                        const prev = orderMemory.get(m.id);
                        const cooldown = prev?.localOre || prev?.transitionId !== undefined ? PATCH_ORDER_COOLDOWN : 240;
                        if (prev && tick - prev.tick < cooldown) return false;
                        const bails = (m.harvestedOre ?? 0) + (m.harvestedGems ?? 0);
                        return typeof m.harvestedOre === "number" && bails <= 4 && !isNearRefineryDock(m);
                    });
                const bestTile = candidateMiner && underServedPatch.tiles
                    .filter(({ tile }) => isSafeVisibleTile(tile))
                    .map(({ tile }) => ({ tile, distance: (tile.rx - candidateMiner.tile.rx) ** 2 + (tile.ry - candidateMiner.tile.ry) ** 2 }))
                    .sort((a, b) => a.distance - b.distance || a.tile.rx - b.tile.rx || a.tile.ry - b.tile.ry)
                    .slice(0, MAX_LOCAL_ROUTE_CANDIDATES)
                    .find(({ tile }) => isReachable(candidateMiner, tile, maxAllowedPathLen, true));
                if (candidateMiner && bestTile) {
                    actions.orderUnits([candidateMiner.id], OrderType.Gather, bestTile.tile.rx, bestTile.tile.ry);
                    orderMemory.set(candidateMiner.id, { tick, activeSwitch: true });
                }
            }
        }
    }

    // Rank long-war ore migration by risk, distance and yield after local depletion.
    if (tick >= ORE_MIGRATION_TICK) {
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
                if (retainMiner(m) || !m.isIdle || m.hitPoints < m.maxHitPoints * minHpRatio) continue;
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

    // 5. Zero-Idle / Anti-Jam Harvester Watchdog (`100% 杜绝牛车原地发呆或满载卡门!`):
    // Runs AFTER all specialized gem/transition/local routes so any healthy non-retained harvester that is STILL idle
    // (on a non-resource tile!) or frozen motionless outside an active dock for >= 90 ticks gets immediately rescued!
    let watchByPlayer = minerIdleWatchByGame.get(game);
    if (!watchByPlayer) {
        watchByPlayer = new Map();
        minerIdleWatchByGame.set(game, watchByPlayer);
    }
    let idleWatch = watchByPlayer.get(playerName);
    if (!idleWatch) {
        idleWatch = new Map();
        watchByPlayer.set(playerName, idleWatch);
    }
    for (const id of idleWatch.keys()) {
        if (!liveIds.has(id)) idleWatch.delete(id);
    }

    const isNearRefineryDockQueue = (m: UnitData): boolean =>
        refineries.some((ref) => {
            const fw = ref.foundation?.width ?? 4;
            const fh = ref.foundation?.height ?? 3;
            const dockRx = ref.tile.rx + fw - 1;
            const dockRy = ref.tile.ry + Math.floor(fh / 2);
            return (m.tile.rx - dockRx) ** 2 + (m.tile.ry - dockRy) ** 2 <= 36;
        });

    for (const m of [...allMiners].sort((a, b) => a.id - b.id)) {
        if (retainMiner(m) || m.hitPoints < m.maxHitPoints * minHpRatio) continue;
        const curRes = game.mapApi.getTileResourceData?.(m.tile);
        const onOreTile = Boolean(curRes && (curRes.ore > 0 || curRes.gems > 0));
        const bails = (m.harvestedOre ?? 0) + (m.harvestedGems ?? 0);
        const queuingAtRefinery = !m.isIdle && isNearRefineryDockQueue(m);
        const prevRec = idleWatch.get(m.id);
        if (!prevRec || tick < prevRec.sinceTick) {
            idleWatch.set(m.id, { rx: m.tile.rx, ry: m.tile.ry, bails, sinceTick: tick, lastRescueTick: -Infinity });
        } else if (
            prevRec.rx !== m.tile.rx ||
            prevRec.ry !== m.tile.ry ||
            prevRec.bails !== bails ||
            queuingAtRefinery ||
            (onOreTile && !m.isIdle)
        ) {
            prevRec.rx = m.tile.rx;
            prevRec.ry = m.tile.ry;
            prevRec.bails = bails;
            prevRec.sinceTick = tick;
        }
        const rec = idleWatch.get(m.id)!;
        const frozenTicks = tick - rec.sinceTick;
        const prevOrder = orderMemory.get(m.id);
        if (prevOrder && tick - prevOrder.tick < 90) continue;
        if (tick - rec.lastRescueTick < 90) continue;

        // Only rescue harvesters that are genuinely `isIdle` off-ore for >= 90 ticks (6s),
        // OR path-jammed far from Refineries & off-ore for >= 450 ticks (30s) — NEVER scatter/interrupt Ref-dock queues!
        const hasLocalServedOre = patches.some((p) => p.isServed && p.isSafe && p.oreValue + p.gemValue > 0);
        const trulyIdleOffOre = m.isIdle && !onOreTile && frozenTicks >= 90;
        const trulyPathJammed = !m.isIdle && !queuingAtRefinery && !onOreTile && frozenTicks >= 450;
        const needsRescue =
            trulyIdleOffOre ||
            trulyPathJammed ||
            (!transition && m.isIdle && !onOreTile && bails === 0 && !hasLocalServedOre && patches.some((p) => p.isSafe && p.oreValue + p.gemValue > 0));
        if (!needsRescue) continue;

        if (trulyPathJammed && frozenTicks < 540) {
            actions.orderUnits([m.id], OrderType.Scatter);
            rec.lastRescueTick = tick;
            continue;
        }

        const isChrono = m.name === "CMIN";
        if (refineries.length > 0 && bails >= (isChrono ? 8 : 14)) {
            const safeOpenRef = [...refineries]
                .filter((ref) => isSafeResourceTile(ref.tile))
                .sort((a, b) => {
                    const aBusy = allMiners.filter((o) => o.id !== m.id && (o.tile.rx - a.tile.rx) ** 2 + (o.tile.ry - a.tile.ry) ** 2 <= 12).length;
                    const bBusy = allMiners.filter((o) => o.id !== m.id && (o.tile.rx - b.tile.rx) ** 2 + (o.tile.ry - b.tile.ry) ** 2 <= 12).length;
                    if (aBusy !== bBusy) return aBusy - bBusy;
                    return (a.tile.rx - m.tile.rx) ** 2 + (a.tile.ry - m.tile.ry) ** 2 - ((b.tile.rx - m.tile.rx) ** 2 + (b.tile.ry - m.tile.ry) ** 2);
                })[0];
            if (safeOpenRef) {
                actions.orderUnits([m.id], OrderType.Dock, safeOpenRef.id);
                orderMemory.set(m.id, { tick, activeSwitch: false });
                rec.lastRescueTick = tick;
                continue;
            }
        }

        // Send idle empty/light harvester to the best safe reachable ore/gem tile anywhere on the map (up to 96 tiles)!
        const mPos = new Vector2(m.tile.rx, m.tile.ry);
        const safePatches = [...patches]
            .filter((p) => p.isSafe && p.dangerScore < 50 && p.oreValue + p.gemValue > 0)
            .sort(
                (a, b) =>
                    scoreResourcePatchUtility(b, mPos.distanceTo(b.center), isChrono) -
                        scoreResourcePatchUtility(a, mPos.distanceTo(a.center), isChrono) ||
                    a.id.localeCompare(b.id),
            );
        for (const patch of safePatches) {
            const dest = [...patch.tiles]
                .filter((t) => isSafeVisibleTile(t.tile))
                .sort((a, b) => (a.tile.rx - m.tile.rx) ** 2 + (a.tile.ry - m.tile.ry) ** 2 - ((b.tile.rx - m.tile.rx) ** 2 + (b.tile.ry - m.tile.ry) ** 2))
                .slice(0, 4)
                .find((t) => isReachable(m, t.tile, 96));
            if (dest) {
                actions.orderUnits([m.id], OrderType.Gather, dest.tile.rx, dest.tile.ry);
                orderMemory.set(m.id, { tick, activeSwitch: false });
                rec.lastRescueTick = tick;
                break;
            }
        }
    }
}
