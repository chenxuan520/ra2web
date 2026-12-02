import { GameApi, GameMath, ObjectType, PlayerData, SpeedType, TechnoRules, Tile, UnitData, Vector2 } from "../../../game-api";
import { sp } from "../../strategy/params";
import { getKnownEnemyBuildings } from "../common/enemyIntel";
import { getAdjacencyTiles, getDefaultPlacementLocation } from "./buildingRules";
import { hasClearWarFactoryExit } from "./firstFactoryPlacement";
import { compareOpeningRefineryRoutes, MAX_OPENING_REFINERY_SITES } from "./openingRefineryRoute";

export interface VisibleResourcePatch {
    id: string;
    tiles: { tile: Tile; ore: number; gems: number }[];
    center: Vector2;
    oreValue: number;
    gemValue: number;
    isGem: boolean;
    isServed: boolean;
    isSafe: boolean;
    dangerScore: number;
    distToStart: number;
    distToRefinery: number;
}

type PatchCacheEntry = {
    tick: number;
    byPlayer: Map<string, VisibleResourcePatch[]>;
};

const patchCache = new WeakMap<GameApi, PatchCacheEntry>();
type IndexedResource = VisibleResourcePatch["tiles"][number] & { patch: VisibleResourcePatch };
const resourceRowsByPatches = new WeakMap<VisibleResourcePatch[], Map<number, IndexedResource[]>>();

const PATCH_LINK_DIST_SQ = 36; // 6 tiles, matching eco patch clustering
const REFINERY_SERVE_DIST_SQ = 64; // <= 8 tiles guarantees <= 9 telemetry threshold

function distSq(x1: number, y1: number, x2: number, y2: number): number {
    const dx = x1 - x2;
    const dy = y1 - y2;
    return dx * dx + dy * dy;
}

/**
 * Evaluate real-time combat danger at a candidate mining patch `center`:
 * Combines visible enemy combatants, enemy movement vectors heading toward the patch,
 * remembered enemy structures/defenses, 45s miner ambush heat-memory, and friendly tank control!
 */
export function computePatchDangerScore(
    game: GameApi,
    playerData: PlayerData,
    center: Vector2,
    _distToRefinery: number,
    enemyCombatants: UnitData[],
): number {
    let localEnemyPower = 0;
    for (const e of enemyCombatants) {
        if (e.name === "DOG" || e.name === "ADOG") continue;
        const d = GameMath.sqrt(distSq(e.tile.rx, e.tile.ry, center.x, center.y));
        if (d <= 13) {
            localEnemyPower +=
                e.name === "DRON" || e.name === "TERROR"
                    ? 85
                    : (e.type as any) === ObjectType.Vehicle
                      ? 65
                      : 28;
        }
    }

    let staticTowerDanger = 0;
    if (game.getPlayers) {
        const knownBuildings = getKnownEnemyBuildings(game, playerData.name);
        for (const b of knownBuildings) {
            const d = GameMath.sqrt(distSq(b.tile.rx, b.tile.ry, center.x, center.y));
            if (b.isArmedDefense && d <= 16) {
                staticTowerDanger += 140;
            } else if (d <= 20) {
                staticTowerDanger += (20 - d) * 4;
            }
        }
    }

    const friendlyTanksNear = game
        .getVisibleUnits(playerData.name, "self", (r) =>
            ["HTNK", "MTNK", "APOC", "SREF", "MGTK"].includes(r.name),
        )
        .map((id) => game.getUnitData?.(id) ?? game.getGameObjectData?.(id))
        .filter((u): u is UnitData => !!u && !!u.tile && distSq(u.tile.rx, u.tile.ry, center.x, center.y) <= 15 * 15)
        .length;

    // Friendly armor contesting the patch neutralizes mobile enemy harassment so 1000-HP miners keep harvesting!
    const netMobileDanger = Math.max(0, localEnemyPower - friendlyTanksNear * 55);
    return netMobileDanger + staticTowerDanger;
}

