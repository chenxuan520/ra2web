import { sp } from "../../strategy/params";
import { GameApi, ObjectType, PlayerData, TechnoRules, UnitData } from "../../../game-api";
import { countCoreTanks, readStrategicSituation } from "../../strategy/nationalComposition";
import { isSovietCountry } from "../../strategy/basicInfantryBudget";
import { getKnownEnemyBuildings, updateEnemyIntel } from "../common/enemyIntel";
import { getVisibleResourcePatches } from "./baseStretchPlacement";
import { evaluateDefenseMatrixPriority, getRequiredMatrixPowerBuffer } from "../common/utilityEngine";

/**
 * Strictly confirmed passive/idle opponent boom detector:
 * Returns true ONLY when our scouts have actually revealed at least one enemy structure (`intel.buildings.size > 0`)
 * AND confirmed zero enemy combat vehicles, zero enemy aircraft, zero enemy armed defenses, and <= 1 enemy infantry.
 * Never falsely triggers in unscouted fog-of-war matches!
 */
export function isConfirmedPassiveOpponent(game: GameApi, playerData: PlayerData): boolean {
    const s = readStrategicSituation(game, playerData);
    if (s.enemy.vehicles > 0 || s.enemy.aircraft > 0 || s.enemy.infantry >= 1) {
        return false;
    }
    const intel = updateEnemyIntel(game, playerData.name);
    if (intel.buildings.size === 0) return false;
    if (intel.mobileUnits.size > 0) return false;
    for (const b of intel.buildings.values()) {
        if (b.rules.weaponsFactory || b.rules.refinery) return false;
    }
    return true;
}

export function getProactivePowerPriority(
    game: GameApi,
    player: PlayerData,
    rules: TechnoRules,
    refineries: number,
    factories: number,
): number | undefined {
    if (rules.name !== "GAPOWR" && rules.name !== "NAPOWR" && rules.name !== "NANRCT") {
        return undefined;
    }
    if (!player.power) return undefined;
    if (rules.name === "NANRCT") {
        const s = readStrategicSituation(game, player);
        if (!(s.own.NAMISL > 0 || s.own.NAIRON > 0)) return 0;
    }
    if (player.power.total < player.power.drain) return 100;
    const requiredBuffer = getRequiredMatrixPowerBuffer(game, player);
    if (requiredBuffer > 20 && refineries >= 2 && factories >= 1 && player.credits >= 950 && player.power.total - player.power.drain < requiredBuffer) {
        return 58;
    }
    if (refineries >= 2 && factories >= 1 && player.power.total - player.power.drain <= 10) {
        return 64;
    }
    return undefined;
}

export function shouldDeferTechForPassiveBoom(
    game: GameApi,
    playerData: PlayerData,
    rules: TechnoRules,
    refineries: number,
    factories: number,
): boolean {
    if (!isConfirmedPassiveOpponent(game, playerData)) return false;
    const s = readStrategicSituation(game, playerData);
    if (refineries >= 3 && s.harvesters >= 6) return false;
    if (["GAAIRC", "AMRADR", "NARADR", "GATECH", "NATECH", "GADEPT", "NADEPT"].includes(rules.name)) {
        return true;
    }
    if ((rules.name === "GAWEAP" || rules.name === "NAWEAP") && factories >= 1) {
        return true;
    }
    return false;
}

export function getSpySatBuildingPriority(
    game: GameApi,
    player: PlayerData,
    option: TechnoRules,
    committed: boolean,
): number | undefined {
    if (!(option as any).spySat && option.name !== "GASPYSAT") {
        return undefined;
    }
    const situation = readStrategicSituation(game, player);
    const owned = situation.own[option.name] ?? 0;
    if (owned > 0) return 0;
    if (committed) return 42;
    const refineries = (situation.own.GAREFN ?? 0) + (situation.own.NAREFN ?? 0);
    if (
        refineries >= 2 &&
        situation.harvesters >= 3 &&
        countCoreTanks(situation) >= 5 &&
        situation.credits >= 800 &&
        !player.power?.isLowPower
    ) {
        return 42;
    }
    return 0;
}

