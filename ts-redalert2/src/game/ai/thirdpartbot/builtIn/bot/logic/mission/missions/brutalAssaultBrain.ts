import { sp } from "../../../strategy/params";
import { GameApi, ObjectType, SpeedType, TechnoRules, UnitData, Vector2, ZoneType } from "../../../../game-api";
import { estimatedDefenseRange, getEnemyMovementSummary, getRememberedUnseenEnemyCounts, isArmedEnemyStructure, isVectorHeadingToward, updateEnemyIntel } from "../../common/enemyIntel";
import type { RememberedEnemyBuilding } from "../../common/enemyIntel";

const posOf = (u: { tile: { rx: number; ry: number } }) => new Vector2(u.tile.rx, u.tile.ry);

const HEAVY_OR_SPECIALIST_VEHICLES = new Set(["APOC", "MGTK", "SREF", "TTNK", "TNKD", "V3", "DTRUCK", "DRON"]);
const POWERED_HEAVY_TOWERS = new Set(["TESLA", "ATESLA", "GTGCAN"]);

export const SOVIET_RECOVERY_ARMOR_COUNT = 8;
const SOVIET_RECOVERY_END_TICK = 10000;
const SOVIET_GEM_RECOVERY_END_TICK = 12000;
const SOVIET_OPENING_GEM_RADIUS = 32;

export function observedSovietRecoveryEndTick(game: GameApi, playerName: string, start: Vector2): number {
    const { mapApi } = game;
    const radius = SOVIET_OPENING_GEM_RADIUS;
    const tiles = mapApi.getTilesInRect?.({ x: start.x - radius, y: start.y - radius,
        width: radius * 2 + 1, height: radius * 2 + 1 }) ?? [];
    const hasVisibleHomeGems = tiles.some(tile =>
        (tile.rx - start.x) ** 2 + (tile.ry - start.y) ** 2 <= radius ** 2 &&
        mapApi.isVisibleTile(tile, playerName) && (mapApi.getTileResourceData?.(tile)?.gems ?? 0) > 0);
    return hasVisibleHomeGems ? SOVIET_GEM_RECOVERY_END_TICK : SOVIET_RECOVERY_END_TICK;
}

/**
 * Early 4+ fresh-tank pressure opportunity:
 * Allows 4+ full-HP basic tanks to immediately pressure a smaller (<= N-2) visible rookie basic tank force
 * when there are no enemy towers/garrisons, no enemy air, and no active incoming strike force to intercept.
 */
export function canEarlyRookiePressure(
    armor: UnitData[],
    enemies: UnitData[],
    effectiveEnemyArmor: number,
    effectiveEnemyDefences: number,
    effectiveEnemyAircraft: number,
    incomingStrikeForce: boolean,
    hasHomeThreats: boolean,
): boolean {
    if (incomingStrikeForce || hasHomeThreats) return false;
    if (armor.length < 4) return false;
    if (effectiveEnemyDefences > 0 || effectiveEnemyAircraft > 0) return false;
    if (effectiveEnemyArmor <= 0 || armor.length < effectiveEnemyArmor + 2) return false;

    // Require every own tank to have known full HP
    const allOwnFresh = armor.every(
        (u) =>
            typeof u.hitPoints === "number" &&
            Number.isFinite(u.hitPoints) &&
            typeof u.maxHitPoints === "number" &&
            Number.isFinite(u.maxHitPoints) &&
            u.maxHitPoints > 0 &&
            u.hitPoints >= u.maxHitPoints,
    );
    if (!allOwnFresh) return false;

    // Require every visible enemy combat vehicle to be a known rookie (veteranLevel === 0) non-heavy tank
    const enemyVehicles = enemies.filter(
        (e) =>
            ((e.type as any) === ObjectType.Vehicle || e.rules?.type === ObjectType.Vehicle) &&
            e.rules?.isSelectableCombatant &&
            !e.rules?.harvester,
    );
    if (enemyVehicles.length !== effectiveEnemyArmor) return false;
    for (const ev of enemyVehicles) {
        if (ev.veteranLevel !== 0) return false;
        if (HEAVY_OR_SPECIALIST_VEHICLES.has(ev.name)) return false;
    }

    // Also veto if any visible enemy structure is an armed tower or occupiable building
    if (enemies.some((e) => isArmedEnemyStructure(e))) return false;

    return true;
}