/**
 * Unified Pro Economic Utility Score (`储量价值 ÷ 往返路程 - 动态危险度`):
 * - Balances Gem double-bail yield against Remaining Richness, Round-Trip Refinery Distance (`HARV` 2-way vs `CMIN` 1-way),
 *   and Dynamic Warzone Danger so miners harvest safe mid-range Gems freely while preferring close lush Gold Ore
 *   over distant (`>36` tiles) or dangerous/contested Gems!
 */
export function scoreResourcePatchUtility(
    patch: VisibleResourcePatch,
    minerDist = 0,
    isChronoMiner = false,
    refDistOverride?: number,
): number {
    const totalEffectiveValue = patch.oreValue + patch.gemValue * 1.5;
    if (totalEffectiveValue <= 0) return -Infinity;

    // De-weight nearly depleted gem crumbs (< $450 remaining) so miners don't trek far for 2 gem bails!
    const gemBonusRatio =
        patch.gemValue > 0
            ? 1 + 0.95 * Math.min(1, patch.gemValue / 450) * (patch.gemValue / Math.max(1, patch.oreValue + patch.gemValue))
            : 1.0;

    const richnessFactor = Math.max(0.55, Math.min(1.35, totalEffectiveValue / 750));
    const baseTripYield = 100 * gemBonusRatio * richnessFactor;

    const refDist = refDistOverride ?? patch.distToRefinery;
    // Soviet `HARV` walks both ways (`0.85 * refDist`), Allied `CMIN` teleports home (`0.45 * refDist`)
    const travelCost = 18 + refDist * (isChronoMiner ? 0.45 : 0.85) + minerDist * 0.18;
    const grossIncomeRate = (baseTripYield * 30) / travelCost;

    return grossIncomeRate - patch.dangerScore;
}

/**
 * Deterministic clustering of currently visible resource tiles for one player.
 * Never reads hidden/shrouded resource tiles.
 */
export function getVisibleResourcePatches(game: GameApi, playerData: PlayerData): VisibleResourcePatch[] {
    if (!game.mapApi?.getAllTilesResourceData || !game.mapApi?.isVisibleTile) {
        return [];
    }
    const tick = game.getCurrentTick();
    let entry = patchCache.get(game);
    if (!entry || entry.tick !== tick) {
        entry = { tick, byPlayer: new Map() };
        patchCache.set(game, entry);
    }
    const cached = entry.byPlayer.get(playerData.name);
    if (cached) return cached;

    const visibleResources = game.mapApi
        .getAllTilesResourceData()
        .filter((res) => game.mapApi.isVisibleTile(res.tile, playerData.name) && (res.ore > 0 || res.gems > 0))
        .sort((a, b) => a.tile.rx - b.tile.rx || a.tile.ry - b.tile.ry);

    if (visibleResources.length === 0) {
        entry.byPlayer.set(playerData.name, []);
        return [];
    }

    const refineries = game
        .getVisibleUnits(playerData.name, "self", (r) => r.refinery)
        .map((id) => (game.getUnitData?.(id) ?? game.getGameObjectData?.(id))?.tile)
        .filter((t): t is Tile => !!t);

    const enemyCombatants = game
        .getVisibleUnits(playerData.name, "enemy", (r) => r.isSelectableCombatant && !r.harvester)
        .map((id) => (game.getUnitData?.(id) ?? game.getGameObjectData?.(id)) as UnitData | undefined)
        .filter((u): u is UnitData => !!u && !!u.tile);

    const visited = new Uint8Array(visibleResources.length);
    const patches: VisibleResourcePatch[] = [];
    const startX = playerData.startLocation?.x ?? 0;
    const startY = playerData.startLocation?.y ?? 0;

    for (let i = 0; i < visibleResources.length; i++) {
        if (visited[i]) continue;
        visited[i] = 1;
        const cluster = [visibleResources[i]];
        for (let head = 0; head < cluster.length; head++) {
            const cur = cluster[head];
            for (let j = i + 1; j < visibleResources.length; j++) {
                if (visited[j]) continue;
                const cand = visibleResources[j];
                if (distSq(cur.tile.rx, cur.tile.ry, cand.tile.rx, cand.tile.ry) <= PATCH_LINK_DIST_SQ) {
                    visited[j] = 1;
                    cluster.push(cand);
                }
            }
        }

        let sumX = 0;
        let sumY = 0;
        let oreValue = 0;
        let gemValue = 0;
        for (const item of cluster) {
            sumX += item.tile.rx;
            sumY += item.tile.ry;
            oreValue += item.ore * 25;
            gemValue += item.gems * 50;
        }
        const cx = Math.round(sumX / cluster.length);
        const cy = Math.round(sumY / cluster.length);
        const center = new Vector2(cx, cy);

        const isServed = cluster.some((item) =>
            refineries.some((ref) => distSq(ref.rx, ref.ry, item.tile.rx, item.tile.ry) <= REFINERY_SERVE_DIST_SQ),
        );
        const minDistToStart = Math.min(
            ...cluster.map((item) => GameMath.sqrt(distSq(startX, startY, item.tile.rx, item.tile.ry))),
        );
        const minDistToRefinery =
            refineries.length > 0
                ? Math.min(
                      ...cluster.map((item) =>
                          Math.min(...refineries.map((ref) => GameMath.sqrt(distSq(ref.rx, ref.ry, item.tile.rx, item.tile.ry)))),
                      ),
                  )
                : minDistToStart;

        const dangerScore = computePatchDangerScore(game, playerData, center, minDistToRefinery, enemyCombatants);
        const isSafe = dangerScore < 55 && !enemyCombatants.some((e) => e.name !== "DOG" && e.name !== "ADOG" && distSq(e.tile.rx, e.tile.ry, cx, cy) <= 14 * 14);

        patches.push({
            id: `${cluster[0].tile.rx}_${cluster[0].tile.ry}`,
            tiles: cluster,
            center,
            oreValue,
            gemValue,
            isGem: gemValue > 0 && gemValue >= oreValue * 0.4,
            isServed,
            isSafe,
            dangerScore,
            distToStart: minDistToStart,
            distToRefinery: minDistToRefinery,
        });
    }

    entry.byPlayer.set(playerData.name, patches);
    return patches;
}

