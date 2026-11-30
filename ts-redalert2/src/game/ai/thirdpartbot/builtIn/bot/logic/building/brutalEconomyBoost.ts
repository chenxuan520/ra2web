import { sp } from "../../strategy/params";
import { GameApi, ObjectType, PlayerData, TechnoRules, UnitData } from "../../../game-api";
import { countCoreTanks, readStrategicSituation } from "../../strategy/nationalComposition";
import { isSovietCountry } from "../../strategy/basicInfantryBudget";
import { getKnownEnemyBuildings, updateEnemyIntel } from "../common/enemyIntel";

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
    if (game.getCurrentTick() < 10800 || credits < 2600) return undefined;
    if (factories === 1 && refineries >= 2 && harvesters >= 3) return 62;
    if (factories === 2 && refineries >= 2 && harvesters >= 4 && credits >= 3200) return 58;
    return undefined;
}

/**
 * Allied Combined-Arms Deployed-GI (`E1`) Escort from the otherwise idle Barracks queue:
 * Only activates after War Factory + 2 Refineries + >= 3 core tanks exist (`tick >= 4800`, `credits >= 500`),
 * so opening economy and tank production are 100% untouched.
 * Deployed GIs deal continuous Para-MG anti-tank/anti-infantry DPS and absorb 4-5 AP tank shells for $200!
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

    if (availSet.has("SREF") && (s.own.SREF ?? 0) < (hasHeavyEnemyTowers ? 6 : 5)) {
        return { name: "SREF", priority: hasHeavyEnemyTowers ? 82 : 78 };
    }
    if (availSet.has("V3") && (s.enemy.defences >= 1 || hasHeavyEnemyTowers) && (s.own.V3 ?? 0) < (hasHeavyEnemyTowers ? 3 : 2) && basicTanks >= 4) {
        return { name: "V3", priority: hasHeavyEnemyTowers ? 82 : 74 };
    }
    if (availSet.has("MGTK") && (s.own.MGTK ?? 0) < 3 && basicTanks >= 6) {
        return { name: "MGTK", priority: 72 };
    }
    if (availSet.has("APOC") && (s.own.APOC ?? 0) < 4) {
        return { name: "APOC", priority: 78 };
    }
    return undefined;
}