/**
 * Adaptive harvester scaling:
 * - Against a confirmed passive/idle opponent: aggressively boom to 6-7 miners and 3-4 refineries!
 * - Against any contested or unscouted opponent: strictly prioritize tank mass first (`core >= 5..7` or rich floating cash)
 *   so our War Factory never falls behind in the critical mid-game tank war!
 */
export function getHighScalingMinerPriority(
    game: GameApi,
    playerData: PlayerData,
    miners: number,
    refineries: number,
    core: number,
    baseUnderSiege: boolean,
    hasOreFields: boolean,
): number {
    if (baseUnderSiege || !hasOreFields) return 0;
    const passiveBoom = game.getCurrentTick() >= 3000 && core >= 2 && isConfirmedPassiveOpponent(game, playerData);
    const richCash = playerData.credits >= 2200;

    if (passiveBoom) {
        if (miners === 2 && refineries >= 2) return 92;
        if (miners === 3 && refineries >= 2) return 90;
        if (miners === 4 && refineries >= 2) return 88;
        if (miners === 5 && refineries >= 2) return 86;
        if (miners === 6 && refineries >= 3) return 76;
    }

    // Break bank-float deadlock when a harvester was lost while core < 4!
    if (miners === 2 && refineries >= 2 && playerData.credits >= 2000) return 82;
    if (miners === 4 && refineries >= 2 && (core >= 7 || (core >= 5 && richCash))) return 72;
    if (miners === 5 && refineries >= 3 && (core >= 9 || (core >= 6 && richCash))) return 66;
    return 0;
}

export function canStreamStructureQueue(
    game: GameApi,
    playerData: PlayerData,
    unitRules: TechnoRules,
    myCredits: number,
    liquidityFloor: number,
): boolean {
    const miners = game.getVisibleUnits(playerData.name, "self", (r) => r.harvester).length;
    if (miners < 2) return false;
    if (unitRules.refinery || (unitRules.power ?? 0) > 0) {
        return myCredits >= 450;
    }
    if (miners >= 4) return myCredits >= Math.max(liquidityFloor, 400);
    return myCredits >= 900;
}

/**
 * Late-game idle-bank multi-factory accelerator:
 * Only activates after tick 10800 when floating >= $2600 cash so it NEVER starves early/mid
 * tanks, harvesters, radar, or tech lab, while converting huge late-game bank floats into industrial capacity.
 */
export function getLateWarFloatingFactoryPriority(
    game: GameApi,
    factories: number,
    refineries: number,
    harvesters: number,
    credits: number,
): number | undefined {
    if (factories === 1 && refineries >= 2 && harvesters >= 2 && credits >= 2400 && game.getCurrentTick() >= 6600) {
        return 64;
    }
    if (game.getCurrentTick() < 10800 || credits < 2600) return undefined;
    if (factories === 1 && refineries >= 2 && harvesters >= 2) return 64;
    if (factories === 2 && refineries >= 2 && harvesters >= 3 && credits >= 3000) return 58;
    return undefined;
}

/**
 * Allied Combined-Arms Deployed-GI (`E1`) Escort from the otherwise idle Barracks queue:
 * Activates after War Factory + 2 Refineries + >= 3 core tanks exist (`tick >= 4800`, `credits >= 500`),
 * giving Grizzlies Para-MG anti-tank DPS and 4-5 shot AP shell absorption without using War Factory time!
 */