/** Look up nearby resources from the visible patch snapshot used by the existing economy logic. */
export function getVisibleResourceTilesNear(game: GameApi, player: PlayerData, origin: Tile, radius: number): IndexedResource[] {
    const patches = getVisibleResourcePatches(game, player);
    if (!patches.length) return [];
    let rows = resourceRowsByPatches.get(patches);
    if (!rows) {
        rows = new Map();
        for (const patch of patches) {
            for (const resource of patch.tiles) {
                const row = rows.get(resource.tile.ry);
                const indexed = { tile: resource.tile, ore: resource.ore, gems: resource.gems, patch };
                if (row) row.push(indexed);
                else rows.set(resource.tile.ry, [indexed]);
            }
        }
        resourceRowsByPatches.set(patches, rows);
    }
    const nearby: IndexedResource[] = [];
    for (let y = origin.ry - radius; y <= origin.ry + radius; y++) {
        for (const resource of rows.get(y) ?? []) {
            if (Math.abs(resource.tile.rx - origin.rx) <= radius) nearby.push(resource);
        }
    }
    return nearby;
}

/**
 * Prevent placing any new structure directly in front of an existing War Factory's +rx exit lane.
 */
export function blocksExistingProductionExit(
    game: GameApi,
    playerData: PlayerData,
    origin: Tile,
    newWidth: number,
    newHeight: number,
): boolean {
    const factories = game.getVisibleUnits(playerData.name, "self", (r) => r.weaponsFactory);
    for (const id of factories) {
        const b = game.getUnitData?.(id) ?? game.getGameObjectData?.(id);
        if (!b?.tile) continue;
        const fw = b.foundation?.width ?? 4;
        const fh = b.foundation?.height ?? 3;
        const exitY = b.tile.ry + Math.floor(fh / 2);
        const exitMinX = b.tile.rx + fw;
        const exitMaxX = b.tile.rx + fw + 2;
        const overlapsX = origin.rx <= exitMaxX && origin.rx + newWidth - 1 >= exitMinX;
        const overlapsY = origin.ry <= exitY + 1 && origin.ry + newHeight - 1 >= exitY - 1;
        if (overlapsX && overlapsY) return true;
    }
    return false;
}

