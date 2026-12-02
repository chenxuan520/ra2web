import { isObservedLivingUnit } from "./observedUnit";
import { GameApi, GameMath, LandType, ObjectType, SpeedType, Tile, UnitData, Vector2, ZoneType } from "../../../game-api";
import { isOwnedByNeutral } from "./utils";
import { estimatedDefenseRange, getEnemyMovementSummary, getKnownEnemyBuildings, isArmedEnemyStructure, updateEnemyIntel } from "./enemyIntel";

const CELL_SIZE = 4; // 4x4 tile tactical cell -> 30x30 grid (900 cells) on a 120x120 map

export interface StaticTerrainGrid {
    mapWidth: number;
    mapHeight: number;
    cols: number;
    rows: number;
    /** Mean passable elevation (`tile.z`) in cell */
    elevation: Float32Array;
    /** Fraction of track-passable tiles in local 3x3 cell neighborhood `[0..1]` */
    openness: Float32Array;
    /** Positive when cell sits on a cliff/ridge plateau overlooking lower neighboring cells */
    highGroundBonus: Float32Array;
    /** High on wide plateau cells overlooking a nearby narrow ramp, bridgehead, or valley choke */
    chokeControl: Float32Array;
    /** 1 if cell contains a ramp (`rampType > 0`) or bridge */
    isTransition: Uint8Array;
}

export interface DynamicBattlefieldField {
    tick: number;
    terrain: StaticTerrainGrid;
    friendlyPower: Float32Array;
    friendlyStaticCover: Float32Array;
    enemyThreat: Float32Array;
    enemyMomentum: Float32Array;
}

export interface SpatialSample {
    elevation: number;
    openness: number;
    highGroundBonus: number;
    chokeControl: number;
    friendlyPower: number;
    friendlyStaticCover: number;
    enemyThreat: number;
    enemyMomentum: number;
    /** Signed territorial control: `friendlyPower - enemyThreat - 0.85 * enemyMomentum` */
    netControl: number;
}

const staticTerrainByGame = new WeakMap<GameApi, StaticTerrainGrid>();
const dynamicFieldByGame = new WeakMap<GameApi, Map<string, DynamicBattlefieldField>>();

const DYNAMIC_REFRESH_TICKS = 12;

function cellIndex(cols: number, rows: number, gx: number, gy: number): number {
    const cx = Math.max(0, Math.min(cols - 1, gx));
    const cy = Math.max(0, Math.min(rows - 1, gy));
    return cy * cols + cx;
}

/**
 * Compute static map terrain topology ONCE per match:
 * - Elevation plateaus (`tile.z` -> real `RangeHelper` range bonus & `LosHelper` one-way cliff LoS!)
 * - Corridor openness (`[0..1]` -> wide concave plains vs narrow valleys/bridges)
 * - Chokepoint & ramp-top control value (`plateau overlooking a ramp/bridge/narrow choke`)
 */