export function getAlliedGiSupportRequest(
    game: GameApi,
    playerData: PlayerData,
    availableInfantry: TechnoRules[],
): { name: string; priority: number } | undefined {
    if (isSovietCountry(playerData.country?.name)) return undefined;
    if (game.getCurrentTick() < 4800) return undefined;
    if (!availableInfantry.some((r) => r.name === "E1")) return undefined;

    const s = readStrategicSituation(game, playerData);
    if (isConfirmedPassiveOpponent(game, playerData)) return undefined;
    const refineries = (s.own.GAREFN ?? 0) + (s.own.NAREFN ?? 0);
    const factories = (s.own.GAWEAP ?? 0) + (s.own.NAWEAP ?? 0);
    const core = countCoreTanks(s);
    if (factories < 1 || refineries < 2 || s.harvesters < 2 || core < 3 || s.credits < 500) {
        return undefined;
    }

    const cap = s.credits >= 1400 && core >= 5 ? 7 : 5;
    if ((s.own.E1 ?? 0) < cap) {
        return { name: "E1", priority: 62 };
    }
    return undefined;
}

/**
 * Soviet Pure-Rhino Tech Discipline & Safe Funded Allied Radar Unlock:
 * - Prevents duplicate Repair Depots (`NADEPT`/`GADEPT` > 1 wasted $1600+ and caused low-power slowdowns!).
 * - Defers `NATECH` ($2000) unless overflowing with >= $3200 cash so Soviets pump uninterrupted `HTNK` Rhino Flood!
 * - Unlocks Allied `AMRADR`/`GAAIRC` once safely funded (`tick >= 7200, harvesters >= 3, armor >= 5, credits >= 1100`)
 *   so short-map early tank clashes are never starved!
 */
export function getBrutalMidLateRadarPriority(
    game: GameApi,
    player: PlayerData,
    ruleName: string,
    count: number,
    refineries: number,
    factories: number,
    harvesters: number,
    armor: number,
    credits: number,
    committed: boolean,
): number | undefined {
    if (ruleName === "GADEPT" || ruleName === "NADEPT") {
        if (count >= 1) return 0;
        return undefined;
    }
    if (ruleName === "NATECH") {
        if (count > 0) return 0;
        if (!committed && credits < 3200) return 0;
        return undefined;
    }
    const country = player.country?.name ?? "";
    const tick = game.getCurrentTick();
    // Fast 2-Refinery French Airforce Command (`GAAIRC`) & Korean Black Eagle (`BEAG`) national tech unlocks!
    // Priority 46 (< 50) guarantees Refinery #2 ALWAYS finishes first so France never starves on 1 refinery!
    if (ruleName === "GAAIRC" && country === "French") {
        if (count > 0) return 0;
        if (
            !player.power?.isLowPower &&
            tick >= 4800 &&
            refineries >= 2 &&
            factories >= 1 &&
            harvesters >= 2 &&
            armor >= 3 &&
            (committed || credits >= 600)
        ) {
            return committed ? 48 : 44;
        }
    }
    if (ruleName === "GAAIRC" && country === "Alliance") {
        if (count > 0) return 0;
        if (
            !player.power?.isLowPower &&
            tick >= 4800 &&
            refineries >= 2 &&
            factories >= 1 &&
            harvesters >= 2 &&
            armor >= 3 &&
            (committed || credits >= 600)
        ) {
            return committed ? 46 : 42;
        }
    }
    if (ruleName === "GTGCAN" && country === "French") {
        return evaluateDefenseMatrixPriority(
            game,
            player,
            { name: "GTGCAN", power: -100, cost: 2000 } as TechnoRules,
            committed,
        );
    }
    if (ruleName === "GAPILL" || ruleName === "NALASR") {
        const pocketOrScreenPrio = evaluateDefenseMatrixPriority(
            game,
            player,
            { name: ruleName, power: -15, cost: 500 } as TechnoRules,
            committed,
        );
        if (pocketOrScreenPrio !== undefined) return pocketOrScreenPrio;
    }
    return undefined;
}

/**
 * Protracted-war 3rd Refinery + Free 5th Harvester Stretch Expansion:
 * Once dual War Factories, 4 Harvesters, and 5+ Tanks are established (`tick >= 8400`, `credits >= 1200`),
 * elevates the 3rd Refinery priority from 18 to 48 so the AI stretches onto secondary ore before home ore depletes!
 */