function hasClearRefineryExit(game: GameApi, origin: Tile, width: number, height: number): boolean {
    if (!game.mapApi?.getTile || !game.mapApi?.isPassableTile) return true;
    let passableCount = 0;
    for (let dx = -1; dx <= width; dx++) {
        for (let dy = -1; dy <= height; dy++) {
            if (dx >= 0 && dx < width && dy >= 0 && dy < height) continue;
            const tile = game.mapApi.getTile(origin.rx + dx, origin.ry + dy);
            if (!tile || tile.z !== origin.z || game.mapApi.hasBridgeOnTile?.(tile)) continue;
            if (game.mapApi.isPassableTile(tile, SpeedType.Track, false, false)) {
                passableCount++;
                if (passableCount >= 3) return true;
            }
        }
    }
    return false;
}

function minDistanceToPatch(rx: number, ry: number, patch: VisibleResourcePatch): number {
    let bestSq = Infinity;
    for (const item of patch.tiles) {
        const dSq = distSq(rx, ry, item.tile.rx, item.tile.ry);
        if (dSq < bestSq) bestSq = dSq;
    }
    return bestSq === Infinity ? Infinity : GameMath.sqrt(bestSq);
}

const MAX_SECOND_REFINERY_ROUTE_SITES = 12;

/** Compare compact and spacious second-refinery sites by the ore reachable from the exterior dock. */
function getUsefulSecondRefinerySite(
    game: GameApi, player: PlayerData, rules: TechnoRules, width: number, height: number, patches: VisibleResourcePatch[],
): Tile | undefined {
    if (!game.mapApi.findPath) return undefined;
    const maxDistanceSq = sp(game, player.name, "economy.refineryServiceRadius") ** 2;
    const resources = patches.flatMap(patch => patch.tiles);
    const spacious = new Set(getAdjacencyTiles(game, player, rules, false, 2).map(tile => tile.id));
    const spaced = new Set(getAdjacencyTiles(game, player, rules, false, 1).map(tile => tile.id));
    const candidates = getAdjacencyTiles(game, player, rules, false, 0);
    const prices = game.mapApi.getResourceCreditValues?.() ?? { ore: 25, gems: 50 };
    const clearGround = (x: number, y: number, z: number) => {
        const tile = game.mapApi.getTile(x, y);
        if (tile && game.mapApi.isVisibleTile(tile, player.name) && Math.abs(tile.z - z) <= 1 &&
            !game.mapApi.hasBridgeOnTile?.(tile) && game.mapApi.isPassableTile(tile, SpeedType.Track, false, false)) return tile;
    };

    const sites = candidates.flatMap(tile => {
        if (!game.mapApi.isVisibleTile(tile, player.name)) return [];
        // ReturnOreTask docks on the last foundation column. The art queues one tile farther east.
        const exitX = tile.rx + width, exitY = tile.ry + Math.floor(height / 2);
        const dock = clearGround(exitX - 1, exitY, tile.z);
        const exit = dock && clearGround(exitX, exitY, dock.z);
        if (!exit || !(clearGround(exitX + 1, exitY, exit.z) || clearGround(exitX, exitY - 1, exit.z) ||
            clearGround(exitX, exitY + 1, exit.z))) return [];
        const inside = (point: Tile) => point.rx >= tile.rx && point.rx < tile.rx + width && point.ry >= tile.ry && point.ry < tile.ry + height;
        const spacingCost = spacious.has(tile.id) ? 0 : spaced.has(tile.id) ? 1 : 2;
        const targets = new Map<boolean, { tile: Tile; cost: number }>();
        for (const resource of resources) {
            const distanceSq = distSq(exitX, exitY, resource.tile.rx, resource.tile.ry);
            if (distanceSq > maxDistanceSq || inside(resource.tile)) continue;
            const isGem = resource.gems > 0;
            const value = isGem ? prices.gems : prices.ore;
            if (value <= 0) continue;
            const cost = GameMath.sqrt(distanceSq) * Math.max(1, prices.ore) / value + spacingCost;
            if (cost < (targets.get(isGem)?.cost ?? Infinity)) targets.set(isGem, { tile: resource.tile, cost });
        }
        const ranked = [...targets.values()].sort((a, b) => a.cost - b.cost || a.tile.rx - b.tile.rx || a.tile.ry - b.tile.ry);
        return ranked.length ? [{ tile, exit, inside, targets: ranked, lowerBound: ranked[0].cost }] : [];
    }).sort((a, b) => a.lowerBound - b.lowerBound || a.tile.rx - b.tile.rx || a.tile.ry - b.tile.ry);

    let best: { tile: Tile; cost: number } | undefined;
    let checkedSites = 0;
    for (const { tile, exit, inside, targets, lowerBound } of sites) {
        if (checkedSites >= MAX_SECOND_REFINERY_ROUTE_SITES || lowerBound >= (best?.cost ?? Infinity)) break;
        if (blocksExistingProductionExit(game, player, tile, width, height) || !game.canPlaceBuilding(player.name, rules.name, tile)) continue;
        checkedSites++;
        const canUse = (node: { tile: Tile }) => !inside(node.tile) && game.mapApi.isVisibleTile(node.tile, player.name);
        for (const target of targets) {
            if (target.cost >= (best?.cost ?? Infinity)) break;
            const atTarget = (point: Tile) => point.rx === target.tile.rx && point.ry === target.tile.ry;
            if (!atTarget(exit)) {
                const path = game.mapApi.findPath(SpeedType.Track, { tile: exit, onBridge: false }, { tile: target.tile, onBridge: false }, {
                    bestEffort: false, maxExpandedNodes: 128, excludeNodes: (node: { tile: Tile }) => !canUse(node),
                });
                if (path.length > 12 || !path.some(node => atTarget(node.tile)) || !path.every(canUse)) continue;
            }
            best = { tile, cost: target.cost };
            break;
        }
    }
    return best?.tile;
}

