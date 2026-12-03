import { GameApi, ObjectType, Vector2 } from "../../../game-api";

export interface SuspectedMirageTarget {
    id: number;
    tile: { rx: number; ry: number };
    pos: Vector2;
    lastConfirmedTick: number;
}

interface MirageWatchState {
    lastUpdatedTick: number;
    /** Last tick on which the expensive world-wide terrain scan ran */
    lastScanTick: number;
    /** Tiles whose initial static terrain objects have already been snapshotted on first reveal */
    snapshottedTiles: Set<string>;
    /** Terrain object IDs that were present on the very first tick their tile became visible (real map trees) */
    baselineTerrainIds: Set<number>;
    /** Baseline tile coordinate of each static terrain ID (real trees never move!) */
    baselineTerrainTileById: Map<number, string>;
    /** Object IDs that were legally observed as undisguised enemy `MGTK` Mirage Tanks while moving/firing */
    knownMirageUnitIds: Set<number>;
    /** Currently visible terrain-disguised Mirage Tanks requiring `OrderType.ForceAttack` */
    activeDisguisedMirages: Map<number, SuspectedMirageTarget>;
}

const mirageStateByGame = new WeakMap<GameApi, Map<string, MirageWatchState>>();

/** Terrain scan cadence while no enemy Mirage is known (~2s at 15 ticks/s). */
const MIRAGE_SCAN_INTERVAL_TICKS = 30;
/** Faster cadence once a Mirage is known, so its disguise/reveal transitions are tracked closely. */
const MIRAGE_FAST_SCAN_INTERVAL_TICKS = 6;

function getMirageState(game: GameApi, playerName: string): MirageWatchState {
    let byPlayer = mirageStateByGame.get(game);
    if (!byPlayer) {
        byPlayer = new Map();
        mirageStateByGame.set(game, byPlayer);
    }
    const tick = game.getCurrentTick();
    let st = byPlayer.get(playerName);
    if (!st || tick < st.lastUpdatedTick) {
        st = {
            lastUpdatedTick: -1,
            lastScanTick: -1,
            snapshottedTiles: new Set(),
            baselineTerrainIds: new Set(),
            baselineTerrainTileById: new Map(),
            knownMirageUnitIds: new Set(),
            activeDisguisedMirages: new Map(),
        };
        byPlayer.set(playerName, st);
    }
    return st;
}

/**
 * 1.006 Authentic Disguised Mirage Tank Detector (`红警1006高手战术与AI规则.pdf` §1.2 #1 & §5.3 & §6.2):
 *
 * Engine truth (`DisguiseTrait.ts` + `GameApi.ts` + `AttackTrait.ts`):
 * - When an enemy Mirage Tank (`MGTK`) stops moving, `DisguiseTrait` gives it a terrain tree disguise.
 * - While disguised, `getVisibleUnits(playerName, "enemy")` omits it (`appearance.type === ObjectType.Terrain`)
 *   and regular `OrderType.Attack` is blocked by `AttackTrait.canAttackThroughDisguise` unless `OrderType.ForceAttack` is used!
 * - `game.getAllTerrainObjects()` + `game.getGameObjectData(id)` legally returns all visible terrain-appearing objects.
 *
 * Detection rules (100% legal, zero hidden state):
 * 1. Record every visible enemy `MGTK` ID while it moves or fires (`knownMirageUnitIds`).
 * 2. The FIRST tick a tile `(rx, ry)` is visible, any terrain object on it (not already in `knownMirageUnitIds`)
 *    is recorded in `baselineTerrainIds` at `(rx, ry)`.
 * 3. On subsequent ticks, any visible terrain object ID that:
 *    - Is in `knownMirageUnitIds`, OR
 *    - Appears on an already-snapshotted tile `(rx, ry)` without being in `baselineTerrainIds`, OR
 *    - Changed tile coordinates from its baseline tree tile
 *    is an enemy disguised Mirage Tank!
 */
