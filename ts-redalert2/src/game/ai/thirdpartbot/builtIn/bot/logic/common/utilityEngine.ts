import { GameApi, GameMath, LandType, ObjectType, PlayerData, SpeedType, TechnoRules, Tile, UnitData, Vector2, ZoneType } from "../../../game-api";
import { countCoreTanks, readStrategicSituation } from "../../strategy/nationalComposition";
import { getAdjacencyTiles } from "../building/buildingRules";
import { blocksExistingProductionExit, getVisibleResourcePatches, scoreResourcePatchUtility } from "../building/baseStretchPlacement";
import { evaluateCorridorPotential, sampleBattlefieldAt } from "./battlefieldField";
import { getEnemyMovementSummary, getKnownEnemyBuildings, predictIncomingThreatsToPoint } from "./enemyIntel";
import { getKnownEnemyDirections } from "./knownEnemyDirections";
import { isObservedLivingUnit } from "./observedUnit";
import { evaluateOpponentDoctrine } from "./opponentDoctrine";
import { isSovietCountry } from "../../strategy/basicInfantryBudget";

const pocketBunkerUsedByGame = new WeakMap<GameApi, Set<string>>();

export function markPocketBunkerConsumed(game: GameApi, playerName: string): void {
    let sSet = pocketBunkerUsedByGame.get(game);
    if (!sSet) {
        sSet = new Set();
        pocketBunkerUsedByGame.set(game, sSet);
    }
    sSet.add(playerName);
}

export function hasConsumedPocketBunker(game: GameApi, playerName: string): boolean {
    return Boolean(pocketBunkerUsedByGame.get(game)?.has(playerName));
}

function dist(x1: number, y1: number, x2: number, y2: number): number {
    return GameMath.sqrt((x1 - x2) ** 2 + (y1 - y2) ** 2);
}

export interface DefenseWeaponProfile {
    range: number;
    minRange: number;
    powerDrain: number;
    isSiegeArtillery: boolean;
}

export function inspectDefenseWeaponProfile(game: GameApi, rules: TechnoRules): DefenseWeaponProfile {
    const weapon = rules.primary && game.rulesApi?.getWeapon ? game.rulesApi.getWeapon(rules.primary) : undefined;
    const range = weapon?.range ?? (rules.name === "GTGCAN" ? 15 : rules.name === "TESLA" || rules.name === "ATESLA" ? 8.5 : 6);
    const minRange = weapon?.minimumRange ?? (rules.name === "GTGCAN" ? 3 : 0);
    const powerDrain = Math.max(0, -(rules.power ?? 0));
    return {
        range,
        minRange,
        powerDrain,
        isSiegeArtillery: range >= 12,
    };
}

/**
 * Determine the primary strategic threat direction (`unit vector` from our base center toward enemy base / enemy main army).
 */
export function getPrimaryFrontDirection(game: GameApi, player: PlayerData): { origin: Vector2; enemyFocus: Vector2; dir: Vector2 } {
    const origin = player.startLocation ?? new Vector2(20, 20);
    let enemyFocus: Vector2 | undefined;

    if (game.getPlayers) {
        const move = getEnemyMovementSummary(game, player.name);
        if (move.mainArmy) {
            enemyFocus = move.mainArmy.projectedPos;
        }
        if (!enemyFocus) {
            const knownB = getKnownEnemyBuildings(game, player.name);
            if (knownB.length > 0) {
                enemyFocus = new Vector2(knownB[0].tile.rx, knownB[0].tile.ry);
            }
        }
        if (!enemyFocus && game.mapApi?.getStartingLocations) {
            enemyFocus = getKnownEnemyDirections(game, player)[0];
        }
    }

    const mapSize = game.mapApi?.getRealMapSize?.() ?? { width: 100, height: 100 };
    enemyFocus ??= new Vector2(mapSize.width - origin.x, mapSize.height - origin.y);
    const raw = enemyFocus.clone().sub(origin);
    const len = raw.length();
    const dir = len > 0.1 ? raw.multiplyScalar(1 / len) : new Vector2(1, 0);
    return { origin, enemyFocus, dir };
}

/**
 * Continuous Marginal Utility Evaluator for Static Defense Matrix (`QueueType.Armory`):
 * - Generalizes French Grand Cannon Matrix (`range >= 12`, 1 -> 2 -> 3 -> 4 interlocking cannons)
 *   and automatic Point-Defense Blind-Spot Screens (`minRange == 0`, e.g. `GAPILL`) from weapon rules & economy state!
 */