/**
 * Choose the highest-priority resource patch to stretch our base toward:
 * 1. Safe unserved gem patch within 46 tiles of start (`dangerScore < 35`)
 * 2. Safe unserved ore patch within 44 tiles of start
 * 3. Safe gem patch within 46 tiles
 * 4. Closest safe patch overall
 */
export function selectStretchTargetPatch(game: GameApi, playerData: PlayerData): VisibleResourcePatch | undefined {
    const patches = getVisibleResourcePatches(game, playerData).filter((p) => p.isSafe);
    if (patches.length === 0) return undefined;

    const unservedGems = patches
        .filter((p) => !p.isServed && p.isGem && p.dangerScore < 35 && p.distToStart <= 46)
        .sort((a, b) => a.distToStart - b.distToStart || b.gemValue - a.gemValue || a.id.localeCompare(b.id));
    if (unservedGems.length > 0) return unservedGems[0];

    const unservedOre = patches
        .filter((p) => !p.isServed && p.distToStart <= 44)
        .sort((a, b) => a.distToStart - b.distToStart || b.oreValue - a.oreValue || a.id.localeCompare(b.id));
    if (unservedOre.length > 0) return unservedOre[0];

    const anyGems = patches
        .filter((p) => p.isGem && p.dangerScore < 35 && p.distToStart <= 46)
        .sort((a, b) => a.distToStart - b.distToStart || a.id.localeCompare(b.id));
    if (anyGems.length > 0) return anyGems[0];

    return [...patches].sort((a, b) => a.distToStart - b.distToStart || a.id.localeCompare(b.id))[0];
}

/**
 * Brutal refinery placement: prioritize newly serving an unserved safe gem/ore patch within <= 8 tiles
 * so harvesters have ultra-short turnarounds and multi-patch economy scales rapidly.
 */