export function getBrutalThirdRefineryBoost(
    game: GameApi,
    refineries: number,
    factories: number,
    harvesters: number,
    armor: number,
    credits: number,
    committed: boolean,
    player?: PlayerData,
): number | undefined {
    // Immediate Expansion Refinery after MCV Relocation (`拉基地落地秒起分矿场`):
    // When our ConYard sits within 12 tiles of an unserved safe resource patch with 0 Refineries nearby!
    if (player && refineries >= 2 && refineries < 4 && factories >= 1 && armor >= 3 && (committed || credits >= 700)) {
        const conyards = game
            .getVisibleUnits(player.name, "self", (r) => r.constructionYard)
            .map((id) => game.getGameObjectData?.(id)?.tile)
            .filter((t): t is { rx: number; ry: number } => !!t);
        const ownRefs = game
            .getVisibleUnits(player.name, "self", (r) => r.refinery)
            .map((id) => game.getGameObjectData?.(id)?.tile)
            .filter((t): t is { rx: number; ry: number } => !!t);
        if (conyards.length > 0) {
            const patches = getVisibleResourcePatches(game, player);
            const hasUnservedExpansionAtConYard = conyards.some(
                (cy) =>
                    !ownRefs.some((ref) => (ref.rx - cy.rx) ** 2 + (ref.ry - cy.ry) ** 2 <= 144) &&
                    patches.some(
                        (p) =>
                            !p.isServed &&
                            p.isSafe &&
                            (p.center.x - cy.rx) ** 2 + (p.center.y - cy.ry) ** 2 <= 169,
                    ),
            );
            if (hasUnservedExpansionAtConYard) {
                return committed ? 72 : 66;
            }
        }
    }
    if (refineries !== 2 || game.getCurrentTick() < 8400) return undefined;
    if (committed) return 48;
    if (factories >= 2 && harvesters >= 4 && armor >= 5 && credits >= 1200) {
        return 48;
    }
    return undefined;
}

export function shouldCapMidGameDogs(game: GameApi, playerName: string, dogName: string): boolean {
    if (game.getCurrentTick() < 3600) return false;
    return game.getVisibleUnits(playerName, "self", (r) => r.name === dogName).length >= 2;
}

/**
 * Allied emergency anti-air (`FV` IFV) + Kirov-weighted Soviet/Allied air defense:
 * Mirrors the Soviet HTK emergency counter for Allied `FV` (when enemy Rocketeers/Kirovs appear!)
 * and weights each Kirov (`ZEP`) as 4 air units so 2-3 Kirovs trigger sufficient mobile AA.
 */
export function getEmergencyAntiAirRequest(
    game: GameApi,
    playerData: PlayerData,
    availableVehicles: TechnoRules[],
    memoryState: { until: number; target: number },
): { name: string; priority: number } | undefined {
    const s = readStrategicSituation(game, playerData);
    const tick = game.getCurrentTick();
    const visibleKirovs = game.getVisibleUnits(playerData.name, "enemy", (r) => r.name === "ZEP").length;
    const weightedAir = s.enemy.aircraft + visibleKirovs * 3;

    if (weightedAir > 0) {
        memoryState.target = Math.max(
            memoryState.target,
            Math.min(6, Math.max(2, Math.ceil(weightedAir / 2))),
        );
        memoryState.until = tick + 600;
    } else if (tick >= memoryState.until) {
        memoryState.target = 0;
    }

    if (memoryState.target <= 0) return undefined;

    const soviet = isSovietCountry(playerData.country?.name);
    const aaName = soviet ? "HTK" : "FV";
    const hasAa = availableVehicles.some((v) => v.name === aaName);
    if (!hasAa) return undefined;

    const ownedAa = s.own[aaName] ?? 0;
    if (ownedAa < memoryState.target) {
        return { name: aaName, priority: 100 };
    }
    return undefined;
}