export function evaluateDefenseMatrixPriority(
    game: GameApi,
    player: PlayerData,
    option: TechnoRules,
    committed: boolean,
): number | undefined {
    const profile = inspectDefenseWeaponProfile(game, option);
    const s = readStrategicSituation(game, player);
    const core = countCoreTanks(s);
    const refineries = (s.own.GAREFN ?? 0) + (s.own.NAREFN ?? 0);
    const factories = (s.own.GAWEAP ?? 0) + (s.own.NAWEAP ?? 0);
    const owned = s.own[option.name] ?? 0;
    const freePower = (player.power?.total ?? 0) - (player.power?.drain ?? 0);

    // 1. Long-Range Siege Area Defense Matrix (`range >= 12`, e.g. `GTGCAN` Grand Cannon):
    if (profile.isSiegeArtillery) {
        const matrixCap =
            refineries >= 2 && s.harvesters >= 4 && core >= 7
                ? 3
                : refineries >= 2 && s.harvesters >= 3 && core >= 5
                  ? 2
                  : refineries >= 2 && s.harvesters >= 2 && core >= 3
                    ? 1
                    : 0;

        if (owned >= matrixCap) return 0;
        if (committed) {
            return freePower >= profile.powerDrain && !player.power?.isLowPower ? 64 : 36;
        }
        if (factories < 1 || refineries < 2 || s.harvesters < 2 || core < 3) return 0;
        if (freePower < profile.powerDrain || player.power?.isLowPower) return 0;

        const liquidity = s.credits - (owned === 0 ? 900 : owned === 1 ? 1350 : 1950);
        if (liquidity < 0) return 0;

        const enemyLandWeight = Math.min(18, (s.enemy.vehicles ?? 0) * 3 + (s.enemy.infantry ?? 0));
        const marginalUtility = 58 - owned * 4 + Math.min(8, liquidity / 300) + enemyLandWeight * 0.35;
        return Math.round(Math.max(44, Math.min(65, marginalUtility)));
    }

    // 2. Point-Defense Screen (`GAPILL` / `NALASR`):
    //    (a) Emergency Body-Block Bunker (`被坦克进攻时秒造地堡格挡伤害`) when >= 2 enemy vehicles push home;
    //    (b) Blind-spot screen for `GTGCAN`;
    //    (c) Peacetime Ready Pocket Bunker (`手里常备1座就绪地堡，0耗电随时0帧秒拍格挡!`).
    if (option.name === "GAPILL" || option.name === "NALASR") {
        const start = player.startLocation;
        const anchors = game
            .getVisibleUnits(player.name, "self", (r) => r.constructionYard || r.weaponsFactory || r.refinery)
            .map((id) => game.getUnitData?.(id) ?? game.getGameObjectData?.(id))
            .filter((u): u is UnitData => !!u && !!u.tile);

        const attackingVehiclesAtHome = game
            .getVisibleUnits(player.name, "enemy", (r) => r.type === ObjectType.Vehicle && r.isSelectableCombatant && !r.harvester)
            .map((id) => game.getUnitData?.(id))
            .filter(
                (e): e is UnitData =>
                    !!e &&
                    !!e.tile &&
                    ((!!start && dist(e.tile.rx, e.tile.ry, start.x, start.y) <= 22) ||
                        anchors.some((a) => dist(e.tile.rx, e.tile.ry, a.tile.rx, a.tile.ry) <= 20)),
            ).length;

        const approachingVehicleSquad =
            !!start &&
            refineries >= 2 &&
            game.getPlayers &&
            predictIncomingThreatsToPoint(game, player.name, start, 30, 60, 14).filter(
                (u) => u.rules?.type === ObjectType.Vehicle,
            ).length >= 3;

        if ((attackingVehiclesAtHome >= 2 || approachingVehicleSquad) && refineries >= 2 && owned < 2 && factories >= 1 && (committed || s.credits >= 500)) {
            return committed ? 88 : 84;
        }
        if ((s.own.GTGCAN ?? 0) >= 1) {
            if (owned < 1 && !player.power?.isLowPower && (committed || s.credits >= 800)) {
                return committed ? 60 : 54;
            }
        }
    }

    return undefined;
}

/**
 * Required proactive power buffer for upcoming high-drain siege defenses (`range >= 12`, e.g. `GTGCAN` -100 power)
 * so the grid NEVER blacks out when the next matrix cannon is placed!
 */
export function getRequiredMatrixPowerBuffer(game: GameApi, player: PlayerData): number {
    if (player.country?.name === "French") {
        const s = readStrategicSituation(game, player);
        const hasRadar = (s.own.GAAIRC ?? 0) > 0;
        const cannons = s.own.GTGCAN ?? 0;
        if (hasRadar && cannons < 4 && s.harvesters >= 2) {
            return 125;
        }
    }
    return 15;
}

/**
 * Spatial Potential-Field Placement for Static Defense Matrix (`selectOptimalDefenseMatrixTile`):
 * - Places Siege Artillery (`range >= 12`) on **forward high-ground plateaus & chokepoint overlooks**
 *   with **5..11 tile interlocking mutual crossfire** (`品字形互保巨炮阵`) covering Refineries & natural ore!
 * - Places Point-Defense (`GAPILL`) **3..5 tiles forward** of Siege Artillery to screen its blind spot!
 */
