import { GameApi, GameMath, ObjectType, PlayerData, SpeedType, TechnoRules, Tile, UnitData, Vector2 } from "../../../game-api";
import { getAdjacencyTiles, getDefaultPlacementLocation } from "./buildingRules";
import { hasClearWarFactoryExit } from "./firstFactoryPlacement";

export interface VisibleResourcePatch {
    id: string;
    tiles: { tile: Tile; ore: number; gems: number }[];
    center: Vector2;
    oreValue: number;
    gemValue: number;
    isGem: boolean;
    isServed: boolean;
    isSafe: boolean;
    distToStart: number;
}

type PatchCacheEntry = {
    tick: number;
    byPlayer: Map<string, VisibleResourcePatch[]>;
};

const patchCache = new WeakMap<GameApi, PatchCacheEntry>();

const PATCH_LINK_DIST_SQ = 36; // 6 tiles, matching eco patch clustering
const REFINERY_SERVE_DIST_SQ = 64; // <= 8 tiles guarantees <= 9 telemetry threshold

function distSq(x1: number, y1: number, x2: number, y2: number): number {
    const dx = x1 - x2;
    const dy = y1 - y2;
    return dx * dx + dy * dy;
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
        .map((id) => game.getGameObjectData(id)?.tile)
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
        const isServed = cluster.some((item) =>
            refineries.some((ref) => distSq(ref.rx, ref.ry, item.tile.rx, item.tile.ry) <= REFINERY_SERVE_DIST_SQ),
        );
        const isSafe = !enemyCombatants.some((e) => distSq(e.tile.rx, e.tile.ry, cx, cy) <= 14 * 14);
        const minDistToStart = Math.min(
            ...cluster.map((item) => GameMath.sqrt(distSq(startX, startY, item.tile.rx, item.tile.ry))),
        );

        patches.push({
            id: `${cluster[0].tile.rx}_${cluster[0].tile.ry}`,
            tiles: cluster,
            center: new Vector2(cx, cy),
            oreValue,
            gemValue,
            isGem: gemValue > 0 && gemValue >= oreValue * 0.4,
            isServed,
            isSafe,
            distToStart: minDistToStart,
        });
    }

    entry.byPlayer.set(playerData.name, patches);
    return patches;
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

/**
 * Choose the highest-priority resource patch to stretch our base toward:
 * 1. Safe unserved gem patch within 46 tiles of start
 * 2. Safe unserved ore patch within 44 tiles of start
 * 3. Safe gem patch within 46 tiles
 * 4. Closest safe patch overall
 */
export function selectStretchTargetPatch(game: GameApi, playerData: PlayerData): VisibleResourcePatch | undefined {
    const patches = getVisibleResourcePatches(game, playerData).filter((p) => p.isSafe);
    if (patches.length === 0) return undefined;

    const unservedGems = patches
        .filter((p) => !p.isServed && p.isGem && p.distToStart <= 46)
        .sort((a, b) => a.distToStart - b.distToStart || b.gemValue - a.gemValue || a.id.localeCompare(b.id));
    if (unservedGems.length > 0) return unservedGems[0];

    const unservedOre = patches
        .filter((p) => !p.isServed && p.distToStart <= 44)
        .sort((a, b) => a.distToStart - b.distToStart || b.oreValue - a.oreValue || a.id.localeCompare(b.id));
    if (unservedOre.length > 0) return unservedOre[0];

    const anyGems = patches
        .filter((p) => p.isGem && p.distToStart <= 46)
        .sort((a, b) => a.distToStart - b.distToStart || a.id.localeCompare(b.id));
    if (anyGems.length > 0) return anyGems[0];

    return [...patches].sort((a, b) => a.distToStart - b.distToStart || a.id.localeCompare(b.id))[0];
}

/**
 * Brutal refinery placement: prioritize newly serving an unserved gem/ore patch within <= 8 tiles
 * so harvesters have ultra-short turnarounds and multi-patch economy scales rapidly.
 */
export function getBrutalRefineryPlacement(
    game: GameApi,
    playerData: PlayerData,
    technoRules: TechnoRules,
): { rx: number; ry: number } | undefined {
    const placementData = game.getBuildingPlacementData(technoRules.name) as any;
    const fw = placementData?.foundation?.width ?? 4;
    const fh = placementData?.foundation?.height ?? 3;
    const patches = getVisibleResourcePatches(game, playerData).filter((p) => p.isSafe);
    if (patches.length === 0) return undefined;

    const existingRefineries = game
        .getVisibleUnits(playerData.name, "self", (r) => r.refinery)
        .map((id) => game.getGameObjectData(id)?.tile)
        .filter((t): t is Tile => !!t);

    for (const minSpace of [2, 1, 0]) {
        const tiles = getAdjacencyTiles(game, playerData, technoRules, false, minSpace);
        if (tiles.length === 0) continue;

        const scored = tiles
            .map((tile) => {
                let bestPatchScore = -Infinity;
                for (const patch of patches) {
                    const d = minDistanceToPatch(tile.rx, tile.ry, patch);
                    let score = 0;
                    if (!patch.isServed) {
                        score += d <= 8 ? 260 : Math.max(0, 140 - (d - 8) * 10);
                    } else {
                        score += d <= 8 ? 60 : Math.max(0, 40 - (d - 8) * 6);
                    }
                    if (patch.isGem) {
                        score += !patch.isServed ? 120 : 50;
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

        for (const entry of scored) {
            if (
                entry.tile &&
                !blocksExistingProductionExit(game, playerData, entry.tile, fw, fh) &&
                hasClearRefineryExit(game, entry.tile, fw, fh) &&
                game.canPlaceBuilding(playerData.name, technoRules.name, entry.tile)
            ) {
                return entry.tile;
            }
        }
    }
    return undefined;
}

/**
 * Brutal base-walk placement for Power Plants, Barracks, Radars, Factories, Tech Labs:
 * stretches buildable adjacency toward unserved gem/ore patches while preserving the 2-tile spacing rule
 * and keeping factory exits clear.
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
