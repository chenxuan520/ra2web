import { sp } from "../../../strategy/params";
import { GameApi, ObjectType, SpeedType, TechnoRules, UnitData, Vector2, ZoneType } from "../../../../game-api";
import { estimatedDefenseRange, getEnemyMovementSummary, getKnownEnemyBuildings, getRememberedUnseenEnemyCounts, isArmedEnemyStructure, isVectorHeadingToward, updateEnemyIntel } from "../../common/enemyIntel";
import type { RememberedEnemyBuilding } from "../../common/enemyIntel";
import { getMultiFrontState, isDecisiveAllOutWindow, isEnemySplitByMultiFront, updateMainFrontPosture } from "../../common/multiFrontCoordinator";
import { evaluateEngagementConfidence, planAttackCorridor, planRetreatCorridor } from "../../common/tacticalPlanner";
import { evaluateOpponentDoctrine } from "../../common/opponentDoctrine";
import { getVisibleResourcePatches } from "../../building/baseStretchPlacement";
import { isSovietCountry } from "../../../strategy/basicInfantryBudget";
import { selectTerrainAdvantageStagingPoint } from "../../common/utilityEngine";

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
    game?: GameApi,
    playerName?: string,
): boolean {
    if (incomingStrikeForce || hasHomeThreats) return false;
    if (effectiveEnemyDefences > 0 || effectiveEnemyAircraft > 0) return false;

    // Opponent-Driven Zero-Tank / Greed Punish (`对手什么坦克都没出/裸贪经济 -> 2~3辆满血坦克直接速攻压矿!`):
    // Only block pure `< 4` Allied Grizzlies from rushing into a known Soviet Rhino base (`400 HP` Rhinos crush `< 4` `300 HP` Grizzlies);
    // Soviet Rhinos (`14W-2L` vs Allied greed!) and Allied vs Allied greed punish immediately!
    if (game && playerName && game.getPlayers && armor.length >= 2 && effectiveEnemyArmor <= 1) {
        const doc = evaluateOpponentDoctrine(game, playerName);
        if (doc.doctrine === "rush_punish_greed" && armor.length >= effectiveEnemyArmor + 2) {
            const pureSmallGrizzlyVsSoviet =
                armor.length < 6 &&
                armor.every((u) => u.name === "MTNK") &&
                (enemies.some((e) => e.name === "HTNK" || e.name === "HARV" || e.name.startsWith("NA")) ||
                    getKnownEnemyBuildings(game, playerName).some((b) => b.name.startsWith("NA")));
            const fresh = armor.every((u) => (u.hitPoints ?? 1) >= (u.maxHitPoints ?? 1) * 0.9);
            if (!pureSmallGrizzlyVsSoviet && fresh && !enemies.some((e) => isArmedEnemyStructure(e))) {
                return true;
            }
        }
    }

    if (armor.length < 4) return false;
    if (effectiveEnemyArmor <= 0 || armor.length < effectiveEnemyArmor + 2) return false;

    // When enemy has a known active Soviet production base (`NAWEAP`/`NACNST`/`NAREFN`),
    // never march `< 6` pure Allied Grizzly tanks (`300 HP`) across the map into continuous `400-HP` Rhino reinforcements!
    if (game && playerName && game.getPlayers && armor.length < 6 && armor.every((u) => u.name === "MTNK")) {
        const knownBuildings = getKnownEnemyBuildings(game, playerName);
        const hasSovietBase =
            enemies.some((e) => e.name === "NAWEAP" || e.name === "NACNST" || e.name === "NAREFN") ||
            knownBuildings.some((b) => b.name === "NAWEAP" || b.name === "NACNST" || b.name === "NAREFN");
        if (hasSovietBase) return false;
        const start = game.getPlayerData(playerName)?.startLocation;
        const alliedWf =
            enemies.find((e) => e.name === "GAWEAP")?.tile ??
            knownBuildings.find((b) => b.name === "GAWEAP")?.tile;
        if (
            start &&
            alliedWf &&
            Math.hypot(alliedWf.rx - start.x, alliedWf.ry - start.y) >= 52 &&
            evaluateOpponentDoctrine(game, playerName).doctrine !== "rush_punish_greed"
        ) {
            return false;
        }
    }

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
    const hasEnemyVehicles = enemies.some(
        (e) => ((e.type as any) === ObjectType.Vehicle || e.rules?.type === ObjectType.Vehicle) && !e.rules?.harvester,
    );
    // Tracked tanks CRUSH pure infantry swarms! Only require 6 tanks if enemy vehicles ALSO back up the infantry!
    if (enemyInfantry >= 8 && armorCount < (hasEnemyVehicles ? 6 : 2) && !hasSiege) return true;
    if (tick >= 3600 && tick < 9000 && harvesters >= 1 && armorCount < 6 && !hasSiege) {
        if (enemies.length === 0) return true;
        if (freshAssault && armorCount >= 4 &&
            enemies.every(enemy => enemy.rules.harvester || enemy.name === "DOG" || enemy.name === "ADOG")) return true;
    }
    if (shouldHoldGrizzlyAssaultAgainstRhinos(armor, enemies, airCount, hasSiege)) return true;
    // Also hold < 6 pure Grizzlies (`MTNK`) when `enemyIntel` remembers >= 3 Soviet Rhinos (`HTNK`/`APOC`) in shroud!
    if (game && playerName && game.getPlayers && tick < 11500 && armorCount < 6 && !hasSiege && airCount < 2) {
        const grizzlies = armor.filter((u) => u.name === "MTNK").length;
        if (grizzlies > 0 && grizzlies === armorCount) {
            const intel = updateEnemyIntel(game, playerName);
            const visRhinos = enemies.filter((e) => e.name === "HTNK" || e.name === "APOC").length;
            const memRhinos = [...intel.mobileUnits.values()].filter((m) => m.name === "HTNK" || m.name === "APOC").length;
            if (Math.max(visRhinos, memRhinos) >= 3) {
                return true;
            }
        }
    }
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

/**
 * Razor brawl ledger (`灰熊压不过犀牛, 火力账不过不动手`): a pure grizzly line marched into a known
 * rhino-class wall feeds at unit-design rates (measured: local numeric leads died 1:4 anyway).
 * Every coefficient is derived live from unit rules (maxHitPoints × weapon damage), so grizzly-less
 * lines and rhino-less opponents never trigger it. Hold while the ledger is not strictly won.
 * Mirror extension (`打不还手, 还手必赢`): against same-faction armor the same ledger holds at parity —
 * their tuned pressure still marches at +N leads into our intact defense, feeds itself, and lifts
 * the hold for the counter when its armor dies.
 */
export function shouldHoldGrizzlyRazorBrawl(armor: UnitData[], enemies: UnitData[], game: GameApi | undefined, playerName: string | undefined): boolean {
    if (!game || !playerName || !game.getPlayers) return false;
    if (armor.length === 0 || !armor.every((u) => u.name === "MTNK" || u.name === "HTNK")) return false;
    const ourSoviet = isSovietCountry(game.getPlayerData(playerName).country?.name);
    let enemySoviet = false;
    let enemySameSide = false;
    for (const name of game.getPlayers()) {
        if (name === playerName || game.areAlliedPlayers(playerName, name)) continue;
        const side = isSovietCountry(game.getPlayerData(name).country?.name);
        enemySoviet ||= side;
        enemySameSide ||= side === ourSoviet;
    }
    if (!enemySoviet && !enemySameSide) return false;
    const enemyTankName = enemySoviet ? "HTNK" : "MTNK";
    const visRhinos = enemies.filter((e) => e.name === enemyTankName || e.name === "APOC").length;
    const intel = updateEnemyIntel(game, playerName);
    const memRhinos = [...intel.mobileUnits.values()].filter((m) => m.name === enemyTankName || m.name === "APOC").length;
    const doc = evaluateOpponentDoctrine(game, playerName);
    const doctrineTanks = doc.enemyTankCount;
    const knownRhinos = Math.max(visRhinos, memRhinos, doctrineTanks);
    if (knownRhinos <= 2) return false;
    const armedOurs = armor.filter((u) => !!u.primaryWeapon?.rules?.damage);
    if (armedOurs.length === 0) return false;
    if (armedOurs.length >= Math.max(10, knownRhinos * 2) && isDecisiveAllOutWindow(game, playerName)) {
        return false;
    }
    const rhinoRules = game.rulesApi?.vehicleRules?.get?.(enemyTankName);
    const rhinoWeapon = rhinoRules?.primary ? game.rulesApi?.getWeapon?.(rhinoRules.primary) : undefined;
    if (!rhinoRules?.strength || !rhinoWeapon?.damage) return false;

    const ownFactories = game.getVisibleUnits(playerName, "self", (r) => r.weaponsFactory).length;
    let effectiveEnemyTanks = knownRhinos;
    const inActiveTankContact =
        visRhinos > 0 &&
        enemies.some(
            (e) =>
                (e.name === enemyTankName || e.name === "APOC") &&
                armedOurs.some((u) => Math.hypot(u.tile.rx - e.tile.rx, u.tile.ry - e.tile.ry) <= 14),
        );
    if (
        !inActiveTankContact &&
        enemySameSide &&
        doc.enemyBaseCenter &&
        armedOurs.length < 8 &&
        (doc.enemyFactoryKnown || game.getCurrentTick() >= 4500) &&
        ((!ourSoviet && !enemySoviet) || doc.enemyFactoryCount > ownFactories)
    ) {
        const ourCx = armedOurs.reduce((s, u) => s + u.tile.rx, 0) / armedOurs.length;
        const ourCy = armedOurs.reduce((s, u) => s + u.tile.ry, 0) / armedOurs.length;
        const marchDist = Math.hypot(doc.enemyBaseCenter.x - ourCx, doc.enemyBaseCenter.y - ourCy);
        if (marchDist >= (ourSoviet ? 52 : 48)) {
            effectiveEnemyTanks += doc.enemyFactoryCount > ownFactories && marchDist >= 56 ? 2 : 1;
        }
    }

    const ourPower = armedOurs.reduce((sum, u) => sum + (u.maxHitPoints || u.hitPoints), 0) *
        armedOurs.reduce((sum, u) => sum + u.primaryWeapon!.rules.damage, 0);
    const theirPower = effectiveEnemyTanks * rhinoRules.strength * (effectiveEnemyTanks * rhinoWeapon.damage);
    return ourPower <= theirPower;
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
    game?: GameApi,
    playerName?: string,
): boolean {
    if (name === "ZEP") {
        return factories >= 1 && core >= 4 && harvesters >= 3;
    }
    if (name === "V3" && game && playerName && game.getPlayers) {
        const doc = evaluateOpponentDoctrine(game, playerName);
        if (doc.doctrine === "siege_tech_vs_turtle" && factories >= 1 && core >= 4 && harvesters >= 2 && credits >= 900) {
            return true;
        }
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

export function isSwarmDirectBaseAssault(homeThreatCount: number, armorCount: number): boolean {
    return homeThreatCount >= 3 && armorCount >= 1;
}

export function scaleBrutalUnitPowerByHealth(unit: UnitData, basePower: number, difficulty?: string): number {
    if (difficulty !== "brutal") return basePower;
    if (typeof unit.hitPoints === "number" && typeof unit.maxHitPoints === "number" && unit.maxHitPoints > 0) {
        const ratio = Math.max(0.05, Math.min(1, unit.hitPoints / unit.maxHitPoints));
        return basePower * (0.4 + 0.6 * ratio);
    }
    return basePower;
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
        let originTile = game.mapApi.getTile(Math.round(center.x), Math.round(center.y));
        if (!originTile || !game.mapApi.isPassableTile?.(originTile, SpeedType.Track, false, false)) {
            originTile = undefined;
            for (let r = 1; r <= 3 && !originTile; r++) {
                for (let dx = -r; dx <= r && !originTile; dx++) {
                    for (let dy = -r; dy <= r && !originTile; dy++) {
                        const cand = game.mapApi.getTile(Math.round(center.x) + dx, Math.round(center.y) + dy);
                        if (cand && game.mapApi.isPassableTile?.(cand, SpeedType.Track, false, false)) {
                            originTile = cand;
                        }
                    }
                }
            }
        }
        if (!originTile) return false;
        const path = game.mapApi.findPath(
            SpeedType.Track,
            { tile: originTile, onBridge: false },
            { tile, onBridge: false },
            { bestEffort: false, maxExpandedNodes: 4096, excludeNodes: () => false },
        );
        return path.some((n) => n.tile.rx === tile.rx && n.tile.ry === tile.ry);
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

    const doc = game.getPlayers ? evaluateOpponentDoctrine(game, playerName) : undefined;
    const weakSectorId = doc?.weakestAttackSector?.targetId;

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

            if (weakSectorId !== undefined && enemy.id === weakSectorId && (doc?.weakestAttackSector?.sectorScore ?? 0) >= 85) {
                value += 95;
            } else if (doc?.weakestAttackSector && pt.distanceTo(doc.weakestAttackSector.focusPos) <= 8 && !isArmedDef) {
                value += 45;
            }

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

            // Decisive All-Out Throat-Cut (`决战总攻号角响起或后期优势：全军集火直拆敌方重工与主基地!`):
            const decisivePush = game.getPlayers ? isDecisiveAllOutWindow(game, playerName) : false;
            if ((decisivePush || (game.getCurrentTick() >= 12000 && (forceRatio >= 1.35 || !hasEnemyCombatVehicles))) && covering <= 1) {
                if (enemy.rules.weaponsFactory) value += decisivePush ? 95 : 55;
                else if (enemy.rules.constructionYard) value += decisivePush ? 85 : 50;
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

export function evaluateBrutalLanchesterPower(
    game: GameApi,
    playerName: string,
    ownUnits: UnitData[],
    visibleEnemies: UnitData[],
    adjustedEnemy: { vehicles: number; defences: number; aircraft: number },
    lightDefences: number,
    enemyInfantry: number,
): { ourPower: number; enemyPower: number; forceRatio: number } {
    const frontScreenCount = ownUnits.filter((u) => ["HTNK", "MTNK", "APOC", "TNKD"].includes(u.name)).length;
    const vetMult = (u: UnitData): number => {
        const lvl = u.veteranLevel ?? 0;
        if (lvl >= 2) return 2.15;
        if (lvl >= 1) return 1.58;
        return 1.0;
    };

    let ourPower = 0;
    for (const u of ownUnits) {
        const vm = vetMult(u);
        const hpFactor = u.maxHitPoints > 0 ? 0.55 + 0.45 * Math.min(1, u.hitPoints / u.maxHitPoints) : 1;
        let base = 0;
        if (u.name === "HTNK") base = 100;
        else if (u.name === "MTNK") base = 78;
        else if (u.name === "MGTK") base = frontScreenCount >= 2 ? 135 : 105;
        else if (u.name === "SREF") base = frontScreenCount >= 3 ? 132 : 72;
        else if (u.name === "APOC") base = 185;
        else if (u.name === "TNKD") base = 122;
        else if (u.name === "TTNK") base = 96;
        else if (u.name === "HTK" || u.name === "FV") base = 48;
        else if (u.name === "JUMPJET") base = 72;
        else if (u.name === "ZEP") base = 220;
        else if (u.name === "DESO") base = 85;
        else if ((u.type as any) === ObjectType.Infantry) base = u.name === "E1" ? 18 : 14;
        ourPower += base * vm * hpFactor;
    }

    const visEnemyVehicles = visibleEnemies.filter(
        (e) =>
            ((e.type as any) === ObjectType.Vehicle || e.rules?.type === ObjectType.Vehicle) &&
            e.rules?.isSelectableCombatant &&
            !e.rules?.harvester,
    );
    let enemyVehPower = 0;
    for (const ev of visEnemyVehicles) {
        const vm = vetMult(ev);
        if (ev.name === "HTNK") enemyVehPower += 100 * vm;
        else if (ev.name === "MTNK") enemyVehPower += 78 * vm;
        else if (ev.name === "APOC") enemyVehPower += 185 * vm;
        else if (ev.name === "MGTK") enemyVehPower += 130 * vm;
        else if (ev.name === "SREF") enemyVehPower += 120 * vm;
        else if (ev.name === "TNKD") enemyVehPower += 120 * vm;
        else if (ev.name === "TTNK") enemyVehPower += 95 * vm;
        else if (ev.name === "HTK" || ev.name === "FV") enemyVehPower += 48 * vm;
        else enemyVehPower += 85 * vm;
    }
    const unseenVehCount = Math.max(0, adjustedEnemy.vehicles - visEnemyVehicles.length);
    enemyVehPower += unseenVehCount * 92;

    if (game.getPlayers && isEnemySplitByMultiFront(game, playerName)) {
        enemyVehPower *= 0.78;
    }

    const heavyDefs = Math.max(0, adjustedEnemy.defences - lightDefences);
    const enemyPower =
        enemyVehPower +
        heavyDefs * sp(game, playerName, "assault.heavyDefensePower") +
        lightDefences * sp(game, playerName, "assault.lightDefensePower") +
        enemyInfantry * sp(game, playerName, "assault.infantryPower") +
        adjustedEnemy.aircraft * sp(game, playerName, "assault.airUnitPower");

    const forceRatio = enemyPower > 0 ? ourPower / enemyPower : sp(game, playerName, "assault.noEnemyForceRatio");
    return { ourPower, enemyPower, forceRatio };
}

export function evaluateMainFrontStandoffAndHysteresis(
    game: GameApi,
    playerName: string,
    rawAttacking: boolean,
    defendingHome: boolean,
    incomingStrikeForce: boolean,
    holdingSovietReserve: boolean,
    armor: UnitData[],
    infantry: UnitData[],
    enemies: UnitData[],
    armyCenter: Vector2,
    rally: Vector2,
    forceRatio: number,
    fallbackDir?: Vector2,
): { attacking: boolean; standoffTarget?: Vector2; leashRadius?: number } {
    if (!game.getPlayers || !game.mapApi?.getTile || holdingSovietReserve) {
        return { attacking: rawAttacking };
    }

    const tick = game.getCurrentTick();
    const playerData = game.getPlayerData(playerName);
    const home = playerData.startLocation ?? rally;

    let wantAttack = rawAttacking;
    if (!wantAttack && !defendingHome && !incomingStrikeForce) {
        if (isDecisiveAllOutWindow(game, playerName)) {
            wantAttack = true;
        } else if (armor.length >= 6 && forceRatio >= 1.02 && isEnemySplitByMultiFront(game, playerName)) {
            wantAttack = true;
        }
    }

    if (defendingHome) {
        updateMainFrontPosture(game, playerName, "defending_home", armyCenter);
        return { attacking: wantAttack };
    }

    const visEnemyTanksNow = enemies.filter(
        (e) => ((e.type as any) === ObjectType.Vehicle || e.rules?.type === ObjectType.Vehicle) && e.rules?.isSelectableCombatant && !e.rules?.harvester,
    ).length;
    // Active Military Ore-Expansion Clearing (`主页矿枯竭且有兵力优势时，派坦克把下一片富矿打下来护矿!`):
    if (
        !wantAttack &&
        !incomingStrikeForce &&
        tick >= 6600 &&
        armor.length >= 4 &&
        armor.length >= visEnemyTanksNow + 2 &&
        game.mapApi?.getAllTilesResourceData
    ) {
        const patches = getVisibleResourcePatches(game, playerData);
        const servedSafeOre = patches
            .filter((p) => p.isServed && p.isSafe)
            .reduce((sum, p) => sum + p.oreValue + p.gemValue, 0);
        if (servedSafeOre < 2200) {
            const bestExpansionOre = patches
                .filter((p) => !p.isServed && p.oreValue + p.gemValue >= 1200 && p.distToStart <= 72)
                .map((p) => ({
                    p,
                    conf: evaluateEngagementConfidence(game, playerName, armor, p.center, 14).winConfidence,
                }))
                .filter((x) => x.conf >= 0.62)
                .sort((a, b) => (b.p.oreValue + b.p.gemValue * 1.5) - (a.p.oreValue + a.p.gemValue * 1.5) || a.p.distToStart - b.p.distToStart)[0];
            if (bestExpansionOre) {
                updateMainFrontPosture(game, playerName, "standoff_poke", bestExpansionOre.p.center);
                return { attacking: false, standoffTarget: bestExpansionOre.p.center, leashRadius: 14 };
            }
        }
    }

    const knownBuildings = getKnownEnemyBuildings(game, playerName);
    const moveSummary = getEnemyMovementSummary(game, playerName);
    const hasOpeningScoutIntel =
        knownBuildings.length > 0 ||
        Boolean(moveSummary.mainArmy) ||
        enemies.some(
            (e) =>
                (e.type as any) === ObjectType.Building ||
                (!e.rules?.harvester && e.name !== "DOG" && e.name !== "ADOG" && e.rules?.isSelectableCombatant),
        );

    const knownEnemyCounts = getMemoryAdjustedEnemyCounts(game, playerName, visEnemyTanksNow, 0, 0);
    const knownEnemyTanks = Math.max(visEnemyTanksNow, knownEnemyCounts.vehicles);

    const canStandoffPoke =
        !wantAttack &&
        !incomingStrikeForce &&
        hasOpeningScoutIntel &&
        tick >= 7200 &&
        armor.length >= 6 &&
        armor.length >= knownEnemyTanks + 2 &&
        forceRatio >= 1.15;

    const desiredPosture = wantAttack ? "all_out_assault" : canStandoffPoke ? "standoff_poke" : "regrouping";
    const lockedPosture = updateMainFrontPosture(game, playerName, desiredPosture, armyCenter);
    const finalAttacking = lockedPosture === "all_out_assault";

    if (finalAttacking) {
        return { attacking: true };
    }

    if (lockedPosture !== "standoff_poke") {
        if (armyCenter.distanceTo(rally) > 16 && visEnemyTanksNow >= armor.length && game.mapApi?.findPath) {
            const escape = planRetreatCorridor(game, playerName, armyCenter, rally);
            if (escape.waypoints.length > 0) {
                return { attacking: false, standoffTarget: escape.waypoints[0], leashRadius: 7 };
            }
        }
        return { attacking: false };
    }

    const localConf = evaluateEngagementConfidence(game, playerName, armor, armyCenter, 13);
    if (localConf.verdict === "retreat_avoid" && armyCenter.distanceTo(rally) > 10) {
        const escape = planRetreatCorridor(game, playerName, armyCenter, rally);
        return { attacking: false, standoffTarget: escape.waypoints[0] ?? rally, leashRadius: 8 };
    }

    const armedTowers = [
        ...enemies
            .filter((e) => isArmedEnemyStructure(e))
            .map((e) => ({ pos: posOf(e), r: Math.max(6.5, estimatedDefenseRange(e, game)) })),
        ...knownBuildings
            .filter((b) => b.isArmedDefense)
            .map((b) => ({
                pos: new Vector2(b.tile.rx, b.tile.ry),
                r: b.name === "GTGCAN" ? 15.5 : ["TESLA", "ATESLA"].includes(b.name) ? 8.5 : 6.5,
            })),
    ];

    const enemyFocus =
        moveSummary.mainArmy?.centroid ??
        (knownBuildings[0] ? new Vector2(knownBuildings[0].tile.rx, knownBuildings[0].tile.ry) : undefined) ??
        fallbackDir;
    if (!enemyFocus || enemyFocus.distanceTo(home) < 20) {
        return { attacking: false };
    }

    const closeEnemyTanks = enemies.filter(
        (e) =>
            ((e.type as any) === ObjectType.Vehicle || e.rules?.type === ObjectType.Vehicle) &&
            e.rules?.isSelectableCombatant &&
            !e.rules?.harvester &&
            posOf(e).distanceTo(armyCenter) <= 9.5,
    );
    if (closeEnemyTanks.length >= armor.length + 1 && forceRatio < 0.98) {
        const escape = planRetreatCorridor(game, playerName, armyCenter, rally);
        return { attacking: false, standoffTarget: escape.waypoints[0] ?? rally, leashRadius: 9 };
    }

    const exposedPrey = enemies
        .filter((e) => {
            if (e.zone === ZoneType.Air || (e.type as any) === ObjectType.Building) return false;
            const pt = posOf(e);
            if (pt.distanceTo(armyCenter) > 12) return false;
            if (armedTowers.some((t) => pt.distanceTo(t.pos) <= t.r + 2.5)) return false;
            return e.rules?.harvester || closeEnemyTanks.length <= Math.max(2, armor.length - 1);
        })
        .sort((a, b) => (a.rules?.harvester === b.rules?.harvester ? posOf(a).distanceTo(armyCenter) - posOf(b).distanceTo(armyCenter) : a.rules?.harvester ? -1 : 1))[0];
    if (exposedPrey) {
        return { attacking: false, standoffTarget: posOf(exposedPrey), leashRadius: 11 };
    }

    const axis = enemyFocus.clone().sub(home);
    const totalDist = axis.length();
    const dir = axis.clone().multiplyScalar(1 / totalDist);
    let advanceDist = Math.min(totalDist * 0.62, totalDist - 13);
    if (moveSummary.mainArmy) {
        const distToEnemyBall = moveSummary.mainArmy.centroid.distanceTo(home);
        advanceDist = Math.min(advanceDist, Math.max(12, distToEnemyBall - 8.5));
    }
    for (const t of armedTowers) {
        const proj = (t.pos.x - home.x) * dir.x + (t.pos.y - home.y) * dir.y;
        if (proj > 0) advanceDist = Math.min(advanceDist, Math.max(10, proj - (t.r + 3.5)));
    }
    advanceDist = Math.max(10, advanceDist);

    const rawAnchor = new Vector2(Math.round(home.x + dir.x * advanceDist), Math.round(home.y + dir.y * advanceDist));
    const stagedAnchor = selectTerrainAdvantageStagingPoint(game, playerData, rawAnchor);
    const checkTile = game.mapApi.getTile(stagedAnchor.x, stagedAnchor.y);
    if (checkTile && isPassableGroundSearchTile(game, checkTile, armyCenter)) {
        getMultiFrontState(game, playerName).mainFrontAnchor = stagedAnchor.clone();
        return { attacking: false, standoffTarget: stagedAnchor, leashRadius: 11 };
    }
    return { attacking: false };
}