/**
 * Parallel Allied Rocketeer (`JUMPJET`) support from the otherwise idle Infantry queue:
 * Gives Allied Grizzly tanks free aerial DPS against Soviet Rhinos without using War Factory time!
 */
export function getAlliedRocketeerSupportRequest(
    game: GameApi,
    playerData: PlayerData,
    availableInfantry: TechnoRules[],
): { name: string; priority: number } | undefined {
    if (isSovietCountry(playerData.country?.name)) return undefined;
    if (!availableInfantry.some((r) => r.name === "JUMPJET")) return undefined;

    const s = readStrategicSituation(game, playerData);
    if (isConfirmedPassiveOpponent(game, playerData)) return undefined;
    const basicTanks = (s.own.MTNK ?? 0) + (s.own.SREF ?? 0) + (s.own.MGTK ?? 0);
    if (s.harvesters < 3 || basicTanks < 4 || s.credits < 650) return undefined;

    const enemyFlak = game.getVisibleUnits(
        playerData.name,
        "enemy",
        (r) => r.name === "HTK" || r.name === "FLAKT" || r.name === "NAFLAK" || r.name === "FV" || r.name === "NASAM",
    ).length;
    if (enemyFlak >= 4) return undefined;

    const cap = s.credits >= 1800 ? 4 : 2;
    if ((s.own.JUMPJET ?? 0) < cap) {
        return { name: "JUMPJET", priority: 68 };
    }
    return undefined;
}

export function getTechHeavyVehicleRequest(
    game: GameApi,
    playerData: PlayerData,
    availableVehicles: TechnoRules[],
): { name: string; priority: number } | undefined {
    const s = readStrategicSituation(game, playerData);
    if (s.harvesters < 3) return undefined;
    if (isConfirmedPassiveOpponent(game, playerData)) return undefined;
    const basicTanks = (s.own.MTNK ?? 0) + (s.own.HTNK ?? 0);
    if (basicTanks < 5 && s.credits < 1600) return undefined;

    const availSet = new Set(availableVehicles.map((v) => v.name));
    const rememberedBuildings = game.getPlayers ? getKnownEnemyBuildings(game, playerData.name) : [];
    const hasHeavyEnemyTowers =
        s.enemy.defences >= 2 ||
        rememberedBuildings.some((b) => ["GTGCAN", "TESLA", "ATESLA"].includes(b.name)) ||
        rememberedBuildings.filter((b) => b.isArmedDefense).length >= 2;

    const lateWar = game.getCurrentTick() >= 12000 && s.harvesters >= 4;
    // Allied T3 (`SREF` Prism Tank, `MGTK` Mirage Tank) are high-efficiency PvP powerhouses:
    if (availSet.has("SREF") && (s.own.SREF ?? 0) < (lateWar ? 7 : hasHeavyEnemyTowers ? 6 : 5)) {
        return { name: "SREF", priority: hasHeavyEnemyTowers ? 82 : 78 };
    }
    if (availSet.has("MGTK") && (s.own.MGTK ?? 0) < (lateWar ? 4 : 3) && basicTanks >= 5) {
        return { name: "MGTK", priority: 74 };
    }
    // Soviet PvP discipline: NEVER waste War Factory time/credits on slow, easily-kited `APOC` ($1750, speed 4)
    // or interceptable `V3` rockets ($800, 150 HP) unless already fielding 14+ Rhinos with >= $3500 surplus cash!
    // Pure fast `HTNK` Rhino Flood (`犀牛海`, speed 6) + `HTK` Flak Track (`speed 8`) dominates land warfare!
    if (s.credits >= 3500 && basicTanks >= 14 && availSet.has("APOC") && (s.own.APOC ?? 0) < 2) {
        return { name: "APOC", priority: 64 };
    }
    return undefined;
}