export function selectOptimalDefenseMatrixTile(
    game: GameApi,
    player: PlayerData,
    rules: TechnoRules,
): Tile | undefined {
    const profile = inspectDefenseWeaponProfile(game, rules);
    const placementData = game.getBuildingPlacementData?.(rules.name) as any;
    const fw = placementData?.foundation?.width ?? 2;
    const fh = placementData?.foundation?.height ?? 2;

    const { origin, enemyFocus, dir } = getPrimaryFrontDirection(game, player);

    const existingSiege = game
        .getVisibleUnits(player.name, "self", (r) => r.name === "GTGCAN")
        .map((id) => game.getUnitData?.(id) ?? game.getGameObjectData?.(id))
        .filter((u): u is UnitData => !!u && !!u.tile);

    const refineries = game
        .getVisibleUnits(player.name, "self", (r) => r.refinery)
        .map((id) => game.getUnitData?.(id) ?? game.getGameObjectData?.(id))
        .filter((u): u is UnitData => !!u && !!u.tile);

    const visibleEnemies = game
        .getVisibleUnits(player.name, "enemy", (r) => r.isSelectableCombatant && !r.harvester)
        .map((id) => game.getUnitData?.(id))
        .filter((u): u is UnitData => !!u && !!u.tile);

    for (const spacing of [2, 1, 0]) {
        const candidates = getAdjacencyTiles(game, player, rules, false, spacing);
        if (candidates.length === 0) continue;

        const scored = candidates
            .map((tile) => {
                if (blocksExistingProductionExit(game, player, tile, fw, fh)) {
                    return { tile, score: -Infinity };
                }
                const field = sampleBattlefieldAt(game, player.name, tile.rx, tile.ry);
                let score = 0;

                // A. Terrain Advantage: High-ground range/LoS bonus + Chokepoint overlook!
                score += field.highGroundBonus * 2.6 + field.chokeControl * 2.2;

                // B. Forward Projection toward enemy front (capped so we don't place inside enemy melee blind-spot!)
                const relX = tile.rx - origin.x;
                const relY = tile.ry - origin.y;
                const forwardProj = relX * dir.x + relY * dir.y;
                score += Math.max(-20, Math.min(48, forwardProj * 2.2));

                // C. Active Enemy Target Coverage vs Minimum-Range Blind Spot
                for (const e of visibleEnemies) {
                    const d = dist(tile.rx, tile.ry, e.tile.rx, e.tile.ry);
                    if (d < profile.minRange + 1.5) {
                        score -= 120; // Never place a cannon where enemies are already inside its blind spot!
                    } else if (d <= profile.range) {
                        score += 55;
                    }
                }

                // D. Economic Umbrella: protect our most forward Refineries within weapon range
                for (const ref of refineries) {
                    const d = dist(tile.rx, tile.ry, ref.tile.rx, ref.tile.ry);
                    if (d >= 3 && d <= profile.range - 1) {
                        score += 28;
                    }
                }

                // E. Interlocking Crossfire Geometry (`品字形互保` vs Blind-Spot Screen)
                if (profile.isSiegeArtillery) {
                    for (const c of existingSiege) {
                        const d = dist(tile.rx, tile.ry, c.tile.rx, c.tile.ry);
                        if (d < 4.2) {
                            score -= 95; // Avoid clumping two Grand Cannons on the same splash/blind-spot tile
                        } else if (d <= 11.5) {
                            // Sweet spot: both cannons cover each other's minimum-range blind spot with 15-tile crossfire!
                            score += 68;
                        }
                    }
                } else if (existingSiege.length > 0) {
                    // Point-defense (`GAPILL`): position 3..6 tiles slightly ahead of an existing Grand Cannon!
                    let bestScreen = -30;
                    for (const c of existingSiege) {
                        const d = dist(tile.rx, tile.ry, c.tile.rx, c.tile.ry);
                        const ahead = (tile.rx - c.tile.rx) * dir.x + (tile.ry - c.tile.ry) * dir.y;
                        if (d >= 2.5 && d <= 6.5 && ahead >= -1) {
                            bestScreen = Math.max(bestScreen, 75 - Math.abs(d - 4) * 8 + ahead * 4);
                        }
                    }
                    score += bestScreen;
                }

                // Avoid enemyFocus distance overkill on unguarded spots
                const distToFocus = dist(tile.rx, tile.ry, enemyFocus.x, enemyFocus.y);
                if (distToFocus < 12 && field.friendlyPower < field.enemyThreat) {
                    score -= 80;
                }

                return { tile, score };
            })
            .filter((x) => x.score > -1e6)
            .sort((a, b) => b.score - a.score || a.tile.rx - b.tile.rx || a.tile.ry - b.tile.ry);

        for (const item of scored) {
            if (game.canPlaceBuilding(player.name, rules.name, item.tile)) {
                return item.tile;
            }
        }
    }

    return undefined;
}