/**
 * Prevent trickling < 6 tanks across the map into massed anti-tank infantry (>= 8 GIs/Conscripts),
 * marching 4-5 Allied Grizzly tanks into equal-count heavier Soviet Rhino tanks without air/siege support,
 * or marching < 6 tanks blindly across the map during the opening clash window (tick 3600..9000)
 * when the enemy's base/army is still completely unscouted. A fresh launch of
 * four or five tanks also waits if the only contacts are miners or scout dogs.
 */
export function shouldHoldTrickleAssault(
    tick: number,
    harvesters: number,
    armor: UnitData[],
    enemies: UnitData[],
    enemyInfantry: number,
    airCount: number,
    hasSiege: boolean,
    game?: GameApi,
    playerName?: string,
    freshAssault = false,
): boolean {
    const armorCount = armor.length;
    if (enemyInfantry >= 8 && armorCount < 6 && !hasSiege) return true;
    if (tick >= 3600 && tick < 9000 && harvesters >= 1 && armorCount < 6 && !hasSiege) {
        if (enemies.length === 0) return true;
        if (freshAssault && armorCount >= 4 &&
            enemies.every(enemy => enemy.rules.harvester || enemy.name === "DOG" || enemy.name === "ADOG")) return true;
    }
    if (shouldHoldGrizzlyAssaultAgainstRhinos(armor, enemies, airCount, hasSiege)) return true;
    // Dynamic Vector Ambush: ONLY when outnumbered (`armorCount < mainArmy.count`) AND backed by own static defense
    // (`GTGCAN` / `TESLA` / `GAPILL` / `NALASR`), brace under our defensive umbrella as the enemy column approaches!
    if (game && playerName && game.getPlayers) {
        const home = game.getPlayerData(playerName)?.startLocation;
        const move = getEnemyMovementSummary(game, playerName);
        if (home && move.mainArmy && move.mainArmy.count >= 4 && armorCount < move.mainArmy.count) {
            const ownDefenses = game.getVisibleUnits(playerName, "self", (r) =>
                ["GTGCAN", "TESLA", "ATESLA", "GAPILL", "NALASR"].includes(r.name),
            ).length;
            if (ownDefenses > 0) {
                const check = isVectorHeadingToward(
                    move.mainArmy.centroid,
                    move.mainArmy.velocity.x,
                    move.mainArmy.velocity.y,
                    home,
                    38,
                    15,
                    0.032,
                );
                if (check.approaching) {
                    return true;
                }
            }
        }
    }
    return false;
}

export function shouldHoldGrizzlyAssaultAgainstRhinos(armor: UnitData[], enemies: UnitData[], airCount: number, hasSiege: boolean): boolean {
    // Grizzly (MTNK: 300HP, 65dmg) loses 1v1 to Rhino (HTNK: 400HP, 90dmg). Require numerical/air/siege lead!
    const grizzlies = armor.filter((u) => u.name === "MTNK").length;
    const enemyRhinos = enemies.filter((e) => e.name === "HTNK" || e.name === "APOC").length;
    return grizzlies > 0 && grizzlies === armor.length && enemyRhinos >= 3 && !hasSiege && airCount < 2 && armor.length < 6 && armor.length < enemyRhinos + 3;
}

export function shouldKeepBrutalAirAssaultWhenDecimated(
    airCount: number,
    kirovCount: number,
    enemyArmor: number,
): boolean {
    if (airCount === 0 && kirovCount === 0) return false;
    // A single stray Rocketeer or single Kirov facing >= 3 enemy tanks must NOT prevent
    // our wiped ground army from retreating and regrouping into a proper wave!
    if (airCount <= 1 && kirovCount <= 1 && enemyArmor >= 3) return false;
    return true;
}

export function canCleanupCrippledEnemy(
    tick: number,
    armorCount: number,
    enemyArmor: number,
    enemyDefences: number,
    enemyAircraft: number,
    enemies: UnitData[],
): boolean {
    if (tick < 14000 || armorCount < 2) return false;
    if (enemyArmor > 0 || enemyDefences > 0 || enemyAircraft > 0) return false;
    return enemies.some((e) => (e.type as any) === ObjectType.Building || e.rules?.type === ObjectType.Building);
}

export function shouldAllowBrutalSupportRequest(
    name: string,
    factories: number,
    core: number,
    harvesters: number,
    credits = 0,
): boolean {
    if (name === "ZEP") {
        return factories >= 1 && core >= 4 && harvesters >= 3;
    }
    // Never dilute Soviet fast Rhino Flood (`HTNK`, speed 6) with slow kited `APOC` or interceptable `V3`!
    if (name === "V3" || name === "APOC") {
        return credits >= 3500 && core >= 14;
    }
    return true;
}

