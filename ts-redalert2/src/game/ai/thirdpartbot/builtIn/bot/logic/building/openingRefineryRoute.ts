import { GameApi, ObjectType, SpeedType, Tile, ZoneType } from "../../../game-api";

export const MAX_OPENING_REFINERY_SITES = 8;
const MAX_ROUTE_STEPS = 16;
const MAX_EXPANDED_NODES = 96;
const MIN_TRAVEL_SAVING = 2;

interface MineTile {
    tile: Tile;
    ore: number;
    gems: number;
    patch: { isSafe: boolean };
}

type GroundNode = { tile: Tile; onBridge: boolean };

/** Prefer a shorter verified first War Miner trip among otherwise eligible sites. */
export function compareOpeningRefineryRoutes(
    game: GameApi, player: string, width: number, height: number, sites: readonly Tile[],
    isLegal: (tile: Tile) => boolean, getMineTiles: (queue: Tile) => readonly MineTile[],
): Tile {
    const [incumbent, ...alternatives] = sites;
    const map = game.mapApi;
    if (!alternatives.length || !map?.findPath || !map.getObjectsOnTile || !map.hasBridgeOnTile ||
        !map.getTile || !map.isPassableTile || !map.isVisibleTile || !game.getGameObjectData) return incumbent;

    // MapApi's legacy declaration describes its occupancy argument differently
    // from the same map tile returned by getTile and used by pathfinding.
    const occupancyTile = (tile: Tile) => tile as unknown as Parameters<typeof map.getObjectsOnTile>[0];
    const isVisibleGround = (tile: Tile) => map.isVisibleTile(tile, player) && !map.hasBridgeOnTile(occupancyTile(tile));
    const groundAt = (x: number, y: number, z: number) => {
        const tile = map.getTile(x, y);
        return tile && isVisibleGround(tile) && Math.abs(tile.z - z) < 2 &&
            map.isPassableTile(tile, SpeedType.Track, false, false) ? tile : undefined;
    };
    const isUnoccupied = (tile: Tile) => !map.getObjectsOnTile(occupancyTile(tile)).some(id => {
        const type = game.getGameObjectData(id)?.rules?.type;
        return type === ObjectType.Building || type === ObjectType.Overlay || type === ObjectType.Terrain ||
            ((type === ObjectType.Infantry || type === ObjectType.Vehicle) && game.getUnitData(id)?.zone !== ZoneType.Air);
    });

    const measure = (origin: Tile, travelLimit = Infinity) => {
        if (!isVisibleGround(origin)) return;
        // The native radius-one BackFirst finder starts here. If it is blocked,
        // leave the placement decision to the existing logic.
        const spawn = groundAt(origin.rx - 1, origin.ry, origin.z);
        const middleY = origin.ry + Math.floor(height / 2);
        const dock = groundAt(origin.rx + width - 1, middleY, origin.z);
        const queue = dock && groundAt(origin.rx + width, middleY, dock.z);
        if (!spawn || !dock || !queue || !isUnoccupied(spawn) || !isUnoccupied(queue)) return;

        const outsideFoundation = (tile: Tile) => tile.rx < origin.rx || tile.rx >= origin.rx + width ||
            tile.ry < origin.ry || tile.ry >= origin.ry + height;
        const excluded = (node: GroundNode) => node.onBridge || !isVisibleGround(node.tile) || !outsideFoundation(node.tile);
        const length = (from: Tile, to: Tile) => {
            if (from.id === to.id) return 0;
            const path: GroundNode[] = map.findPath(SpeedType.Track, { tile: from, onBridge: false }, { tile: to, onBridge: false }, {
                bestEffort: false, maxExpandedNodes: MAX_EXPANDED_NODES, excludeNodes: excluded,
            });
            // Terrain.computePath returns both endpoints, destination first.
            if (path[0]?.tile.id !== to.id || path[path.length - 1]?.tile.id !== from.id || path.length > MAX_ROUTE_STEPS + 1 ||
                path.some(excluded)) return;
            let diagonal = 0;
            for (let index = 1; index < path.length; index++) {
                const a = path[index - 1].tile;
                const b = path[index].tile;
                if (a.rx !== b.rx && a.ry !== b.ry) diagonal++;
            }
            return path.length - 1 + diagonal * (Math.SQRT2 - 1);
        };

        // Take the closest visible safe mine edge to the spawned vehicle, as
        // native auto-harvest searches outward from the miner. The dock leg
        // stops at the exterior queue because the proposed foundation is absent.
        const target = getMineTiles(queue)
            .filter(({ tile, patch }) => patch.isSafe && outsideFoundation(tile) && isVisibleGround(tile))
            .sort((a, b) => radius(spawn, a.tile) - radius(spawn, b.tile) || b.gems - a.gems || b.ore - a.ore ||
                radius(queue, a.tile) - radius(queue, b.tile) || a.tile.rx - b.tile.rx || a.tile.ry - b.tile.ry)[0];
        if (!target || radius(spawn, target.tile) + radius(target.tile, queue) > travelLimit) return;

        const outward = length(spawn, target.tile);
        if (outward === undefined) return;
        const inward = length(target.tile, queue);
        if (inward === undefined) return;
        return { travel: outward + inward, gems: target.gems > 0 };
    };

    const firstTrip = measure(incumbent);
    if (!firstTrip || firstTrip.travel < width + 1 + MIN_TRAVEL_SAVING) return incumbent;
    let best = incumbent;
    let bestTravel = firstTrip.travel;
    const meaningfulTravel = firstTrip.travel - MIN_TRAVEL_SAVING;
    for (const site of alternatives) {
        if (!isLegal(site)) continue;
        const trip = measure(site, Math.min(meaningfulTravel, bestTravel));
        // Keep the same ore grade so a modest travel saving cannot give up gems.
        if (!trip || trip.gems !== firstTrip.gems || trip.travel > meaningfulTravel || trip.travel >= bestTravel) continue;
        best = site;
        bestTravel = trip.travel;
    }
    return best;
}

function radius(a: Tile, b: Tile): number {
    return Math.max(Math.abs(a.rx - b.rx), Math.abs(a.ry - b.ry));
}