/**
 * Terrain- & Umbrella-Optimal Army Staging Anchor (`selectTerrainAdvantageStagingPoint`):
 * Shifts our defensive/staging rally onto nearby **high-ground plateaus (`tile.z`), chokepoint overlooks,
 * and friendly Grand Cannon / Tesla umbrellas** instead of standing in flat low-ground blind spots!
 */
export function selectTerrainAdvantageStagingPoint(
    game: GameApi,
    player: PlayerData,
    defaultRally: Vector2,
): Vector2 {
    if (!game.mapApi?.getTile || !game.mapApi?.isPassableTile) return defaultRally;

    const { dir } = getPrimaryFrontDirection(game, player);
    // If we own forward Grand Cannons, consider anchoring 8 tiles in front of the forwardmost cannon (inside its 15-tile arc!)
    const cannons = game
        .getVisibleUnits(player.name, "self", (r) => r.name === "GTGCAN")
        .map((id) => game.getUnitData?.(id))
        .filter((u): u is UnitData => !!u && !!u.tile);

    let searchCenter = defaultRally;
    if (cannons.length > 0) {
        const forwardCannon = [...cannons].sort(
            (a, b) => b.tile.rx * dir.x + b.tile.ry * dir.y - (a.tile.rx * dir.x + a.tile.ry * dir.y),
        )[0];
        const umbrellaBait = new Vector2(
            Math.round(forwardCannon.tile.rx + dir.x * 7),
            Math.round(forwardCannon.tile.ry + dir.y * 7),
        );
        const f = sampleBattlefieldAt(game, player.name, umbrellaBait.x, umbrellaBait.y);
        if (f.enemyThreat <= f.friendlyPower + 20) {
            searchCenter = umbrellaBait;
        }
    }

    const centerTile = game.mapApi.getTile(Math.round(searchCenter.x), Math.round(searchCenter.y));
    if (!centerTile) return defaultRally;
    const defaultSample = sampleBattlefieldAt(game, player.name, searchCenter.x, searchCenter.y);
    const defaultScore =
        defaultSample.highGroundBonus * 2.5 +
        defaultSample.chokeControl * 2.0 +
        defaultSample.openness * 12 +
        Math.min(35, defaultSample.friendlyStaticCover * 0.45);

    let bestPt = searchCenter;
    let bestScore = defaultScore + 8;

    for (let dx = -5; dx <= 5; dx += 2) {
        for (let dy = -5; dy <= 5; dy += 2) {
            const rx = Math.round(searchCenter.x + dx);
            const ry = Math.round(searchCenter.y + dy);
            const tile = game.mapApi.getTile(rx, ry);
            // Must stay on the exact same elevation plateau (`tile.z === centerTile.z`) so tanks never detour around cliffs!
            if (!tile || tile.z !== centerTile.z || game.mapApi.hasBridgeOnTile?.(tile)) continue;
            if (!game.mapApi.isPassableTile(tile, SpeedType.Track, false, false)) continue;

            const s = sampleBattlefieldAt(game, player.name, rx, ry);
            if (s.openness < 0.45 || s.enemyThreat > s.friendlyPower + 15) continue;

            const dFromCenter = GameMath.sqrt(dx * dx + dy * dy);
            const score =
                s.highGroundBonus * 2.8 +
                s.chokeControl * 2.2 +
                s.openness * 12 +
                Math.min(35, s.friendlyStaticCover * 0.45) -
                dFromCenter * 1.4;

            if (score > bestScore) {
                bestScore = score;
                bestPt = new Vector2(rx, ry);
            }
        }
    }

    return bestPt;
}

/**
 * Select the exact emergency defensive tile to slam a held Pocket Bunker (`GAPILL` / `NALASR`):
 * - **Anti-Heist (`防偷`)**: lands within 5.8-tile gun range of enemy Engineers / IFVs / Flak Tracks / Spiders.
 * - **Body-Block Choke & Agro Sponge (`家里被进攻时地堡格挡卡位吸炮`)**: against attacking enemy tanks,
 *   places the Concrete-armored bunker directly ON the approach line between the leading enemy vehicle
 *   and our defending tanks / War Factory / ConYard (`blocking pathing + soaking 3-4 AP tank volleys
 *   before `assetMicroDirector` salvage-sells it at 15% HP for cash + free infantry!`)!
 */