export function updateMirageDetector(game: GameApi, playerName: string): SuspectedMirageTarget[] {
    if (!game.getAllTerrainObjects || !game.getGameObjectData || !game.mapApi?.isVisibleTile) {
        return [];
    }
    const st = getMirageState(game, playerName);
    const tick = game.getCurrentTick();
    if (st.lastUpdatedTick === tick) {
        return [...st.activeDisguisedMirages.values()];
    }
    st.lastUpdatedTick = tick;

    // The scan below walks every world object and is by far the expensive part. Run it on a fixed
    // cadence, faster only once a Mirage is actually known, and reuse the last result in between.
    const hasMirageIntel = st.knownMirageUnitIds.size > 0 || st.activeDisguisedMirages.size > 0;
    const scanInterval = hasMirageIntel ? MIRAGE_FAST_SCAN_INTERVAL_TICKS : MIRAGE_SCAN_INTERVAL_TICKS;
    if (st.lastScanTick >= 0 && tick - st.lastScanTick < scanInterval) {
        return [...st.activeDisguisedMirages.values()];
    }
    st.lastScanTick = tick;

    // Step 1: Record any currently undisguised enemy Mirage Tanks (`MGTK` moving or firing)
    const visibleEnemyMirages = game.getVisibleUnits(playerName, "enemy", (r) => r.name === "MGTK");
    for (const id of visibleEnemyMirages) {
        st.knownMirageUnitIds.add(id);
        // Currently undisguised -> normal `getVisibleUnits` already sees it
        st.activeDisguisedMirages.delete(id);
    }

    // Step 2: Scan visible terrain-appearing objects and compare against static map tree baseline
    const terrainIds = game.getAllTerrainObjects();
    const seenDisguisedThisTick = new Set<number>();

    for (const id of terrainIds) {
        const obj = game.getGameObjectData(id);
        if (!obj || !obj.tile || (obj.type as any) !== ObjectType.Terrain) continue;
        const tileKey = `${obj.tile.rx},${obj.tile.ry}`;

        if (st.knownMirageUnitIds.has(id)) {
            seenDisguisedThisTick.add(id);
            st.activeDisguisedMirages.set(id, {
                id,
                tile: { rx: obj.tile.rx, ry: obj.tile.ry },
                pos: new Vector2(obj.tile.rx, obj.tile.ry),
                lastConfirmedTick: tick,
            });
            continue;
        }

        if (!st.snapshottedTiles.has(tileKey)) {
            // First time seeing this tile: register existing tree as static baseline terrain
            if (!st.baselineTerrainTileById.has(id)) {
                st.baselineTerrainIds.add(id);
                st.baselineTerrainTileById.set(id, tileKey);
            }
            continue;
        }

        const originalTileKey = st.baselineTerrainTileById.get(id);
        const isAnomalousNewTree = !st.baselineTerrainIds.has(id) || (originalTileKey !== undefined && originalTileKey !== tileKey);
        if (isAnomalousNewTree) {
            st.knownMirageUnitIds.add(id);
            seenDisguisedThisTick.add(id);
            st.activeDisguisedMirages.set(id, {
                id,
                tile: { rx: obj.tile.rx, ry: obj.tile.ry },
                pos: new Vector2(obj.tile.rx, obj.tile.ry),
                lastConfirmedTick: tick,
            });
        }
    }

    // Mark tiles under currently visible friendly/enemy units & terrain as snapshotted so any future fake tree on them is caught!
    for (const id of terrainIds) {
        const obj = game.getGameObjectData(id);
        if (obj?.tile) st.snapshottedTiles.add(`${obj.tile.rx},${obj.tile.ry}`);
    }
    const ownUnits = game.getVisibleUnits(playerName, "self");
    for (const id of ownUnits) {
        const u = game.getGameObjectData(id);
        if (!u?.tile) continue;
        // Mark a 5x5 neighborhood around own units as explored ground!
        for (let dx = -2; dx <= 2; dx++) {
            for (let dy = -2; dy <= 2; dy++) {
                const rx = u.tile.rx + dx;
                const ry = u.tile.ry + dy;
                const t = game.mapApi.getTile(rx, ry);
                if (t && game.mapApi.isVisibleTile(t, playerName)) {
                    st.snapshottedTiles.add(`${rx},${ry}`);
                }
            }
        }
    }

    // Purge disguised Mirage entries that moved/died or are no longer disguised terrain on visible tiles
    for (const [id, entry] of st.activeDisguisedMirages) {
        if (seenDisguisedThisTick.has(id)) continue;
        const t = game.mapApi.getTile(entry.tile.rx, entry.tile.ry);
        if (!t || game.mapApi.isVisibleTile(t, playerName) || tick - entry.lastConfirmedTick > 180) {
            st.activeDisguisedMirages.delete(id);
        }
    }

    return [...st.activeDisguisedMirages.values()].sort((a, b) => a.id - b.id);
}

export function getDisguisedMiragesNear(
    game: GameApi,
    playerName: string,
    origin: Vector2,
    radius: number,
): SuspectedMirageTarget[] {
    const all = updateMirageDetector(game, playerName);
    return all.filter((m) => m.pos.distanceTo(origin) <= radius);
}