export function getStaticTerrainGrid(game: GameApi): StaticTerrainGrid {
    const cached = staticTerrainByGame.get(game);
    if (cached) return cached;

    const size = game.mapApi?.getRealMapSize?.() ?? { width: 100, height: 100 };
    const mapWidth = Math.max(16, size.width);
    const mapHeight = Math.max(16, size.height);
    const cols = Math.ceil(mapWidth / CELL_SIZE);
    const rows = Math.ceil(mapHeight / CELL_SIZE);
    const total = cols * rows;

    const rawElev = new Float32Array(total);
    const rawPassRatio = new Float32Array(total);
    const isTransition = new Uint8Array(total);
    const hasCliffAdj = new Uint8Array(total);

    const hasTileApi = Boolean(game.mapApi?.getTile && game.mapApi?.isPassableTile);

    for (let gy = 0; gy < rows; gy++) {
        for (let gx = 0; gx < cols; gx++) {
            const idx = gy * cols + gx;
            if (!hasTileApi) {
                rawPassRatio[idx] = 1;
                continue;
            }
            let zSum = 0;
            let passCount = 0;
            let sampleCount = 0;
            let transition = 0;
            let cliff = 0;

            for (let dy = 0; dy < CELL_SIZE; dy++) {
                const ry = gy * CELL_SIZE + dy;
                if (ry >= mapHeight) continue;
                for (let dx = 0; dx < CELL_SIZE; dx++) {
                    const rx = gx * CELL_SIZE + dx;
                    if (rx >= mapWidth) continue;
                    const tile: Tile | undefined = game.mapApi.getTile(rx, ry);
                    if (!tile) continue;
                    sampleCount++;
                    if ((tile.rampType ?? 0) > 0 || game.mapApi.hasBridgeOnTile?.(tile as any)) {
                        transition = 1;
                    }
                    try {
                        if (tile.landType === LandType.Cliff) {
                            cliff = 1;
                        }
                    } catch {
                        // Shrouded test-mock tiles may guard `landType`
                    }
                    if (game.mapApi.isPassableTile(tile, SpeedType.Track, false, false)) {
                        passCount++;
                        zSum += tile.z ?? 0;
                    }
                }
            }

            rawPassRatio[idx] = sampleCount > 0 ? passCount / sampleCount : 0;
            rawElev[idx] = passCount > 0 ? zSum / passCount : 0;
            isTransition[idx] = transition;
            hasCliffAdj[idx] = cliff;
        }
    }

    const openness = new Float32Array(total);
    const highGroundBonus = new Float32Array(total);
    const chokeControl = new Float32Array(total);

    // First pass: local 3x3 cell openness & elevation differential against surrounding passable terrain
    for (let gy = 0; gy < rows; gy++) {
        for (let gx = 0; gx < cols; gx++) {
            const idx = gy * cols + gx;
            if (rawPassRatio[idx] <= 0.15) continue;

            let openSum = 0;
            let openCnt = 0;
            let lowerNeighborDrop = 0;
            let lowerNeighborCnt = 0;

            for (let oy = -2; oy <= 2; oy++) {
                for (let ox = -2; ox <= 2; ox++) {
                    const nx = gx + ox;
                    const ny = gy + oy;
                    if (nx < 0 || nx >= cols || ny < 0 || ny >= rows) continue;
                    const nIdx = ny * cols + nx;
                    if (Math.abs(ox) <= 1 && Math.abs(oy) <= 1) {
                        openSum += rawPassRatio[nIdx];
                        openCnt++;
                    }
                    if (rawPassRatio[nIdx] > 0.2 && rawElev[idx] > rawElev[nIdx] + 0.5) {
                        lowerNeighborDrop += rawElev[idx] - rawElev[nIdx];
                        lowerNeighborCnt++;
                    }
                }
            }

            openness[idx] = openCnt > 0 ? openSum / openCnt : rawPassRatio[idx];
            if (lowerNeighborCnt > 0) {
                const meanDrop = lowerNeighborDrop / lowerNeighborCnt;
                const cliffFactor = hasCliffAdj[idx] ? 1.25 : 1.0;
                highGroundBonus[idx] = Math.min(25, meanDrop * 5.5 * cliffFactor);
            }
        }
    }

    // Second pass: Chokepoint Overlook Convolution — reward wide passable cells (`openness >= 0.5`)
    // situated 1..2 cells (`4..10` tiles) from a ramp, bridgehead, or narrow pass (`0.15 <= openness <= 0.45`)!
    for (let gy = 0; gy < rows; gy++) {
        for (let gx = 0; gx < cols; gx++) {
            const idx = gy * cols + gx;
            if (rawPassRatio[idx] < 0.45) continue;

            let bestChoke = 0;
            for (let oy = -2; oy <= 2; oy++) {
                for (let ox = -2; ox <= 2; ox++) {
                    if (ox === 0 && oy === 0) continue;
                    const nx = gx + ox;
                    const ny = gy + oy;
                    if (nx < 0 || nx >= cols || ny < 0 || ny >= rows) continue;
                    const nIdx = ny * cols + nx;
                    if (rawPassRatio[nIdx] < 0.15) continue;

                    const isNarrowOrRamp = isTransition[nIdx] === 1 || (openness[nIdx] >= 0.15 && openness[nIdx] <= 0.46);
                    if (!isNarrowOrRamp) continue;

                    const elevEdge = Math.max(0, rawElev[idx] - rawElev[nIdx]);
                    const widthAdvantage = Math.max(0, openness[idx] - openness[nIdx]);
                    const val = (isTransition[nIdx] ? 10 : 6) + widthAdvantage * 16 + elevEdge * 4;
                    if (val > bestChoke) bestChoke = val;
                }
            }
            chokeControl[idx] = Math.min(28, bestChoke);
        }
    }

    const grid: StaticTerrainGrid = {
        mapWidth,
        mapHeight,
        cols,
        rows,
        elevation: rawElev,
        openness,
        highGroundBonus,
        chokeControl,
        isTransition,
    };
    staticTerrainByGame.set(game, grid);
    return grid;
}