export function selectAntiHeistBunkerSlamTile(
    game: GameApi,
    player: PlayerData,
    rules: TechnoRules,
): Tile | undefined {
    const anchors = game
        .getVisibleUnits(player.name, "self", (r) => r.constructionYard || r.weaponsFactory || r.refinery)
        .map((id) => game.getUnitData?.(id) ?? game.getGameObjectData?.(id))
        .filter((u): u is UnitData => !!u && !!u.tile);
    if (anchors.length === 0) return undefined;

    const intruders = game
        .getVisibleUnits(player.name, "enemy", (r) => r.engineer || (r.isSelectableCombatant && !r.harvester))
        .map((id) => game.getUnitData?.(id))
        .filter(
            (e): e is UnitData =>
                !!e &&
                !!e.tile &&
                (e.zone === undefined || (e.zone as any) !== ZoneType.Air) &&
                (!e.rules.engineer || (isObservedLivingUnit(e) && e.zone === ZoneType.Ground && !e.onBridge)) &&
                (["ENGINEER", "SENGINEER", "SPY", "TANY", "FV", "HTK", "DRON", "TERROR"].includes(e.name) ||
                    (e.type as any) === ObjectType.Vehicle ||
                    e.rules?.type === ObjectType.Vehicle) &&
                anchors.some((a) => dist(e.tile.rx, e.tile.ry, a.tile.rx, a.tile.ry) <= 22),
        );
    if (intruders.length === 0) return undefined;

    const priorityThreat = [...intruders].sort((a, b) => {
        const w = (u: UnitData) =>
            ["ENGINEER", "SENGINEER", "SPY", "TANY"].includes(u.name)
                ? 300
                : ["FV", "HTK", "DRON", "TERROR"].includes(u.name)
                  ? 220
                  : (u.type as any) === ObjectType.Vehicle || u.rules?.type === ObjectType.Vehicle
                    ? 180
                    : 100;
        return w(b) - w(a) || a.id - b.id;
    })[0];

    const threatenedAnchor = [...anchors].sort(
        (a, b) =>
            dist(a.tile.rx, a.tile.ry, priorityThreat.tile.rx, priorityThreat.tile.ry) -
            dist(b.tile.rx, b.tile.ry, priorityThreat.tile.rx, priorityThreat.tile.ry),
    )[0];

    const tx = priorityThreat.tile.rx;
    const ty = priorityThreat.tile.ry;
    const isVehicleAssault =
        (priorityThreat.type as any) === ObjectType.Vehicle || priorityThreat.rules?.type === ObjectType.Vehicle;

    const ownDefendingTanks = game
        .getVisibleUnits(player.name, "self", (r) =>
            ["HTNK", "MTNK", "APOC", "MGTK", "SREF", "TNKD", "TTNK"].includes(r.name),
        )
        .map((id) => game.getUnitData?.(id) ?? game.getGameObjectData?.(id))
        .filter((u): u is UnitData => !!u && !!u.tile && dist(u.tile.rx, u.tile.ry, tx, ty) <= 14);

    let ax = threatenedAnchor.tile.rx + 1.5;
    let ay = threatenedAnchor.tile.ry + 1.5;
    let blockX = ax + (tx - ax) * 0.42;
    let blockY = ay + (ty - ay) * 0.42;

    if (isVehicleAssault && ownDefendingTanks.length > 0) {
        const dcx = ownDefendingTanks.reduce((s, u) => s + u.tile.rx, 0) / ownDefendingTanks.length;
        const dcy = ownDefendingTanks.reduce((s, u) => s + u.tile.ry, 0) / ownDefendingTanks.length;
        const toEnemyLen = Math.max(1, Math.hypot(tx - dcx, ty - dcy));
        const stepAhead = Math.min(2.4, toEnemyLen * 0.48);
        ax = dcx;
        ay = dcy;
        blockX = dcx + ((tx - dcx) / toEnemyLen) * stepAhead;
        blockY = dcy + ((ty - dcy) / toEnemyLen) * stepAhead;
    }

    for (const spacing of [2, 1]) {
        const candidates = getAdjacencyTiles(game, player, rules, false, spacing);
        const scored = candidates
            .map((tile) => {
                if (blocksExistingProductionExit(game, player, tile, 1, 1)) {
                    return { tile, score: -Infinity };
                }
                const dThreat = dist(tile.rx, tile.ry, tx, ty);
                const dAnchor = dist(tile.rx, tile.ry, ax, ay);
                const dBlockLine = dist(tile.rx, tile.ry, blockX, blockY);

                // Don't place directly under an enemy tank track (`dThreat < 1.5` fails placement),
                // peak at 2.5..5.5 tiles right in front of the enemy's nose on the body-block line!
                if (dThreat < 1.4) return { tile, score: -Infinity };

                const inGunRangeBonus = dThreat <= 5.8 ? 210 - Math.abs(dThreat - 3.5) * 14 : Math.max(0, 90 - (dThreat - 5.8) * 18);
                const bodyBlockBonus = isVehicleAssault ? Math.max(0, 95 - dBlockLine * 18) : Math.max(0, 45 - dBlockLine * 10);
                const score = inGunRangeBonus + bodyBlockBonus - dAnchor * 4;
                return { tile, score };
            })
            .filter((x) => x.score > -1e6)
            .sort((a, b) => b.score - a.score || a.tile.rx - b.tile.rx || a.tile.ry - b.tile.ry);

        for (const item of scored) {
            if (game.canPlaceBuilding(player.name, rules.name, item.tile)) {
                return item.tile;
            }
        }
    }
    return undefined;
}