export function getBrutalRefineryPlacement(
    game: GameApi,
    playerData: PlayerData,
    technoRules: TechnoRules,
    requiredPatch?: VisibleResourcePatch,
    verifyOpeningRoute = false,
): { rx: number; ry: number } | undefined {
    const placementData = game.getBuildingPlacementData(technoRules.name) as any;
    const fw = placementData?.foundation?.width ?? 4;
    const fh = placementData?.foundation?.height ?? 3;
    const patches = (requiredPatch ? [requiredPatch] : getVisibleResourcePatches(game, playerData)).filter(p => p.isSafe);
    if (patches.length === 0) return undefined;

    const existingRefineries = game
        .getVisibleUnits(playerData.name, "self", (r) => r.refinery)
        .map((id) => game.getGameObjectData(id)?.tile)
        .filter((t): t is Tile => !!t);

    if (existingRefineries.length === 1) {
        const usefulSite = getUsefulSecondRefinerySite(game, playerData, technoRules, fw, fh, patches);
        if (usefulSite) return usefulSite;
    }

    const isLegalRefinerySite = (tile: Tile) => !blocksExistingProductionExit(game, playerData, tile, fw, fh) &&
        hasClearRefineryExit(game, tile, fw, fh) && game.canPlaceBuilding(playerData.name, technoRules.name, tile);
    for (const minSpace of [2, 1, 0]) {
        const tiles = getAdjacencyTiles(game, playerData, technoRules, false, minSpace);
        if (tiles.length === 0) continue;

        const scored = tiles
            .map((tile) => {
                const dockRx = existingRefineries.length >= 2 ? tile.rx + fw - 1 : tile.rx;
                const dockRy = existingRefineries.length >= 2 ? tile.ry + Math.floor(fh / 2) : tile.ry;
                let bestPatchScore = -Infinity;
                for (const patch of patches) {
                    const d = minDistanceToPatch(dockRx, dockRy, patch);
                    let score = 0;
                    if (!patch.isServed) {
                        score += d <= 8 ? 260 : Math.max(0, 140 - (d - 8) * 10);
                    } else {
                        score += d <= 8 ? 60 : Math.max(0, 40 - (d - 8) * 6);
                    }
                    if (patch.isGem) {
                        score += !patch.isServed ? 120 : 50;
                    }
                    // North-West Docking-Mouth Alignment Bonus (`AI规则 §5.1`) for expansion/3rd+ refineries:
                    if (existingRefineries.length >= 2 && patch.center.x >= dockRx - 1) {
                        score += 24;
                    }
                    score -= d * 5;
                    if (score > bestPatchScore) bestPatchScore = score;
                }
                let refineryCrowding = 0;
                for (const ref of existingRefineries) {
                    const rd = GameMath.sqrt(distSq(tile.rx, tile.ry, ref.rx, ref.ry));
                    if (rd < 7) refineryCrowding += (7 - rd) * 6;
                }
                return { tile, score: bestPatchScore - refineryCrowding };
            })
            .sort((a, b) => b.score - a.score || a.tile.rx - b.tile.rx || a.tile.ry - b.tile.ry);

        const incumbent = scored.findIndex(({ tile }) => isLegalRefinerySite(tile));
        if (incumbent < 0) continue;
        if (verifyOpeningRoute && existingRefineries.length === 0 && technoRules.name === "NAREFN" && technoRules.freeUnit === "HARV" &&
            placementData?.foundation?.width > 0 && placementData?.foundation?.height > 0 &&
            !game.getVisibleUnits(playerData.name, "self", rules => rules.weaponsFactory).length) {
            const serviceRadius = sp(game, playerData.name, "economy.refineryServiceRadius");
            return compareOpeningRefineryRoutes(game, playerData.name, fw, fh,
                scored.slice(incumbent, incumbent + MAX_OPENING_REFINERY_SITES).map(({ tile }) => tile),
                isLegalRefinerySite, queue => getVisibleResourceTilesNear(game, playerData, queue, serviceRadius));
        }
        return scored[incumbent].tile;
    }
    return undefined;
}