function unitCombatWeight(unit: { name: string; type?: ObjectType | string; zone?: ZoneType; rules?: any }): {
    weight: number;
    radiusCells: number;
    isStatic: boolean;
} {
    const name = unit.name;
    if (name === "GTGCAN") return { weight: 85, radiusCells: 4, isStatic: true };
    if (name === "TESLA" || name === "ATESLA") return { weight: 58, radiusCells: 2, isStatic: true };
    if (name === "GAPILL" || name === "NALASR") return { weight: 28, radiusCells: 2, isStatic: true };
    if (name === "APOC") return { weight: 46, radiusCells: 2, isStatic: false };
    if (name === "SREF" || name === "MGTK") return { weight: 38, radiusCells: 3, isStatic: false };
    if (name === "HTNK") return { weight: 32, radiusCells: 2, isStatic: false };
    if (name === "MTNK") return { weight: 27, radiusCells: 2, isStatic: false };
    if (name === "ZEP") return { weight: 60, radiusCells: 2, isStatic: false };
    if (name === "FV" || name === "HTK") return { weight: 18, radiusCells: 2, isStatic: false };
    if (name === "DRON" || name === "TERROR") return { weight: 26, radiusCells: 2, isStatic: false };
    if (unit.zone === ZoneType.Air) return { weight: 22, radiusCells: 2, isStatic: false };
    if ((unit.type as any) === ObjectType.Building && isArmedEnemyStructure(unit as any)) {
        return { weight: 32, radiusCells: 2, isStatic: true };
    }
    if ((unit.type as any) === ObjectType.Infantry && name !== "DOG" && name !== "ADOG") {
        return { weight: 9, radiusCells: 1, isStatic: false };
    }
    return { weight: 0, radiusCells: 0, isStatic: false };
}

function splatInfluence(
    grid: Float32Array,
    cols: number,
    rows: number,
    rx: number,
    ry: number,
    weight: number,
    radiusCells: number,
): void {
    if (weight <= 0 || radiusCells <= 0) return;
    const cgx = Math.floor(rx / CELL_SIZE);
    const cgy = Math.floor(ry / CELL_SIZE);
    const rSq = (radiusCells + 0.5) * (radiusCells + 0.5);
    for (let dy = -radiusCells; dy <= radiusCells; dy++) {
        const ny = cgy + dy;
        if (ny < 0 || ny >= rows) continue;
        for (let dx = -radiusCells; dx <= radiusCells; dx++) {
            const nx = cgx + dx;
            if (nx < 0 || nx >= cols) continue;
            const dSq = dx * dx + dy * dy;
            if (dSq > rSq) continue;
            const falloff = 1 - GameMath.sqrt(dSq) / (radiusCells + 1);
            grid[ny * cols + nx] += weight * falloff;
        }
    }
}

/**
 * Refresh dynamic battlefield potential fields for `playerName` (cached for 12 ticks):
 * Splatting friendly firepower, static defense umbrellas, observed/remembered enemy threat,
 * and forward-projected enemy movement momentum rays!
 */
export function getBattlefieldField(game: GameApi, playerName: string): DynamicBattlefieldField {
    const terrain = getStaticTerrainGrid(game);
    let byPlayer = dynamicFieldByGame.get(game);
    if (!byPlayer) {
        byPlayer = new Map();
        dynamicFieldByGame.set(game, byPlayer);
    }
    const tick = game.getCurrentTick();
    const cached = byPlayer.get(playerName);
    if (cached && tick >= cached.tick && tick - cached.tick < DYNAMIC_REFRESH_TICKS) {
        return cached;
    }

    const total = terrain.cols * terrain.rows;
    const friendlyPower = new Float32Array(total);
    const friendlyStaticCover = new Float32Array(total);
    const enemyThreat = new Float32Array(total);
    const enemyMomentum = new Float32Array(total);

    // 1. Friendly combat forces & static defense umbrellas
    const ownIds = game.getVisibleUnits(playerName, "self", (r) => r.isSelectableCombatant || Boolean(r.primary || r.secondary));
    for (const id of ownIds) {
        const u = game.getUnitData?.(id) ?? game.getGameObjectData?.(id);
        if (!u?.tile || u.rules?.harvester) continue;
        const { weight, radiusCells, isStatic } = unitCombatWeight(u as any);
        if (weight <= 0) continue;
        splatInfluence(friendlyPower, terrain.cols, terrain.rows, u.tile.rx, u.tile.ry, weight, radiusCells);
        if (isStatic) {
            splatInfluence(friendlyStaticCover, terrain.cols, terrain.rows, u.tile.rx, u.tile.ry, weight, radiusCells);
        }
    }

    // 2. Visible enemy forces
    const visibleEnemyIds = new Set<number>();
    const visEnemies = game.getVisibleUnits(playerName, "enemy", () => true);
    for (const id of visEnemies) {
        const e = game.getUnitData?.(id);
        if (!isObservedLivingUnit(e) || isOwnedByNeutral(e) || e.rules?.harvester) continue;
        visibleEnemyIds.add(id);
        const { weight, radiusCells } = unitCombatWeight(e);
        const rCells =
            (e.type as any) === ObjectType.Building && isArmedEnemyStructure(e)
                ? Math.max(2, Math.ceil(estimatedDefenseRange(e, game) / CELL_SIZE))
                : radiusCells;
        splatInfluence(enemyThreat, terrain.cols, terrain.rows, e.tile.rx, e.tile.ry, weight, rCells);
    }

    // 3. Remembered unseen enemy buildings/units + Forward-Projected Velocity Rays (`enemyMomentum`)!
    if (game.getPlayers) {
        const intel = updateEnemyIntel(game, playerName);
        for (const b of intel.buildings.values()) {
            if (visibleEnemyIds.has(b.id) || !b.isArmedDefense) continue;
            const rangeCells = b.name === "GTGCAN" ? 4 : 2;
            const w = b.name === "GTGCAN" ? 85 : b.name === "TESLA" || b.name === "ATESLA" ? 55 : 28;
            splatInfluence(enemyThreat, terrain.cols, terrain.rows, b.tile.rx, b.tile.ry, w * 0.85, rangeCells);
        }
        for (const u of intel.mobileUnits.values()) {
            const age = tick - u.lastSeenTick;
            if (!visibleEnemyIds.has(u.id) && age <= 360) {
                const decay = 1 - age / 450;
                const { weight, radiusCells } = unitCombatWeight(u as any);
                splatInfluence(enemyThreat, terrain.cols, terrain.rows, u.tile.rx, u.tile.ry, weight * decay * 0.7, radiusCells);
            }
        }

        // Project moving enemy squads forward along their velocity vector `(pos + v * tau)` for tau in {30, 60, 90} ticks!
        const moveSummary = getEnemyMovementSummary(game, playerName);
        for (const squad of moveSummary.movingSquads) {
            const baseW = Math.min(120, squad.count * 26);
            for (const horizon of [30, 60, 90]) {
                const px = squad.centroid.x + squad.velocity.x * horizon;
                const py = squad.centroid.y + squad.velocity.y * horizon;
                const timeDecay = 1 - horizon / 135;
                splatInfluence(enemyMomentum, terrain.cols, terrain.rows, px, py, baseW * timeDecay, 3);
            }
        }
    }

    const field: DynamicBattlefieldField = {
        tick,
        terrain,
        friendlyPower,
        friendlyStaticCover,
        enemyThreat,
        enemyMomentum,
    };
    byPlayer.set(playerName, field);
    return field;
}