export interface McvRelocationPlan {
    conyardId: number;
    deployOrigin: { rx: number; ry: number };
    deployCenter: Vector2;
    utilityGain: number;
    reason: "natural-expansion" | "artillery-choke-push";
}

/**
 * Check whether an MCV (`AMCV`/`SMCV`) can legally deploy into a 4x4 Construction Yard at `(rx, ry)`.
 * NOTE: `game.canPlaceBuilding` enforces base-adjacency (`ignoreAdjacent: false`), which ALWAYS returns false
 * at expansion sites >2 tiles from existing structures, whereas real engine `DeployIntoTask` uses `ignoreAdjacent: true`!
 * Therefore we validate the exact 4x4 flat, buildable, unobstructed, ore-free tile footprint directly.
 */
export function canDeployConYard4x4(game: GameApi, playerName: string, conyardName: string, rx: number, ry: number): boolean {
    if (!game.mapApi?.getTile || !game.mapApi?.isPassableTile) {
        return Boolean(game.canPlaceBuilding?.(playerName, conyardName, { rx, ry }));
    }
    const placement = game.getBuildingPlacementData?.(conyardName) as any;
    const fw = placement?.foundation?.width ?? 4;
    const fh = placement?.foundation?.height ?? 4;
    const baseTile = game.mapApi.getTile(rx, ry);
    if (!baseTile) return false;
    const refZ = baseTile.z ?? 0;

    for (let dx = 0; dx < fw; dx++) {
        for (let dy = 0; dy < fh; dy++) {
            const t = game.mapApi.getTile(rx + dx, ry + dy);
            if (!t) return false;
            if ((t.z ?? 0) !== refZ || (t.rampType ?? 0) !== 0) return false;
            if (t.landType === LandType.Tiberium || t.landType === LandType.Water || t.landType === LandType.Cliff || t.landType === LandType.Wall) {
                return false;
            }
            if (game.mapApi.hasBridgeOnTile?.(t as any)) return false;
            if (!game.mapApi.isPassableTile(t, SpeedType.Track, false, false)) return false;
            const res = game.mapApi.getTileResourceData?.(t);
            if (res && (res.ore > 0 || res.gems > 0 || res.spawnsOre)) return false;
            const objs = game.mapApi.getObjectsOnTile?.(t as any);
            if (objs && objs.length > 0) return false;
        }
    }
    return true;
}

/**
 * Continuous Site-Utility Evaluator for MCV Relocation (`拉基地开二矿 & 拉基地前压架炮`):
 * Computes $\Delta U_{\text{MCV}}(S) = U_{\text{site}}(S) - U_{\text{site}}(\text{current}) - c_{\text{transit}} \cdot d(S)$
 * across candidate safe expansion patches and forward high-ground artillery chokes!
 */