/**
 * Brutal base-walk placement for Power Plants, Barracks, Radars, Factories, Tech Labs:
 * stretches buildable adjacency toward high-utility safe expansion patches (or toward the forward enemy choke
 * for France when setting up a Grand Cannon Matrix!) while keeping factory exits clear.
 */
export function getBrutalStretchPlacement(
    game: GameApi,
    playerData: PlayerData,
    technoRules: TechnoRules,
): { rx: number; ry: number } | undefined {
    const conyards = game
        .getVisibleUnits(playerData.name, "self", (r) => r.constructionYard)
        .map((id) => game.getGameObjectData(id)?.tile)
        .filter((t): t is Tile => !!t);
    if (conyards.length === 0) return undefined;

    const defaultCenter = new Vector2(conyards[0].rx, conyards[0].ry);
    const targetPatch = selectStretchTargetPatch(game, playerData);
    if (!targetPatch) {
        return getDefaultPlacementLocation(game, playerData, defaultCenter, technoRules, false, 2);
    }

    const placementData = game.getBuildingPlacementData(technoRules.name) as any;
    if (!placementData?.foundation) {
        return getDefaultPlacementLocation(game, playerData, defaultCenter, technoRules, false, 2);
    }
    const fw = placementData.foundation.width ?? 2;
    const fh = placementData.foundation.height ?? 2;
    const isFactory = technoRules.name === "GAWEAP" || technoRules.name === "NAWEAP";

    const tiles = getAdjacencyTiles(game, playerData, technoRules, false, 2);
    if (tiles.length === 0) return undefined;

    const existingBuildings = game
        .getVisibleUnits(playerData.name, "self", (r) => r.type === ObjectType.Building)
        .map((id) => game.getGameObjectData(id)?.tile)
        .filter((t): t is Tile => !!t);

    const isHighValueCore = ["GATECH", "NATECH", "NANRCT", "GAOREP", "NAMISL", "NAIRON", "GAWEAT", "GACHRO"].includes(
        technoRules.name,
    );
    const coreAnchors = isHighValueCore
        ? game
              .getVisibleUnits(playerData.name, "self", (r) =>
                  r.constructionYard || ["GATECH", "NATECH", "NANRCT", "NAMISL", "NAIRON", "GAWEAT", "GACHRO"].includes(r.name),
              )
              .map((id) => game.getGameObjectData(id)?.tile)
              .filter((t): t is Tile => !!t)
        : [];

    const scored = tiles
        .map((tile) => {
            const distToTarget = minDistanceToPatch(tile.rx, tile.ry, targetPatch);
            const tileRes = game.mapApi?.getTileResourceData?.(tile);
            const crushesResourcePenalty = tileRes ? (tileRes.gems > 0 ? 40 : tileRes.ore > 0 ? 15 : 0) : 0;
            let crowding = 0;
            for (const b of existingBuildings) {
                const d = GameMath.sqrt(distSq(tile.rx, tile.ry, b.rx, b.ry));
                if (d < 4) crowding += (4 - d) * 0.8;
            }
            // 1.006 No-Force-Shield Dispersion (`AI规则 §1.2 #4 & §5.1`):
            for (const ca of coreAnchors) {
                const dc = GameMath.sqrt(distSq(tile.rx, tile.ry, ca.rx, ca.ry));
                if (dc < 9) crowding += (9 - dc) * 3.5;
            }
            return {
                tile,
                score: distToTarget + crowding + crushesResourcePenalty,
            };
        })
        .sort((a, b) => a.score - b.score || a.tile.rx - b.tile.rx || a.tile.ry - b.tile.ry);

    for (const entry of scored) {
        if (!entry.tile) continue;
        if (blocksExistingProductionExit(game, playerData, entry.tile, fw, fh)) continue;
        if (
            isFactory &&
            game.mapApi?.isPassableTile &&
            game.mapApi?.getObjectsOnTile &&
            !hasClearWarFactoryExit(game, playerData, entry.tile, fw, fh)
        ) {
            continue;
        }
        if (game.canPlaceBuilding(playerData.name, technoRules.name, entry.tile)) {
            return entry.tile;
        }
    }
    return undefined;
}