export function shouldLiftAirPlanTankCap(tick: number, credits: number): boolean {
    return tick >= 13500 && credits >= 2200;
}

export function getBrutalFirstKirovPriority(): number {
    return 68;
}

export function getBrutalEffectiveGiFloor(armorCount: number, defaultReserve: number): number {
    return armorCount >= 1 ? 2 : defaultReserve;
}

/**
 * Prevent `searchUnexplored` from picking unreachable water, cliff, or off-island shroud tiles
 * (which previously trapped 20+ tanks oscillating for 13,000+ ticks on snow/water maps!).
 */
export function isPassableGroundSearchTile(game: GameApi, tile: any, center: Vector2): boolean {
    if (!tile) return false;
    if (game.mapApi?.isPassableTile && !game.mapApi.isPassableTile(tile, SpeedType.Track, false, false)) {
        return false;
    }
    if (game.mapApi?.findPath && game.mapApi?.getTile) {
        const originTile = game.mapApi.getTile(Math.round(center.x), Math.round(center.y));
        if (originTile && game.mapApi.isPassableTile?.(originTile, SpeedType.Track, false, false)) {
            const path = game.mapApi.findPath(
                SpeedType.Track,
                { tile: originTile, onBridge: false },
                { tile, onBridge: false },
                { bestEffort: false, maxExpandedNodes: 4096 },
            );
            return path.some((n) => n.tile.rx === tile.rx && n.tile.ry === tile.ry);
        }
    }
    return true;
}

/**
 * Incorporate remembered unseen enemy armor/defenses/aircraft so the AI does not
 * hallucinate an empty battlefield the instant enemy forces step behind shroud.
 */
export function getMemoryAdjustedEnemyCounts(
    game: GameApi,
    playerName: string,
    visibleVehicles: number,
    visibleDefences: number,
    visibleAircraft: number,
): {
    vehicles: number;
    defences: number;
    aircraft: number;
} {
    const mem = getRememberedUnseenEnemyCounts(game, playerName);
    return {
        vehicles: visibleVehicles + Math.ceil(mem.unseenVehicles * 0.75),
        defences: visibleDefences + mem.unseenDefences,
        aircraft: visibleAircraft + mem.unseenAircraft,
    };
}

/**
 * Threat-aware strategic objective selector for Brutal FieldArmyMission:
 * - Recognizes enemy garrisoned buildings (`canBeOccupied`) as armed defenses.
 * - Executes Power-Cut tactics: when the enemy relies on powered towers (`TESLA`, `ATESLA`, `GTGCAN`),
 *   prioritizes exposed Power Plants outside tower range to shut off their defenses!
 * - Executes Bypass/Economy-Cut tactics: when lacking siege weapons against overlapping towers,
 *   prioritizes unguarded Refineries, War Factories, and Harvesters instead of suiciding into towers.
 * - Falls back to remembered enemy buildings when current vision has no targets.
 */