export function evaluateMcvRelocationPlan(
    game: GameApi,
    player: PlayerData,
): McvRelocationPlan | undefined {
    const conyardIds = game.getVisibleUnits(player.name, "self", (r) => r.constructionYard);
    if (conyardIds.length !== 1) return undefined;
    const conyard = game.getUnitData(conyardIds[0]);
    if (!conyard || !conyard.tile || conyard.hitPoints < conyard.maxHitPoints * 0.85) return undefined;

    const s = readStrategicSituation(game, player);
    const core = countCoreTanks(s);
    const refineries = (s.own.GAREFN ?? 0) + (s.own.NAREFN ?? 0);
    const factories = (s.own.GAWEAP ?? 0) + (s.own.NAWEAP ?? 0);
    if (refineries < 2 || factories < 1 || s.harvesters < 3) {
        return undefined;
    }

    const curPos = new Vector2(conyard.tile.rx, conyard.tile.ry);
    const curSample = sampleBattlefieldAt(game, player.name, curPos.x, curPos.y);
    if (curSample.enemyThreat > 0 || curSample.enemyMomentum > 10) return undefined;

    const mirrorRace = Boolean(
        game.getPlayers?.().some(
            (name) =>
                name !== player.name &&
                !game.areAlliedPlayers(player.name, name) &&
                isSovietCountry(game.getPlayerData(name).country?.name) === isSovietCountry(player.country?.name),
        ),
    );
    const knownEnemyArmor = Math.max(
        s.enemy.vehicles ?? 0,
        evaluateOpponentDoctrine(game, player.name).enemyTankCount,
    );
    const patches = getVisibleResourcePatches(game, player);
    const localOreLeft = patches
        .filter((p) => p.center.distanceTo(curPos) <= 15)
        .reduce((acc, p) => acc + p.oreValue + p.gemValue, 0);
    const servedPatchCount = patches.filter(
        (p) => p.isServed && p.isSafe && p.oreValue + p.gemValue >= 1200,
    ).length;
    const servedSafeValue = patches
        .filter((p) => p.isServed && p.isSafe)
        .reduce((acc, p) => acc + p.oreValue + p.gemValue, 0);
    const hasUnservedSafeGemPatch = patches.some(
        (p) =>
            !p.isServed &&
            p.isSafe &&
            p.dangerScore < 35 &&
            p.gemValue >= 2400 &&
            p.center.distanceTo(curPos) >= 14 &&
            p.center.distanceTo(curPos) <= 42,
    );

    // Window A: home ore field is running low and army/liquidity are stable.
    const homeOreDepleting =
        localOreLeft < 6000 &&
        servedSafeValue < 15000 &&
        s.credits >= (localOreLeft < 1600 ? 550 : 700) &&
        core >= Math.max(4, knownEnemyArmor) &&
        (!mirrorRace || s.harvesters >= 4 || localOreLeft < 1600);
    // Window B: single-patch crowding or a nearby unserved rich gem expansion.
    const crowdedOrGemExpansion =
        refineries < 4 &&
        (!mirrorRace || factories >= 2 || servedSafeValue < 6000) &&
        ((s.harvesters >= 4 && servedPatchCount <= 1 && localOreLeft < 12000) || hasUnservedSafeGemPatch) &&
        s.credits >= 750 &&
        core >= Math.max(5, knownEnemyArmor + (mirrorRace ? 1 : 0)) &&
        (!mirrorRace || s.harvesters >= 4);
    // Window C: non-mirror multi-factory surplus expansion with clear armor lead.
    const proactiveExpansion =
        !mirrorRace &&
        factories >= 2 &&
        s.harvesters >= 3 &&
        s.credits >= 1100 &&
        core >= Math.max(6, knownEnemyArmor + 2);
    if (!homeOreDepleting && !crowdedOrGemExpansion && !proactiveExpansion) {
        return undefined;
    }

    const isAllied = conyard.name === "GACNST";

    // Current ConYard's remaining nearby unserved/local economic value
    const localPatchUtility = patches
        .filter((p) => p.center.distanceTo(curPos) <= 15)
        .reduce((acc, p) => acc + Math.max(0, scoreResourcePatchUtility(p, 0, isAllied, p.center.distanceTo(curPos))), 0);

    const hasSiegeTech = player.country?.name === "French" && (s.own.GAAIRC ?? 0) >= 1 && (s.own.GTGCAN ?? 0) >= 1 && core >= 4;
    const { dir, enemyFocus } = getPrimaryFrontDirection(game, player);

    const candidates: {
        origin: { rx: number; ry: number };
        center: Vector2;
        gain: number;
        reason: "natural-expansion" | "artillery-choke-push";
    }[] = [];

    const existingBuildings = game
        .getVisibleUnits(player.name, "self", (r) => r.type === ObjectType.Building)
        .map((id) => game.getGameObjectData?.(id)?.tile)
        .filter((t): t is Tile => !!t);

    const toEnemy = enemyFocus.clone().sub(curPos);
    const toEnemyLen = toEnemy.length();
    const unservedPatches = patches.filter((p) => {
        if (
            p.isServed ||
            !p.isSafe ||
            p.dangerScore >= 35 ||
            p.oreValue + p.gemValue < 1200 ||
            p.center.distanceTo(curPos) < 14 ||
            p.center.distanceTo(curPos) > 42 ||
            existingBuildings.some((b) => dist(b.rx, b.ry, p.center.x, p.center.y) <= 10)
        ) {
            return false;
        }
        const toPatch = p.center.clone().sub(curPos);
        const toPatchLen = toPatch.length();
        if (
            toEnemyLen > 1 &&
            toPatchLen > 24 &&
            core < knownEnemyArmor + (toPatchLen > 32 ? 5 : 3) &&
            toPatch.dot(toEnemy) / (toPatchLen * toEnemyLen) > 0.35
        ) {
            return false;
        }
        if (
            p.center.distanceTo(enemyFocus) + 6 < p.center.distanceTo(curPos) &&
            core < knownEnemyArmor + 5
        ) {
            return false;
        }
        return true;
    });

    for (const p of unservedPatches) {
        const patchUtil = scoreResourcePatchUtility(p, 0, isAllied, 7);
        for (let dx = -9; dx <= 7; dx += 2) {
            for (let dy = -9; dy <= 7; dy += 2) {
                const rx = Math.round(p.center.x + dx);
                const ry = Math.round(p.center.y + dy);
                const dPatch = dist(rx + 2, ry + 2, p.center.x, p.center.y);
                if (dPatch < 5.5 || dPatch > 10.5) continue;
                const siteSample = sampleBattlefieldAt(game, player.name, rx + 2, ry + 2);
                if (siteSample.enemyThreat > 0 || siteSample.enemyMomentum > 5) continue;
                const centerTile = game.mapApi?.getTile?.(rx + 1, ry + 1);
                if (!centerTile) continue;
                const tileRes = game.mapApi?.getTileResourceData?.(centerTile);
                if (tileRes && (tileRes.ore > 0 || tileRes.gems > 0)) continue;
                if (!canDeployConYard4x4(game, player.name, conyard.name, rx, ry)) continue;

                const center = new Vector2(rx + 2, ry + 2);
                const travelDist = curPos.distanceTo(center);
                const corridor = evaluateCorridorPotential(game, player.name, curPos, center, 5);
                if (corridor.totalThreat > 5 || corridor.totalMomentum > 8) continue;

                const siteValue = patchUtil * 1.35 + siteSample.highGroundBonus * 1.5 + siteSample.chokeControl;
                const gain = siteValue - localPatchUtility * 0.45 - travelDist * 1.6;
                candidates.push({ origin: { rx, ry }, center, gain, reason: "natural-expansion" });
            }
        }
    }

    // Candidate Set 2: Forward High-Ground / Choke Artillery Push (`14..24` tiles forward when fielding Siege Defense Matrix)
    if (hasSiegeTech && curPos.distanceTo(enemyFocus) > 36 && s.credits >= 1500) {
        for (const step of [15, 20]) {
            for (const lat of [-6, 0, 6]) {
                const rx = Math.round(curPos.x + dir.x * step - dir.y * lat);
                const ry = Math.round(curPos.y + dir.y * step + dir.x * lat);
                const center = new Vector2(rx + 2, ry + 2);
                const siteSample = sampleBattlefieldAt(game, player.name, center.x, center.y);
                if (siteSample.enemyThreat > 0 || siteSample.enemyMomentum > 5 || siteSample.netControl < 15) continue;
                if (!canDeployConYard4x4(game, player.name, conyard.name, rx, ry)) continue;

                const corridor = evaluateCorridorPotential(game, player.name, curPos, center, 4);
                if (corridor.totalThreat > 5 || corridor.totalMomentum > 8) continue;

                const gain = 72 + siteSample.highGroundBonus * 2.5 + siteSample.chokeControl * 2.2 - step * 1.2;
                candidates.push({ origin: { rx, ry }, center, gain, reason: "artillery-choke-push" });
            }
        }
    }

    candidates.sort((a, b) => b.gain - a.gain || a.origin.rx - b.origin.rx || a.origin.ry - b.origin.ry);
    const best = candidates[0];
    if (!best || best.gain < 28) return undefined;

    let travel = best;
    if (game.mapApi?.findPath && game.mapApi?.getTile) {
        // The +1/+1 offset lands inside the occupied 4x4 ConYard footprint — walkable starts
        // must come from the courtyard ring (`从基地围墙外圈起步找路`).
        const startCandidates = [[-1, 5], [5, -1], [5, 5], [-1, -1], [-2, 5], [5, -2], [-2, -2], [-2, 6], [6, -2]]
            .map(([dx, dy]) => game.mapApi!.getTile(Math.round(curPos.x + dx), Math.round(curPos.y + dy)))
            .filter((t): t is NonNullable<typeof t> => !!t &&
                game.mapApi!.isPassableTile(t, SpeedType.Track, false));
        const startTile = startCandidates[0] ?? game.mapApi.getTile(Math.round(curPos.x + 1), Math.round(curPos.y + 1));
        if (!startTile) return undefined;
        const route = candidates.map((candidate) => {
            const endTile = game.mapApi!.getTile(Math.round(candidate.center.x), Math.round(candidate.center.y));
            if (!endTile) return { candidate, path: [] as { tile: { rx: number; ry: number } }[] };
            const path = game.mapApi!.findPath(
                SpeedType.Track,
                { tile: startTile, onBridge: false },
                { tile: endTile, onBridge: false },
                { bestEffort: false, maxExpandedNodes: 8000 },
            );
            return { candidate, path };
        });
        const reachable = route.filter((r) => r.path.length > 0 && r.path.length <= 52 &&
            r.path.some((n) => Math.abs(n.tile.rx - Math.round(r.candidate.center.x)) <= 1 && Math.abs(n.tile.ry - Math.round(r.candidate.center.y)) <= 1));
        if (!startTile || reachable.length === 0) return undefined;
        travel = reachable[0].candidate;
    }

    return {
        conyardId: conyard.id,
        deployOrigin: travel.origin,
        deployCenter: travel.center,
        utilityGain: travel.gain,
        reason: travel.reason,
    };
}