/**
 * O(1) continuous query of all terrain & combat potential fields at any map point `(rx, ry)`.
 */
export function sampleBattlefieldAt(game: GameApi, playerName: string, rx: number, ry: number): SpatialSample {
    const f = getBattlefieldField(game, playerName);
    const gx = Math.floor(rx / CELL_SIZE);
    const gy = Math.floor(ry / CELL_SIZE);
    const idx = cellIndex(f.terrain.cols, f.terrain.rows, gx, gy);

    // Exact tile elevation when available, falling back to cell average
    const exactTile = game.mapApi?.getTile?.(Math.round(rx), Math.round(ry));
    const elevation = exactTile?.z ?? f.terrain.elevation[idx];
    const openness = f.terrain.openness[idx];
    const highGroundBonus = f.terrain.highGroundBonus[idx];
    const chokeControl = f.terrain.chokeControl[idx];
    const friendlyPower = f.friendlyPower[idx];
    const friendlyStaticCover = f.friendlyStaticCover[idx];
    const enemyThreat = f.enemyThreat[idx];
    const enemyMomentum = f.enemyMomentum[idx];

    return {
        elevation,
        openness,
        highGroundBonus,
        chokeControl,
        friendlyPower,
        friendlyStaticCover,
        enemyThreat,
        enemyMomentum,
        netControl: friendlyPower - enemyThreat - enemyMomentum * 0.85,
    };
}

/**
 * Evaluate path-integrated corridor safety & terrain advantage along a line segment `from -> to`
 * so flanking wings, MCV convoys, Engineers, and Spiders automatically pick low-threat, high-advantage corridors!
 */
export function evaluateCorridorPotential(
    game: GameApi,
    playerName: string,
    from: Vector2,
    to: Vector2,
    samples = 6,
): { totalThreat: number; totalMomentum: number; meanHighGround: number; minOpenness: number } {
    let totalThreat = 0;
    let totalMomentum = 0;
    let hgSum = 0;
    let minOpenness = 1;

    for (let i = 1; i <= samples; i++) {
        const t = i / samples;
        const x = from.x + (to.x - from.x) * t;
        const y = from.y + (to.y - from.y) * t;
        const s = sampleBattlefieldAt(game, playerName, x, y);
        totalThreat += s.enemyThreat;
        totalMomentum += s.enemyMomentum;
        hgSum += s.highGroundBonus;
        if (s.openness < minOpenness) minOpenness = s.openness;
    }

    return {
        totalThreat: totalThreat / samples,
        totalMomentum: totalMomentum / samples,
        meanHighGround: hgSum / samples,
        minOpenness,
    };
}