export function chooseBrutalStrategicObjective(
    game: GameApi,
    playerName: string,
    center: Vector2,
    enemies: UnitData[],
    hasSiege: boolean,
    forceRatio: number,
    acceptRememberedBuilding?: (building: RememberedEnemyBuilding) => boolean,
): { targetId?: number; location: Vector2; isStructure: boolean; rules: TechnoRules } | undefined {
    const armedDefenses = enemies.filter((e) => isArmedEnemyStructure(e));
    const grandCannons = armedDefenses.filter((d) => d.name === "GTGCAN");
    const hasPoweredTowers = armedDefenses.some((d) => POWERED_HEAVY_TOWERS.has(d.name));
    const hasEnemyCombatVehicles = enemies.some(
        (e) => ((e.type as any) === ObjectType.Vehicle || e.rules?.type === ObjectType.Vehicle) && e.rules.isSelectableCombatant && !e.rules.harvester,
    );

    const countCoveringDefenses = (pt: Vector2, excludeId?: number): number => {
        let count = 0;
        for (const d of armedDefenses) {
            if (d.id === excludeId) continue;
            const range = estimatedDefenseRange(d, game);
            if (range > 0 && pt.distanceTo(posOf(d)) <= range + 2) {
                count++;
            }
        }
        return count;
    };

    const isInsideGrandCannonArc = (pt: Vector2): boolean =>
        grandCannons.some((gc) => {
            const range = Math.max(15, estimatedDefenseRange(gc, game));
            const d = pt.distanceTo(posOf(gc));
            return d >= 3 && d <= range + 1.5;
        });

    if (enemies.length > 0) {
        const scored = enemies.map((enemy) => {
            const pt = posOf(enemy);
            const isArmedDef = isArmedEnemyStructure(enemy);
            const isCombatVehicle =
                ((enemy.type as any) === ObjectType.Vehicle || enemy.rules?.type === ObjectType.Vehicle) &&
                enemy.rules.isSelectableCombatant &&
                !enemy.rules.harvester;
            const isPowerPlant =
                ((enemy.type as any) === ObjectType.Building || enemy.rules?.type === ObjectType.Building) &&
                (enemy.rules.power ?? 0) > 0;

            let value = isArmedDef
                ? sp(game, playerName, "assault.defenseTargetWeight")
                : enemy.rules.weaponsFactory
                  ? sp(game, playerName, "assault.factoryTargetWeight")
                  : isCombatVehicle
                    ? sp(game, playerName, "assault.vehicleTargetWeight")
                    : enemy.rules.constructionYard
                      ? sp(game, playerName, "assault.conyardTargetWeight")
                      : enemy.rules.refinery
                        ? sp(game, playerName, "assault.refineryTargetWeight")
                        : !hasEnemyCombatVehicles && (enemy.type as any) === ObjectType.Building
                          ? sp(game, playerName, "assault.emptyFieldBuildingWeight")
                          : enemy.rules.harvester
                            ? sp(game, playerName, "assault.harvesterTargetWeight")
                            : (enemy.type as any) === ObjectType.Building
                              ? sp(game, playerName, "assault.buildingTargetWeight")
                              : sp(game, playerName, "assault.otherTargetWeight");

            const covering = countCoveringDefenses(pt, enemy.id);

            // Power-Cut Tactic: snipe unguarded power plants to turn off Prism/Tesla/Grand Cannon!
            if (hasPoweredTowers && isPowerPlant && covering === 0) {
                value += grandCannons.length > 0 ? 175 : 115;
            }

            // French Grand Cannon 15-tile kill-zone bypass: never feed non-siege tanks headlong into GTGCAN
            // when exposed Power Plants, Refineries, or Harvesters outside its arc can shut down French power/income!
            if (grandCannons.length > 0 && !hasSiege && forceRatio < 2.2) {
                if (enemy.name === "GTGCAN" || isInsideGrandCannonArc(pt)) {
                    value -= 145;
                } else if (covering === 0 && (isPowerPlant || enemy.rules.refinery || enemy.rules.harvester || enemy.rules.weaponsFactory)) {
                    value += 80;
                }
            }

            // Economy/Production Cut: prefer unguarded refineries, factories & harvesters over walking into 2+ towers without siege
            if (!hasSiege && forceRatio < 1.8) {
                if (isArmedDef && covering >= 1) {
                    value -= 55 * covering;
                } else if (!isArmedDef && covering === 0 && (enemy.rules.refinery || enemy.rules.weaponsFactory || enemy.rules.harvester)) {
                    value += 45;
                } else if (!isArmedDef && covering > 0) {
                    value -= 35 * covering;
                }
            }

            // Late-war decisive finisher: crush enemy production (War Factory & Construction Yard) instead of chasing stray units!
            if (game.getCurrentTick() >= 12000 && (forceRatio >= 1.35 || !hasEnemyCombatVehicles) && covering <= 1) {
                if (enemy.rules.weaponsFactory) value += 55;
                else if (enemy.rules.constructionYard) value += 50;
            }

            value -= center.distanceTo(pt) * sp(game, playerName, "assault.targetDistancePenaltyFactor");
            return { enemy, value };
        });

        scored.sort((a, b) => b.value - a.value || a.enemy.id - b.enemy.id);
        const winner = scored[0]?.enemy;
        if (winner) {
            const isStructure =
                (winner.type as any) === ObjectType.Building ||
                Boolean(winner.rules.constructionYard || winner.rules.refinery || winner.rules.weaponsFactory);
            return {
                targetId: winner.id,
                location: posOf(winner),
                isStructure,
                rules: winner.rules,
            };
        }
    }

    // Fallback to remembered enemy structures (under shroud/gap) before wandering randomly
    const buildings = getRememberedUnseenEnemyCounts(game, playerName).buildings;
    const remembered = acceptRememberedBuilding ? buildings.filter(acceptRememberedBuilding) : buildings;
    if (remembered.length > 0) {
        const bestMem = [...remembered].sort(
            (a, b) =>
                center.distanceTo(posOf(a)) - center.distanceTo(posOf(b)) ||
                a.id - b.id,
        )[0];
        return {
            targetId: undefined,
            location: posOf(bestMem),
            isStructure: true,
            rules: bestMem.rules,
        };
    }

    return undefined;
}
