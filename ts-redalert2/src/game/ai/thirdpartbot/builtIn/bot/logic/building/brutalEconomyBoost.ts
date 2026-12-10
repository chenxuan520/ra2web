import { sp } from "../../strategy/params";
import { GameApi, ObjectType, PlayerData, QueueStatus, QueueType, TechnoRules, UnitData } from "../../../game-api";
import { countCoreTanks, readStrategicSituation } from "../../strategy/nationalComposition";
import { isSovietCountry } from "../../strategy/basicInfantryBudget";
import { getKnownEnemyBuildings, updateEnemyIntel } from "../common/enemyIntel";
import { getBrutalRefineryPlacement, getVisibleResourcePatches } from "./baseStretchPlacement";
import { getDefaultPlacementLocation } from "./buildingRules";
import { isDemandManagedPowerPlant } from "./powerPlant";
import { Vector2 } from "../../../game-api";
import { evaluateDefenseMatrixPriority, getRequiredMatrixPowerBuffer } from "../common/utilityEngine";
import { hasActiveParasiteEmergency } from "../common/parasiteCure";
import { evaluateOpponentDoctrine } from "../common/opponentDoctrine";
import { isDecisiveAllOutWindow } from "../common/multiFrontCoordinator";

const OPENING_BASE_BUILDINGS = new Set(["GAPOWR", "NAPOWR", "GAPILE", "NAHAND"]);

/** Reserve passive expansion for an observed base without refineries, war factories or armed threats. */
export function isConfirmedPassiveOpponent(game: GameApi, playerData: PlayerData): boolean {
    const s = readStrategicSituation(game, playerData);
    if (s.enemy.vehicles > 0 || s.enemy.aircraft > 0 || s.enemy.infantry > 0 || s.enemy.defences > 0) {
        return false;
    }
    const intel = updateEnemyIntel(game, playerData.name);
    if (intel.mobileUnits.size > 0) return false;
    let hasBaseBuilding = false;
    for (const b of intel.buildings.values()) {
        if (b.isArmedDefense || b.rules.weaponsFactory || b.rules.refinery) return false;
        if (b.rules.constructionYard || OPENING_BASE_BUILDINGS.has(b.name)) hasBaseBuilding = true;
    }
    return hasBaseBuilding;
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
    const s = readStrategicSituation(game, player);
    if (rules.name === "NANRCT") {
        if ((s.own.NANRCT ?? 0) >= 1) return 0;
        if (!((s.own.NATECH ?? 0) > 0 && s.enemy.aircraft < 3) && !(s.own.NAMISL > 0 || s.own.NAIRON > 0)) {
            return 0;
        }
    }
    const freePower = player.power.total - player.power.drain;
    if (player.power.isLowPower || freePower < 0) return 100;
    const requiredBuffer = getRequiredMatrixPowerBuffer(game, player);
    if (requiredBuffer > 20 && refineries >= 2 && factories >= 1 && player.credits >= 950 && freePower < requiredBuffer) {
        return 58;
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

/** Mirror races never fund the prism line (kept local to avoid the economyPlan import cycle). */
function isMirrorRaceBoost(game: GameApi, playerData: PlayerData): boolean {
    const soviet = isSovietCountry(playerData.country?.name);
    return !!game.getPlayers?.()?.some(name => name !== playerData.name &&
        !game.areAlliedPlayers(playerData.name, name) && isSovietCountry(game.getPlayerData(name).country?.name) === soviet);
}

type ResourcePoolCache = { tick: number; totalSafeValue: number; targetMiners: number };
const resourcePoolByGame = new WeakMap<GameApi, Map<string, ResourcePoolCache>>();

/**
 * Estimate total visible harvestable & regenerating resource value for dynamic harvester target sizing.
 * Cached for 60 ticks (`4s` deterministic simulation window) so 16k-tile map scans never slow simulation!
 */
export function computeVisibleSafeResourcePool(game: GameApi, playerData: PlayerData): {
    totalSafeValue: number;
    targetMiners: number;
} {
    const tick = game.getCurrentTick();
    let byPlayer = resourcePoolByGame.get(game);
    if (!byPlayer) {
        byPlayer = new Map();
        resourcePoolByGame.set(game, byPlayer);
    }
    const cached = byPlayer.get(playerData.name);
    if (cached && tick >= cached.tick && tick - cached.tick < 60) {
        return { totalSafeValue: cached.totalSafeValue, targetMiners: cached.targetMiners };
    }

    const patches = getVisibleResourcePatches(game, playerData).filter((p) => p.isSafe);
    let totalSafeValue = 0;
    for (const p of patches) {
        totalSafeValue += p.oreValue + p.gemValue;
    }
    if (game.mapApi?.getAllTilesResourceData && game.mapApi?.isVisibleTile) {
        const drills = game.mapApi
            .getAllTilesResourceData()
            .filter((r) => r.spawnsOre && game.mapApi.isVisibleTile(r.tile, playerData.name)).length;
        totalSafeValue += drills * 2400;
    }
    const mapSize = game.mapApi?.getRealMapSize?.() ?? { width: 90, height: 90 };
    const isLargeMap = Math.max(mapSize.width, mapSize.height) >= 92;
    const maxCap = isLargeMap ? 10 : 7;
    const rawTarget = totalSafeValue <= 0 ? 2 : Math.max(4, 2 + Math.floor(totalSafeValue / 2200));
    const targetMiners = Math.max(2, Math.min(maxCap, rawTarget));
    byPlayer.set(playerData.name, { tick, totalSafeValue, targetMiners });
    return { totalSafeValue, targetMiners };
}

/**
 * Adaptive harvester scaling (`QueueType.Vehicles` backup supplement):
 * Primary mid/late-game miner growth comes from **Refinery-Sell Booming in `QueueType.Structures`**
 * so our War Factories pump tanks non-stop! `QueueType.Vehicles` only supplements miners when:
 * - Passive opponent boom is confirmed, OR
 * - Recovering from <= 2 miners with rich floating cash, OR
 * - Multiple War Factories (`>= 2`) already exist with high tank mass (`core >= 7`) and rich bank float!
 */
export function shouldReadyUrgentSecondFactory(
    miners: number,
    armor: number,
    credits: number,
    incomePerTick: number,
    investmentWindow: number,
    factoryCost: number,
): boolean {
    return (
        (miners >= 4 && (armor >= 2 || credits >= 1500) && (incomePerTick * investmentWindow >= factoryCost * 0.25 || credits >= 1500)) ||
        (miners >= 3 && credits >= 2200)
    );
}

export function shouldStreamEssentialThirdMiner(
    game: GameApi,
    playerData: PlayerData,
    refineries: number,
    factories: number,
    harvesters: number,
    core: number,
    holding: boolean,
    hasHomeThreat: boolean,
): boolean {
    const soviet = isSovietCountry(playerData.country?.name);
    const tick = game.getCurrentTick();
    if (
        tick < (soviet ? 6400 : 7200) ||
        harvesters !== 2 ||
        refineries < 2 ||
        factories < 1 ||
        core < 5 ||
        holding ||
        hasHomeThreat ||
        playerData.power?.isLowPower
    ) {
        return false;
    }
    if (!game.getPlayers) return false;
    const knownBuildings = getKnownEnemyBuildings(game, playerData.name);
    const sawAllied =
        knownBuildings.some((b) => b.name.startsWith("GA") || b.name === "AMRADR") ||
        game.getVisibleUnits(playerData.name, "enemy", (r) => r.name === "MTNK" || r.name === "CMIN" || r.name.startsWith("GA")).length > 0;
    const sawSoviet =
        knownBuildings.some((b) => b.name.startsWith("NA")) ||
        game.getVisibleUnits(playerData.name, "enemy", (r) => r.name === "HTNK" || r.name === "HARV" || r.name === "DOG" || r.name.startsWith("NA")).length > 0;
    if (soviet) {
        return !sawAllied && sawSoviet;
    }
    const visEnemyTanks = game.getVisibleUnits(
        playerData.name,
        "enemy",
        (r) => r.type === ObjectType.Vehicle && r.isSelectableCombatant && !r.harvester,
    ).length;
    if (core < 6 || core < visEnemyTanks) return false;
    if (sawSoviet && !sawAllied) {
        return playerData.credits >= 350;
    }
    return false;
}

export function getHighScalingMinerPriority(
    game: GameApi,
    playerData: PlayerData,
    miners: number,
    refineries: number,
    core: number,
    baseUnderSiege: boolean,
    hasOreFields: boolean,
    committed = false,
): number {
    if (baseUnderSiege || !hasOreFields) return 0;
    const passiveBoom = game.getCurrentTick() >= 3000 && core >= 2 && isConfirmedPassiveOpponent(game, playerData);
    const factories = game.getVisibleUnits(playerData.name, "self", (r) => r.weaponsFactory).length;
    const { totalSafeValue, targetMiners } = computeVisibleSafeResourcePool(game, playerData);
    const effectiveCap = passiveBoom && totalSafeValue > 0 ? Math.max(targetMiners, 6) : targetMiners;
    if (miners >= effectiveCap) return 0;

    // Hysteresis / Committed Lock (`杜绝扣款跌破启动线导致反复取消矿车震荡!`):
    if (committed && refineries >= 2) {
        return 78;
    }

    if (passiveBoom) {
        if (miners <= 5 && refineries >= 2) return 90 - miners * 2;
        if (miners <= 8 && refineries >= 2) return 76;
    }

    // Unlock 3rd miner smoothly once we hold a clear tank lead (`core >= 5 && core >= enemyTanks + 2`), or on bank overflow!
    const visEnemyTanks = game.getVisibleUnits(
        playerData.name,
        "enemy",
        (r) => r.type === ObjectType.Vehicle && r.isSelectableCombatant && !r.harvester,
    ).length;
    if (
        miners === 2 &&
        refineries >= 2 &&
        (playerData.credits >= 1800 || (core >= 5 && core >= visEnemyTanks + 2 && playerData.credits >= 900))
    ) {
        return 82;
    }

    // When 2+ War Factories (`1.25x-2.44x` speed) are online and tank line is dominant + bank is overflowing, allow supplementing!
    if (
        factories >= 2 &&
        refineries >= 2 &&
        miners >= 3 &&
        core >= 8 &&
        playerData.credits >= 2200
    ) {
        return 76;
    }
    return 0;
}

export function canStreamStructureQueue(
    game: GameApi,
    playerData: PlayerData,
    unitRules: TechnoRules,
    myCredits: number,
    liquidityFloor: number,
): boolean {
    const s = readStrategicSituation(game, playerData);
    const refineries = (s.own.GAREFN ?? 0) + (s.own.NAREFN ?? 0);
    const factories = (s.own.GAWEAP ?? 0) + (s.own.NAWEAP ?? 0);
    const powerMargin = (playerData.power?.total ?? 0) - (playerData.power?.drain ?? 0);

    // 1. Urgent survival, opening, 2nd War Factory (`factories < 2`), AND income-generating Refineries:
    if (
        refineries < 2 ||
        factories < 1 ||
        unitRules.refinery ||
        (unitRules.weaponsFactory && factories === 1) ||
        playerData.power?.isLowPower ||
        ((unitRules.power ?? 0) > 0 && powerMargin < 100) ||
        unitRules.name === "GAPILL" ||
        unitRules.name === "NALASR" ||
        ((unitRules.name === "GADEPT" || unitRules.name === "NADEPT") && hasActiveParasiteEmergency(game, playerData.name))
    ) {
        if (s.harvesters < 1) return false;
        if (unitRules.weaponsFactory && factories === 1) return myCredits >= 600;
        if (unitRules.refinery && refineries >= 2) return myCredits >= 300;
        return myCredits >= 350;
    }

    if (s.harvesters < 2) return false;

    const core = countCoreTanks(s);
    if (game.getCurrentTick() >= 5400 && core >= 4) {
        return myCredits >= Math.max(liquidityFloor, 1450);
    }

    return myCredits >= 950;
}

export function getLateWarFloatingFactoryPriority(
    game: GameApi,
    factories: number,
    refineries: number,
    harvesters: number,
    credits: number,
): number | undefined {
    const tick = game.getCurrentTick();
    if (factories === 1 && refineries >= 2) {
        if (
            (tick >= 4500 && harvesters >= 3 && credits >= 950) ||
            (tick >= 6000 && harvesters >= 2 && credits >= 1950)
        ) {
            return 68;
        }
    }
    if (factories === 2 && refineries >= 2 && tick >= 6300) {
        if ((harvesters >= 5 && credits >= 1250) || (harvesters >= 4 && credits >= 1950) || (harvesters >= 3 && credits >= 2500)) {
            return 54;
        }
    }
    if (factories === 3 && refineries >= 2 && tick >= 8100) {
        if ((harvesters >= 6 && credits >= 1650) || (harvesters >= 4 && credits >= 2600)) {
            return 52;
        }
    }
    if (factories === 4 && refineries >= 2 && tick >= 9900) {
        if ((harvesters >= 8 && credits >= 2050) || credits >= 3100) {
            return 50;
        }
    }
    return undefined;
}

/** Train deployed-GI support using the barracks while the factory builds armor. */
export function getAlliedGiSupportRequest(
    game: GameApi,
    playerData: PlayerData,
    availableInfantry: TechnoRules[],
    committed = false,
): { name: string; priority: number } | undefined {
    if (isSovietCountry(playerData.country?.name) || !availableInfantry.some(r => r.name === "E1")) return undefined;

    const s = readStrategicSituation(game, playerData);
    if (isConfirmedPassiveOpponent(game, playerData)) return undefined;
    const factories = (s.own.GAWEAP ?? 0) + (s.own.NAWEAP ?? 0);
    const ownedGi = s.own.E1 ?? 0;

    const refineries = (s.own.GAREFN ?? 0) + (s.own.NAREFN ?? 0);

    // Emergency Anti-Infantry Flood Response (`敌方暴兵海 >= 8 时，不伤双矿前提下兵营立即出部署美国大兵机枪扫射!`):
    if (s.enemy.infantry >= 8 && factories >= 1 && (refineries >= 2 || s.credits >= 2400) && ownedGi < 5 && (committed || s.credits >= 450)) {
        return { name: "E1", priority: 68 };
    }

    if (game.getCurrentTick() < 4800) return undefined;
    const core = countCoreTanks(s);
    const maxCap = s.credits >= 2800 ? 10 : 7;
    const cap = Math.max(5, Math.min(maxCap, Math.round(core * 0.7)));
    if (committed && ownedGi < cap && factories >= 1) {
        return { name: "E1", priority: 64 };
    }
    const minCash = ownedGi < 3 || s.enemy.infantry >= 5 ? 500 : 1600;
    if (factories < 1 || refineries < 2 || s.harvesters < 2 || core < 3 || s.credits < minCash) {
        return undefined;
    }

    if (ownedGi < cap) {
        return { name: "E1", priority: s.credits >= 2800 ? 66 : 62 };
    }
    return undefined;
}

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
        if (
            !player.power?.isLowPower &&
            factories >= 1 &&
            refineries >= 2 &&
            (committed || credits >= 650) &&
            hasActiveParasiteEmergency(game, player.name)
        ) {
            return committed ? 74 : 68;
        }
        if (
            !player.power?.isLowPower &&
            game.getCurrentTick() >= 12000 &&
            factories >= 2 &&
            refineries >= 2 &&
            harvesters >= 5 &&
            armor >= 7 &&
            (committed || credits >= 1500)
        ) {
            if (committed) return 60;
            const woundedCore = game
                .getVisibleUnits(player.name, "self", (r) =>
                    ["MTNK", "HTNK", "APOC", "MGTK", "SREF", "TTNK", "TNKD"].includes(r.name),
                )
                .map((id) => game.getUnitData?.(id) ?? game.getGameObjectData?.(id))
                .filter(
                    (u): u is UnitData =>
                        !!u &&
                        typeof u.hitPoints === "number" &&
                        typeof u.maxHitPoints === "number" &&
                        u.maxHitPoints > 0 &&
                        u.hitPoints < u.maxHitPoints * 0.7,
                ).length;
            if (woundedCore >= 2) return 48;
        }
        if (!committed && factories < 2 && isMirrorRaceBoost(game, player)) {
            return 0;
        }
        return undefined;
    }

    const doc = game.getPlayers ? evaluateOpponentDoctrine(game, player.name) : undefined;
    const vsTurtle = doc?.doctrine === "siege_tech_vs_turtle";
    const rushingGreed = doc?.doctrine === "rush_punish_greed";

    if (ruleName === "NATECH") {
        if (count > 0) return 0;
        if (rushingGreed && armor < 8 && !committed) return 0;
        if (
            !player.power?.isLowPower &&
            refineries >= 2 &&
            factories >= 1 &&
            ((vsTurtle && harvesters >= 3 && armor >= 5 && (committed || credits >= 1450)) ||
                (harvesters >= 4 && factories >= 2 && armor >= 12 && (committed || credits >= 2800)))
        ) {
            return committed ? 56 : vsTurtle ? 49 : 46;
        }
        if (!committed && credits < 3500) return 0;
        return undefined;
    }
    if (ruleName === "NAIRON" || ruleName === "GACHRO") {
        if (count > 0) return 0;
        if (committed) return 64;
        if (player.power?.isLowPower || refineries < 2 || factories < 1) return 0;
        // 1. Tactical Siege Breaker vs Fortified Turtle (`巨炮/光棱塔/磁暴阵 -> 优先出铁幕/超时空硬破阵!`)
        if (vsTurtle && harvesters >= 3 && armor >= 5 && credits >= 1250) {
            return 58;
        }
        // 2. Mid-Late Armored Finisher (`高科已出 + 4牛7坦以上 -> 出 $2,500 铁幕/超时空终结战局!`)
        if (harvesters >= 4 && armor >= 7 && credits >= 1650) {
            return 52;
        }
        return undefined;
    }

    const country = player.country?.name ?? "";
    const tick = game.getCurrentTick();

    // Allied Ore Purifier (`GAOREP`, +25% permanent ore yield on >=5 Chrono Miners & rich maps — PDF §2.2):
    if (ruleName === "GAOREP") {
        if (count > 0) return 0;
        if (committed) return 46;
        if (player.power?.isLowPower || rushingGreed || refineries < 2 || factories < 2 || harvesters < 5 || armor < 7) {
            return 0;
        }
        const freePower = (player.power?.total ?? 0) - (player.power?.drain ?? 0);
        if (freePower < 210 && credits < 2900) return 0;
        const { totalSafeValue } = computeVisibleSafeResourcePool(game, player);
        if (totalSafeValue >= 11000 && credits >= 2200) {
            return 44;
        }
        return 0;
    }

    if (ruleName === "GAAIRC" && country === "French") {
        if (count > 0) return 0;
        if (
            !player.power?.isLowPower &&
            tick >= 4500 &&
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
            tick >= 4500 &&
            refineries >= 2 &&
            factories >= 1 &&
            harvesters >= 2 &&
            armor >= 3 &&
            (committed || credits >= 600)
        ) {
            return committed ? 46 : 42;
        }
    }
    if (ruleName === "NARADR" && (country === "Arabs" || vsTurtle)) {
        if (count > 0) return 0;
        if (
            !player.power?.isLowPower &&
            tick >= (vsTurtle ? 4200 : 5100) &&
            refineries >= 2 &&
            factories >= 1 &&
            harvesters >= 2 &&
            armor >= (vsTurtle ? 3 : 4) &&
            (committed || credits >= (vsTurtle ? 700 : 950))
        ) {
            return committed ? 52 : vsTurtle ? 49 : 45;
        }
    }
    const isAllied = !isSovietCountry(country);
    if (isAllied && (ruleName === "AMRADR" || ruleName === "GAAIRC") && count === 0) {
        if (rushingGreed && armor < 5 && !committed) return 0;
        if (
            !player.power?.isLowPower &&
            tick >= (vsTurtle ? 3900 : 6600) &&
            refineries >= 2 &&
            factories >= 1 &&
            harvesters >= (vsTurtle ? 2 : 3) &&
            armor >= (vsTurtle ? 3 : 5) &&
            (committed || credits >= (vsTurtle ? 600 : 1050))
        ) {
            return committed ? 52 : 45;
        }
    }
    if (isAllied && ruleName === "GATECH" && count === 0) {
        if (rushingGreed && armor < 6 && !committed) return 0;
        if (
            !player.power?.isLowPower &&
            tick >= (vsTurtle ? 4500 : 5700) &&
            refineries >= 2 &&
            factories >= 1 &&
            harvesters >= 3 &&
            armor >= 4 &&
            (committed || credits >= 850)
        ) {
            return committed ? 54 : 48;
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
/**
 * Pro "Refinery-Sell Harvester Booming (`建筑栏造矿场换牛、重工不断坦`)" + Expansion Stretch:
 * - Instead of halting our War Factory for 35s to build a $1400 Harvester, uses `QueueType.Structures`
 *   to stretch new Refineries toward unserved ore/gems AND spawn FREE $1400 Harvesters up to `targetMiners` (`7~10` 牛 on rich maps)!
 * - Excess / exhausted old Refineries are then cleanly liquidated by `assetMicroDirector` (`+$300` Soylent + `+50` Power + `1` free infantry).
 */
export function hasUnservedExpansionAtConYard(
    game: GameApi,
    player: PlayerData,
    minPatchValue = 1200,
    maxPatchDistSq = 196,
): boolean {
    const conyards = game
        .getVisibleUnits(player.name, "self", (r) => r.constructionYard)
        .map((id) => game.getGameObjectData?.(id)?.tile ?? game.getUnitData?.(id)?.tile)
        .filter((t): t is { rx: number; ry: number } => !!t);
    if (conyards.length === 0) return false;
    const ownRefs = game
        .getVisibleUnits(player.name, "self", (r) => r.refinery)
        .map((id) => game.getGameObjectData?.(id)?.tile ?? game.getUnitData?.(id)?.tile)
        .filter((t): t is { rx: number; ry: number } => !!t);
    const patches = getVisibleResourcePatches(game, player);
    return conyards.some(
        (cy) =>
            !ownRefs.some((ref) => (ref.rx - cy.rx) ** 2 + (ref.ry - cy.ry) ** 2 <= 144) &&
            patches.some(
                (p) =>
                    !p.isServed &&
                    p.isSafe &&
                    p.oreValue + p.gemValue >= minPatchValue &&
                    (p.center.x - cy.rx) ** 2 + (p.center.y - cy.ry) ** 2 <= maxPatchDistSq,
            ),
    );
}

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
    const tick = game.getCurrentTick();
    // 1. Immediate Expansion Refinery after MCV Relocation (`拉基地落地秒起分矿场`):
    if (player && refineries >= 2 && refineries < 5 && factories >= 1 && armor >= 3 && (committed || credits >= 450)) {
        if (hasUnservedExpansionAtConYard(game, player, 0, 196)) {
            return committed ? 72 : 66;
        }
    }

    // 2. Pro Two-Gate Refinery-Boom Harvester Scaling (`造矿场换牛不断坦`, up to `targetMiners` = 7..10 on rich maps!):
    // Strictly obeys THREE pro competitive invariants:
    //   (a) Never double-queue a Refinery while `QueueType.Vehicles` is already building a Harvester (`prevents $3400 cash freeze!`);
    //   (b) Wait until `tick >= 7800` & `harvesters >= 3` & (`factories >= 2` or `credits >= 2000`) so the critical 1-factory tank clash is never starved;
    //   (c) Require `credits >= 950..1150` liquidity buffer so War Factories NEVER stall at $0 while ConYard builds the Refinery!
    if (
        player &&
        refineries >= 2 &&
        refineries < 5 &&
        factories >= 1 &&
        harvesters >= 3 &&
        tick >= 7800 &&
        !player.power?.isLowPower
    ) {
        if (committed) return 48;
        if (factories >= 2 || (harvesters < 4 && credits >= 1800) || credits >= 3600) {
            const start = player.startLocation;
            const underSiege =
                !!start &&
                game
                    .getVisibleUnits(player.name, "enemy", (r) => r.isSelectableCombatant && !r.harvester)
                    .some((id) => {
                        const e = game.getUnitData?.(id);
                        return !!e?.tile && (e.tile.rx - start.x) ** 2 + (e.tile.ry - start.y) ** 2 <= 24 * 24;
                    });
            const visibleEnemyTanks = game.getVisibleUnits(
                player.name,
                "enemy",
                (r) => r.type === ObjectType.Vehicle && r.isSelectableCombatant && !r.harvester,
            ).length;
            const visEnemyMiners = game.getVisibleUnits(player.name, "enemy", (r) => r.harvester).length;
            const visEnemyFactories = game.getVisibleUnits(player.name, "enemy", (r) => r.weaponsFactory).length;
            const enemyLowEcoAllIn = visEnemyFactories >= 2 && visEnemyMiners > 0 && visEnemyMiners <= 2 && tick < 9600;
            const requiredArmorMargin = enemyLowEcoAllIn ? visibleEnemyTanks + 2 : visibleEnemyTanks;
            const minArmorForRefBoom = factories === 2 && harvesters < 6 ? 5 : 6;
            const survivalGate = !underSiege && armor >= minArmorForRefBoom && armor >= requiredArmorMargin;
            if (survivalGate) {
                const { totalSafeValue, targetMiners } = computeVisibleSafeResourcePool(game, player);
                const behindOpponentEco = visEnemyMiners >= harvesters + 1;
                const baseCashThreshold = harvesters <= 4 ? 950 : 1150;
                const cashThreshold = behindOpponentEco ? baseCashThreshold - 200 : baseCashThreshold;
                if (harvesters < targetMiners && totalSafeValue >= 2400 && credits >= cashThreshold) {
                    const soviet = isSovietCountry(player.country?.name);
                    if (!soviet) {
                        const hasBattleLab =
                            game.getVisibleUnits(player.name, "self", (r) => r.name === "GATECH").length > 0;
                        if (!hasBattleLab && harvesters >= 4) return 22;
                        return 42;
                    }
                    return 46;
                }
            }
        }
    }

    if (refineries !== 2 || tick < 8400) return undefined;
    if (committed) return 48;
    if (factories >= 2 && harvesters >= 4 && armor >= 5 && credits >= 1200) {
        return 48;
    }
    return undefined;
}

/**
 * Proportional Tank-to-Dog Cap (`动态坦狗比例 ~3:1 + 反步兵增配`):
 * Replaces the old fixed `>= 2` cap (which left 12+ tanks with only 1 field dog after ConYard sentinel!).
 * Scales total dogs from `2` (early) up to `6` (`1` ConYard sentinel + `1` dog per ~3 tanks, +1 vs infantry-heavy foes),
 * while gating extra dogs (`>= 3`) behind `$1,400` liquidity unless enemy infantry >= 4!
 */
export function shouldCapMidGameDogs(game: GameApi, playerName: string, dogName: string): boolean {
    if (game.getCurrentTick() < 3600) return false;
    const playerData = game.getPlayerData(playerName);
    const s = readStrategicSituation(game, playerData);
    const ownedDogs = s.own[dogName] ?? 0;
    const core = countCoreTanks(s);
    const infBonus = s.enemy.infantry >= 4 ? 1 : 0;
    let dynamicCap = Math.max(2, Math.min(6, 2 + Math.floor(core / 3) + infBonus));
    if (game.getPlayers && s.enemy.infantry < 4 && !(sp(game, playerName, "assault.dogHunt") > 0)) {
        const hostiles = game
            .getPlayers()
            .filter((n) => n !== playerName && !game.areAlliedPlayers(playerName, n) && game.getPlayerData(n).isCombatant);
        const allHostilesSoviet = hostiles.length > 0 && hostiles.every((n) => isSovietCountry(game.getPlayerData(n).country?.name));
        if (allHostilesSoviet) {
            dynamicCap = Math.min(3, dynamicCap);
        }
    }
    if (ownedDogs >= dynamicCap) return true;
    // Preserve steady-state cash reserve (~$1,500+) before spending on 3rd..6th escort dogs unless enemy spams infantry!
    if (ownedDogs >= 2 && s.enemy.infantry < 4 && playerData.credits < 1450) return true;
    return false;
}

/**
 * Only bypass defense cash reserve for a Soviet sentry (`NALASR`) when a spider threatens home/miners locally
 * or an owned refinery/harvester is already infested, instead of reacting to mid-map drone sightings.
 */
export function shouldBypassReserveForSovietSpiderSentry(
    game: GameApi,
    player: PlayerData,
    count: number,
    refineries: number,
    credits: number,
): boolean {
    if (!isSovietCountry(player.country?.name)) return false;
    if (count >= sp(game, player.name, "economy.defenseMaxCount")) return false;
    if (refineries < 2 && credits < 650) return false;

    const ecoUnits = game
        .getVisibleUnits(player.name, "self", (r) => r.refinery || r.harvester)
        .map((id) => (game.getUnitData?.(id) ?? game.getGameObjectData?.(id)) as UnitData)
        .filter((u): u is UnitData => !!u);
    if (ecoUnits.some((u) => u.hasActiveParasite === true)) return true;

    const enemySpiders = game
        .getVisibleUnits(player.name, "enemy", (r) => r.name === "DRON" || r.name === "TERROR")
        .map((id) => (game.getUnitData?.(id) ?? game.getGameObjectData?.(id)) as UnitData)
        .filter((u): u is UnitData => !!u?.tile);
    if (enemySpiders.length === 0) return false;

    const start = player.startLocation;
    return enemySpiders.some(
        (spider) =>
            (!!start && (spider.tile.rx - start.x) ** 2 + (spider.tile.ry - start.y) ** 2 <= 42 * 42) ||
            ecoUnits.some((u) => !!u.tile && (spider.tile.rx - u.tile.rx) ** 2 + (spider.tile.ry - u.tile.ry) ** 2 <= 34 * 34),
    );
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
    committed = false,
): { name: string; priority: number } | undefined {
    if (isSovietCountry(playerData.country?.name)) return undefined;
    if (!availableInfantry.some((r) => r.name === "JUMPJET")) return undefined;

    const s = readStrategicSituation(game, playerData);
    if (isConfirmedPassiveOpponent(game, playerData)) return undefined;
    const basicTanks = (s.own.MTNK ?? 0) + (s.own.SREF ?? 0) + (s.own.MGTK ?? 0);
    const enemyFlak = game.getVisibleUnits(
        playerData.name,
        "enemy",
        (r) => r.name === "HTK" || r.name === "FLAKT" || r.name === "NAFLAK" || r.name === "FV" || r.name === "NASAM",
    ).length;
    if (enemyFlak >= 4) return undefined;

    const maxRocketeers = s.credits >= 2800 ? 6 : 4;
    const cap = Math.max(2, Math.min(maxRocketeers, Math.floor(basicTanks * 0.45)));
    if (committed && (s.own.JUMPJET ?? 0) < cap) {
        return { name: "JUMPJET", priority: 70 };
    }
    if (s.harvesters < 3 || basicTanks < 4 || s.credits < 1650) return undefined;

    if ((s.own.JUMPJET ?? 0) < cap) {
        return { name: "JUMPJET", priority: s.credits >= 2800 ? 72 : 68 };
    }
    return undefined;
}

export function getTechHeavyVehicleRequest(
    game: GameApi,
    playerData: PlayerData,
    availableVehicles: TechnoRules[],
    activeVehicleName?: string,
): { name: string; priority: number } | undefined {
    const s = readStrategicSituation(game, playerData);
    if (s.harvesters < 2) return undefined;
    if (isConfirmedPassiveOpponent(game, playerData)) return undefined;
    const basicTanks = (s.own.MTNK ?? 0) + (s.own.HTNK ?? 0);
    const ownedMirages = s.own.MGTK ?? 0;
    const ownedPrisms = s.own.SREF ?? 0;

    if (activeVehicleName && ["MGTK", "SREF", "HTK", "APOC"].includes(activeVehicleName)) {
        const capCheck =
            activeVehicleName === "MGTK"
                ? ownedMirages < 4
                : activeVehicleName === "SREF"
                  ? ownedPrisms < 8
                  : activeVehicleName === "HTK"
                    ? (s.own.HTK ?? 0) < 4
                    : (s.own.APOC ?? 0) < 4;
        if (capCheck) {
            return { name: activeVehicleName, priority: 82 };
        }
    }

    if (s.harvesters < 3 && s.credits < 1400) return undefined;
    if (basicTanks < 4 && s.credits < 1600) return undefined;

    const availSet = new Set(availableVehicles.map((v) => v.name));
    const rememberedBuildings = game.getPlayers ? getKnownEnemyBuildings(game, playerData.name) : [];
    const doc = game.getPlayers ? evaluateOpponentDoctrine(game, playerData.name) : undefined;
    const hasHeavyEnemyTowers =
        doc?.doctrine === "siege_tech_vs_turtle" ||
        s.enemy.defences >= 2 ||
        rememberedBuildings.some((b) => ["GTGCAN", "TESLA", "ATESLA"].includes(b.name)) ||
        rememberedBuildings.filter((b) => b.isArmedDefense).length >= 2;

    const lateWar = game.getCurrentTick() >= 12000 && s.harvesters >= 4;
    const richDrain = s.credits >= 2800;
    const mirageCap = richDrain || lateWar ? 4 : 3;
    const prismCap = richDrain ? 8 : lateWar ? 7 : hasHeavyEnemyTowers ? 6 : 4;

    if (!isSovietCountry(playerData.country?.name)) {
        if (hasHeavyEnemyTowers) {
            if (availSet.has("MGTK") && ownedMirages < 2 && s.enemy.vehicles >= 3 && basicTanks >= 3) {
                return { name: "MGTK", priority: 83 };
            }
            if (availSet.has("SREF") && ownedPrisms < prismCap) {
                return { name: "SREF", priority: 84 };
            }
            if (availSet.has("MGTK") && ownedMirages < mirageCap && basicTanks >= 4) {
                return { name: "MGTK", priority: 78 };
            }
        } else {
            const firstMirageTarget = s.enemy.vehicles >= 2 ? 3 : 2;
            if (availSet.has("MGTK") && ownedMirages < Math.min(mirageCap, firstMirageTarget) && basicTanks >= 3) {
                return { name: "MGTK", priority: 82 };
            }
            if (availSet.has("SREF") && ownedPrisms < prismCap && (ownedMirages >= 2 || !availSet.has("MGTK"))) {
                return { name: "SREF", priority: 78 };
            }
            if (availSet.has("MGTK") && ownedMirages < mirageCap && basicTanks >= 4) {
                return { name: "MGTK", priority: 76 };
            }
        }
    }

    if (isSovietCountry(playerData.country?.name)) {
        const tick = game.getCurrentTick();
        const rememberedAir = game.getPlayers
            ? [...updateEnemyIntel(game, playerData.name).mobileUnits.values()].some(
                  (m) => tick - m.lastSeenTick <= 1200 && ["JUMPJET", "ZEP", "ORCA", "BEAG", "SHAD"].includes(m.name),
              )
            : false;
        const enemyAirObserved = s.enemy.aircraft > 0 || rememberedAir;
        if (
            enemyAirObserved &&
            availSet.has("HTK") &&
            basicTanks >= 7 &&
            s.credits >= 2100 &&
            (s.own.HTK ?? 0) < Math.min(3, Math.floor(basicTanks / 5))
        ) {
            return { name: "HTK", priority: 74 };
        }
        if (s.credits >= 2900 && basicTanks >= 10 && availSet.has("APOC") && (s.own.APOC ?? 0) < 3) {
            return { name: "APOC", priority: 68 };
        }
    }
    return undefined;
}

export function manageSmartBuildingRepairs(
    game: GameApi,
    playerData: PlayerData,
    productionApi: { getQueueData(q: QueueType): { status: QueueStatus; items: any[] } },
    actionsApi: { toggleRepairWrench(id: number): void },
): void {
    if (playerData.credits <= 0) return;
    const vehQ = productionApi.getQueueData(QueueType.Vehicles);
    const tightCombatCash =
        playerData.credits < 280 &&
        (vehQ.status === QueueStatus.Active || vehQ.status === QueueStatus.OnHold);

    const repairableIds = game.getVisibleUnits(playerData.name, "self", (r) => r.repairable);
    for (const unitId of repairableIds) {
        const unit = game.getUnitData(unitId);
        if (!unit || !unit.hitPoints || !unit.maxHitPoints || unit.hasWrenchRepair) continue;
        if (unit.hitPoints >= unit.maxHitPoints) continue;

        const isPowerPlant = (unit.rules?.power ?? 0) > 0;
        const isCoreSurvival =
            isPowerPlant ||
            Boolean(unit.rules?.constructionYard || unit.rules?.weaponsFactory || unit.rules?.refinery) ||
            ["GTGCAN", "TESLA", "ATESLA"].includes(unit.name);
        if (tightCombatCash && !isCoreSurvival) continue;
        actionsApi.toggleRepairWrench(unitId);
    }
}

const CASH_BAND_UNITS = new Map<QueueType, { names: Set<string>; priorityCutoff: number }>([
    [QueueType.Vehicles, { names: new Set(["HTNK", "MTNK", "SREF", "MGTK", "APOC", "TTNK", "TNKD", "HTK"]), priorityCutoff: 85 }],
    [QueueType.Infantry, { names: new Set(["E1", "E2", "JUMPJET", "DOG", "ADOG"]), priorityCutoff: 80 }],
]);

/** Keep room for repairs and emergency purchases when a mature army has a decisive known lead. */
export function isOperatingCashBandActive(game: GameApi, playerData: PlayerData, availableCredits = playerData.credits): boolean {
    const tick = game.getCurrentTick();
    if (tick < 5400 || availableCredits >= 1850) return false;

    const s = readStrategicSituation(game, playerData);
    const refineries = (s.own.GAREFN ?? 0) + (s.own.NAREFN ?? 0);
    const factories = (s.own.GAWEAP ?? 0) + (s.own.NAWEAP ?? 0);
    if (refineries < 2 || factories < 2 || s.harvesters < 3) return false;

    const hasPlayers = Boolean(game.getPlayers);
    if (hasPlayers) {
        if ((s.harvesters >= 5 && factories >= 3) || s.harvesters >= 6 || isDecisiveAllOutWindow(game, playerData.name)) {
            return false;
        }
        const bandCeiling = s.harvesters >= 4 || isMirrorRaceBoost(game, playerData) ? 1150 : 1650;
        if (availableCredits >= bandCeiling) return false;
    }

    const start = playerData.startLocation;
    const underSiege =
        !!start &&
        game
            .getVisibleUnits(playerData.name, "enemy", (r) => r.isSelectableCombatant && !r.harvester)
            .some((id) => {
                const e = game.getUnitData?.(id);
                return !!e?.tile && (e.tile.rx - start.x) ** 2 + (e.tile.ry - start.y) ** 2 <= 28 * 28;
            });
    if (underSiege) return false;

    const core = countCoreTanks(s);
    if (!hasPlayers) {
        return core >= 7 && core >= s.enemy.vehicles + 2;
    }

    const docTanks = evaluateOpponentDoctrine(game, playerData.name).enemyTankCount;
    const intel = updateEnemyIntel(game, playerData.name);
    const recentMemTanks = [...intel.mobileUnits.values()].filter(
        (m) => tick - m.lastSeenTick <= 600 && ["HTNK", "MTNK", "APOC", "SREF", "MGTK", "TTNK", "TNKD"].includes(m.name),
    ).length;
    const knownEnemyVehicles = Math.max(s.enemy.vehicles, docTanks, recentMemTanks);
    return core >= 8 && core >= knownEnemyVehicles + 3;
}

export function isCashBandDiscretionaryOrder(queue: QueueType, name: string, priority: number): boolean {
    const band = CASH_BAND_UNITS.get(queue);
    return !!band && priority < band.priorityCutoff && band.names.has(name);
}

export function applyOperatingCashBandToRequests(
    game: GameApi,
    playerData: PlayerData,
    productionApi: { getQueueData(q: QueueType): { status: QueueStatus; items: any[] } },
    requests: Map<string, { priority: number; specificLocation: any }>,
): void {
    if (!isOperatingCashBandActive(game, playerData)) return;
    for (const [queue, band] of CASH_BAND_UNITS) {
        if (productionApi.getQueueData(queue).status !== QueueStatus.Idle) continue;
        for (const name of band.names) {
            const req = requests.get(name);
            if (req && req.priority < band.priorityCutoff) requests.delete(name);
        }
    }
}

export function shouldHoldBootstrapTankForDevelopment(
    game: GameApi,
    playerData: PlayerData,
    intent: string,
    hasHomeThreat: boolean,
    incomePerTick: number,
    structuresIdle: boolean,
    development: string | undefined,
    tankCost: number | undefined,
): boolean {
    const tick = game.getCurrentTick();
    if ((intent !== "develop" && intent !== "press") || hasHomeThreat || playerData.power?.isLowPower || incomePerTick <= 0) {
        return false;
    }
    const s = readStrategicSituation(game, playerData);
    const refineries = (s.own.GAREFN ?? 0) + (s.own.NAREFN ?? 0);
    if (intent === "press" && refineries >= 2) {
        return false;
    }
    const factories = (s.own.GAWEAP ?? 0) + (s.own.NAWEAP ?? 0);
    const core = countCoreTanks(s);

    // French Grand Cannon (`GTGCAN`) Bootstrap: once Airforce Command (`GAAIRC`) is ready and 4+ Grizzlies screen home,
    // save cash so `GAPOWR #2` + `GTGCAN #1` (15-tile range) come online before Soviet's mid-game Rhino push!
    if (
        playerData.country?.name === "French" &&
        tick >= 5800 &&
        factories >= 1 &&
        refineries >= 2 &&
        (s.own.GAAIRC ?? 0) >= 1 &&
        (s.own.GTGCAN ?? 0) < 1 &&
        core >= 4 &&
        playerData.credits < 2750
    ) {
        return true;
    }

    if (tick < 5600 || !structuresIdle) return false;
    const hasRadar = (s.own.GAAIRC ?? 0) + (s.own.AMRADR ?? 0) + (s.own.NARADR ?? 0) > 0;
    const hasLab = (s.own.GATECH ?? 0) + (s.own.NATECH ?? 0) > 0;
    const factoryBottleneckedWithRichEco =
        factories === 1 && refineries >= 2 && s.harvesters >= 4 && core >= 5 && playerData.credits >= 1700;
    const missingSecondRefineryAfterRush =
        refineries === 1 && factories >= 1 && s.harvesters >= 1 && core >= 4 && core >= (s.enemy.vehicles ?? 0) + 1;
    const earlyThirdMinerSafeLead =
        s.harvesters === 2 && refineries >= 2 && factories >= 1 && core >= 5 && core >= (s.enemy.vehicles ?? 0) + 2;
    if (!factoryBottleneckedWithRichEco && !missingSecondRefineryAfterRush && !earlyThirdMinerSafeLead) {
        if (tick < 7200 || factories < 1 || refineries < 2 || core < 6 || core < (s.enemy.vehicles ?? 0) + 2) return false;
    }

    const needsScaling =
        refineries < 2 ||
        s.harvesters < 3 ||
        (factories === 1 && s.harvesters < 5) ||
        (!hasRadar && s.harvesters >= 3 && core >= 6) ||
        (!hasLab && s.harvesters >= 3 && core >= 6 && development === "tech");
    if (!needsScaling) return false;

    return playerData.credits < 2050 + (tankCost ?? 700);
}

/**
 * Unblocks `ResourceCollectionBuilding.getMaxCount` (`which returned -100 at 2 refs / 2 miners or 3 refs / 4 miners!`)
 * and guarantees post-rush 2nd Refinery recovery even when home ore was temporarily mined dry!
 */
export function injectBrutalRefineryBoomRequest(
    game: GameApi,
    playerData: PlayerData,
    productionApi: {
        getAvailableObjects(q: QueueType): TechnoRules[];
        getQueueData(q: QueueType): { status: QueueStatus; items: any[] };
    },
    requests: Map<string, { priority: number; specificLocation: Vector2 | null }>,
): void {
    const tick = game.getCurrentTick();
    if (!game.getPlayers || tick < 7200) return;
    const relocatedConYardNeedsRef = hasUnservedExpansionAtConYard(game, playerData);
    const s = readStrategicSituation(game, playerData);
    const refineries = (s.own.GAREFN ?? 0) + (s.own.NAREFN ?? 0);
    const factories = (s.own.GAWEAP ?? 0) + (s.own.NAWEAP ?? 0);
    if (factories < 1) return;

    const earlySecondWfWindow =
        tick >= 9300 &&
        factories === 1 &&
        refineries >= 2 &&
        ((s.harvesters >= 4 && s.credits >= 2000) || (s.harvesters >= 5 && s.credits >= 1650));
    const allowWfPromotion = tick >= 10800 || earlySecondWfWindow;
    const allowRefInjection = tick >= 10800 || relocatedConYardNeedsRef;
    if (!allowWfPromotion && !allowRefInjection) return;

    const availStructs = productionApi.getAvailableObjects(QueueType.Structures);
    const refRule = availStructs.find((r) => r.refinery);
    const structQ = productionApi.getQueueData(QueueType.Structures);
    const committed = refRule ? structQ.items.some((i: any) => i.rules?.name === refRule.name) : false;
    const core = countCoreTanks(s);

    // Promote 2nd-4th War Factory (`GAWEAP`/`NAWEAP`) ahead of 4th+ Refinery once mining throughput sustains multiple lines.
    const wfRule = availStructs.find((r) => r.weaponsFactory);
    if (allowWfPromotion && wfRule && refineries >= 2 && factories >= 1 && factories < 4 && core >= 4 && !playerData.power?.isLowPower) {
        const wfCommitted = structQ.items.some((i: any) => i.rules?.name === wfRule.name);
        const knownEnemyTanks = evaluateOpponentDoctrine(game, playerData.name).enemyTankCount;
        const upfrontFundedSecondWf =
            tick >= 9300 && factories === 1 && s.harvesters >= 4 && s.credits >= 2100 && core >= 5;
        const overflowSecondWf =
            tick >= 10800 && factories === 1 && s.harvesters >= 5 && s.credits >= 1300 && core >= 4;
        const parityOk =
            core >= Math.max(s.enemy.vehicles, knownEnemyTanks) ||
            upfrontFundedSecondWf ||
            overflowSecondWf;
        const wantSecondWf =
            factories === 1 &&
            parityOk &&
            (tick >= 10800
                ? s.harvesters >= 4 || (s.harvesters >= 3 && s.credits >= 1650)
                : core >= 5 && ((s.harvesters >= 4 && s.credits >= 2000) || (s.harvesters >= 5 && s.credits >= 1650)));
        const wantExtraWf =
            tick >= 10800 &&
            ((factories === 2 && (s.harvesters >= 6 || (s.harvesters >= 5 && s.credits >= 1500))) ||
                (factories === 3 && s.harvesters >= 7));
        if (wantSecondWf || wantExtraWf || wfCommitted) {
            const wfPrio = factories === 1 ? 68 : factories === 2 ? 58 : 54;
            if (wfPrio > (requests.get(wfRule.name)?.priority ?? 0)) {
                const wfLoc =
                    requests.get(wfRule.name)?.specificLocation ??
                    (() => {
                        const fb = playerData.startLocation
                            ? getDefaultPlacementLocation(game, playerData, playerData.startLocation, wfRule, false, 2) ??
                              getDefaultPlacementLocation(game, playerData, playerData.startLocation, wfRule, false, 1)
                            : undefined;
                        return fb ? new Vector2(fb.rx, fb.ry) : null;
                    })();
                if (wfLoc) requests.set(wfRule.name, { priority: wfPrio, specificLocation: wfLoc });
            }
        }
    }

    if (!allowRefInjection || !refRule) return;

    let desiredPrio: number | undefined;
    if (refineries === 1) {
        const start = playerData.startLocation;
        const vehIntruders =
            start &&
            game
                .getVisibleUnits(playerData.name, "enemy", (r) => r.type === ObjectType.Vehicle && r.isSelectableCombatant && !r.harvester)
                .filter((id) => {
                    const u = game.getUnitData?.(id);
                    return !!u?.tile && (u.tile.rx - start.x) ** 2 + (u.tile.ry - start.y) ** 2 <= 22 * 22;
                }).length;
        if (!vehIntruders || vehIntruders < 2 || committed) {
            desiredPrio = 88;
        }
    } else if (refineries >= 2 && refineries < 5) {
        desiredPrio = getBrutalThirdRefineryBoost(game, refineries, factories, s.harvesters, core, s.credits, committed, playerData);
    }

    if (!desiredPrio || desiredPrio <= (requests.get(refRule.name)?.priority ?? 0)) return;

    const existingLoc = requests.get(refRule.name)?.specificLocation ?? null;
    let loc = existingLoc;
    if (!loc) {
        const stretch = getBrutalRefineryPlacement(game, playerData, refRule);
        const fallback =
            stretch ??
            (playerData.startLocation ? getDefaultPlacementLocation(game, playerData, playerData.startLocation, refRule, false, 2) : undefined) ??
            (playerData.startLocation ? getDefaultPlacementLocation(game, playerData, playerData.startLocation, refRule, false, 1) : undefined);
        if (!fallback) return;
        loc = new Vector2(fallback.rx, fallback.ry);
    }
    requests.set(refRule.name, { priority: desiredPrio, specificLocation: loc });
}

/**
 * Surplus-Driven `QueueType.Structures` Streamer + War-Factory-First Trickle Governor:
 * - Breaks `e39d77b` `admitCampaignProduction`'s `$2,700-$2,900` lump-sum wall so ConYard streams
 *   Refinery-Sell Harvester Booming (`3rd..10th` miners) and 2nd-4th War Factories!
 */
export function applySurplusStructureStreamAndGovernor(
    game: GameApi,
    playerData: PlayerData,
    production: {
        getAvailableObjects(q: QueueType): TechnoRules[];
        getQueueData(q: QueueType): { status: QueueStatus; items: any[] };
    },
    campaign: { intent: string; homeThreat?: any },
    queueStates: readonly { queue: QueueType; topItem?: { unit: TechnoRules; priority: number } }[],
    requests: ReadonlyMap<string, { priority: number; specificLocation: any }>,
    orders: Map<QueueType, { snapshot: any; decision?: { unit: TechnoRules; priority: number }; admitted: boolean; holdForFunding?: boolean }>,
    admitted: Set<QueueType>,
    findPlacement: (rule: TechnoRules) => { rx: number; ry: number } | undefined,
): void {
    if (!game.getPlayers) return;
    const structOrder = orders.get(QueueType.Structures);
    const vehOrder = orders.get(QueueType.Vehicles);
    if (!structOrder || !vehOrder) return;

    const tick = game.getCurrentTick();
    const holding = campaign.intent === "defend" || campaign.intent === "recover";
    const s = readStrategicSituation(game, playerData);
    const refineries = (s.own.GAREFN ?? 0) + (s.own.NAREFN ?? 0);
    const factories = (s.own.GAWEAP ?? 0) + (s.own.NAWEAP ?? 0);
    const core = countCoreTanks(s);
    const vehActive = vehOrder.snapshot.status === QueueStatus.Active;
    const structStatus = structOrder.snapshot.status;
    const structItem = structOrder.snapshot.items[0];
    const structHead = structItem?.rules as TechnoRules | undefined;
    const structProgress = Number(structItem?.progress ?? 0);

    const isSoviet = isSovietCountry(playerData.country?.name);

    const extraFactoryOnFiveMiners = Boolean(structHead?.weaponsFactory && factories >= 2 && s.harvesters <= 5);

    // 1. War-Factory-First True-Surplus Governor (`中后期 >=10800t 严守真余钱再滚矿场/重工；早中期不打断标准双牛开局与首座雷达/2重工节奏!`):
    if (tick >= 10800 && structStatus === QueueStatus.Active && structHead) {
        const nearlyDoneRefinery = Boolean(structHead.refinery && structProgress >= 0.8);
        const nearlyDoneFactory = Boolean(structHead.weaponsFactory && structProgress >= 0.85);
        const vitalSecondFactory = Boolean(structHead.weaponsFactory && factories === 1 && s.harvesters >= 4);
        const optionalDepot =
            (structHead.name === "GADEPT" || structHead.name === "NADEPT") &&
            !hasActiveParasiteEmergency(game, playerData.name);
        const isOptionalScaling =
            !nearlyDoneRefinery &&
            !nearlyDoneFactory &&
            !vitalSecondFactory &&
            ((structHead.refinery && refineries >= 2) ||
                (structHead.weaponsFactory && factories >= 1) ||
                optionalDepot ||
                ["AMRADR", "GAAIRC", "NARADR", "GATECH", "NATECH", "GAOREP"].includes(structHead.name));
        const pauseFloor =
            factories === 1 && s.harvesters <= 3
                ? 520
                : extraFactoryOnFiveMiners
                  ? 420
                  : factories >= 2 && s.harvesters <= 4
                    ? 320
                    : 0;
        if (isOptionalScaling && pauseFloor > 0 && vehActive && playerData.credits < pauseFloor) {
            structOrder.holdForFunding = true;
            admitted.delete(QueueType.Structures);
            return;
        }
    }

    const fundedSecondFactoryOnHold =
        structStatus === QueueStatus.OnHold &&
        Boolean(structHead?.weaponsFactory) &&
        factories === 1 &&
        s.harvesters >= 4 &&
        !playerData.power?.isLowPower &&
        (playerData.credits >= 900 || (structProgress >= 0.45 && playerData.credits >= 600));

    if (
        (tick >= 10800 || fundedSecondFactoryOnHold) &&
        structStatus === QueueStatus.OnHold &&
        structHead &&
        (!holding || fundedSecondFactoryOnHold) &&
        !playerData.power?.isLowPower
    ) {
        const nearlyDoneBuilding = structProgress >= 0.75;
        const resumeFloor =
            factories === 1 && s.harvesters <= 3
                ? 760
                : extraFactoryOnFiveMiners
                  ? 720
                  : 480;
        const minerBypass = extraFactoryOnFiveMiners ? s.harvesters >= 6 : s.harvesters >= 5;
        const canResume =
            fundedSecondFactoryOnHold ||
            nearlyDoneBuilding ||
            playerData.credits >= resumeFloor ||
            !vehActive ||
            minerBypass;
        if (canResume) {
            structOrder.holdForFunding = false;
            structOrder.decision = {
                unit: structHead,
                priority: Math.max(35, requests.get(structHead.name)?.priority ?? 35),
            };
            admitted.add(QueueType.Structures);
        }
        return;
    }

    // 1B. Surplus-Driven `QueueType.Armory` Superweapon Stream (`铁幕 NAIRON / 超时空 GACHRO` + 自动预补核电/电站防断电!):
    const armoryOrder = orders.get(QueueType.Armory);
    if (armoryOrder && !holding && !campaign.homeThreat && !playerData.power?.isLowPower && factories >= 1 && refineries >= 2) {
        const armoryStatus = armoryOrder.snapshot.status;
        const armoryHead = armoryOrder.snapshot.items[0]?.rules as TechnoRules | undefined;
        if (armoryStatus === QueueStatus.Active && armoryHead && (armoryHead.name === "NAIRON" || armoryHead.name === "GACHRO")) {
            if (vehActive && playerData.credits < 450 && s.harvesters <= 4) {
                armoryOrder.holdForFunding = true;
                admitted.delete(QueueType.Armory);
            }
        } else if (armoryStatus === QueueStatus.OnHold && armoryHead && (armoryHead.name === "NAIRON" || armoryHead.name === "GACHRO")) {
            if (playerData.credits >= 700 || !vehActive || s.harvesters >= 5) {
                armoryOrder.holdForFunding = false;
                armoryOrder.decision = { unit: armoryHead, priority: 64 };
                admitted.add(QueueType.Armory);
            }
        } else if (armoryStatus === QueueStatus.Idle && !admitted.has(QueueType.Armory)) {
            const rawArmoryTop = queueStates.find((qs) => qs.queue === QueueType.Armory)?.topItem;
            // Prism tower line for allied-vs-Soviet armor floods (`敌多一台, 光棱来兜`):
            // streams through the armory surplus gates, same discipline as the superweapons.
            const ateslaStreamable = !isSoviet && !isMirrorRaceBoost(game, playerData) && !!rawArmoryTop && rawArmoryTop.unit.name === "ATESLA" &&
                ((s.own.AMRADR ?? 0) + (s.own.GAAIRC ?? 0) + (s.own.GASPYSAT ?? 0)) > 0 &&
                evaluateOpponentDoctrine(game, playerData.name).enemyTankCount >= core + 1;
            if (
                rawArmoryTop &&
                (rawArmoryTop.unit.name === "NAIRON" || rawArmoryTop.unit.name === "GACHRO" || ateslaStreamable) &&
                rawArmoryTop.priority >= 48 &&
                s.harvesters >= 3 &&
                core >= 5 &&
                playerData.credits >= 1250
            ) {
                const pwr = playerData.power;
                const spareNow = (pwr?.total ?? 0) - (pwr?.drain ?? 0);
                const swDrain = Math.max(0, -(rawArmoryTop.unit.power ?? -200));
                if (pwr && pwr.total > 0 && spareNow < swDrain) {
                    // Pre-build Nuclear Reactor (`NANRCT`, +1000 power) or Power Plant in `Structures` first so Iron Curtain never blacks out!
                    if (structStatus === QueueStatus.Idle && !admitted.has(QueueType.Structures)) {
                        const availS = production.getAvailableObjects(QueueType.Structures);
                        const bestPlant =
                            availS.find((p) => p.name === "NANRCT" && (s.own.NANRCT ?? 0) === 0 && !!findPlacement(p)) ??
                            availS.find((p) => isDemandManagedPowerPlant(p) && !!findPlacement(p));
                        if (bestPlant) {
                            structOrder.decision = { unit: bestPlant, priority: 68 };
                            admitted.add(QueueType.Structures);
                            return;
                        }
                    }
                } else if (findPlacement(rawArmoryTop.unit)) {
                    armoryOrder.decision = rawArmoryTop;
                    admitted.add(QueueType.Armory);
                }
            }
        }
    }

    // 2. Surplus-Driven Stream-Start when `QueueType.Structures` is Idle (`>= 10800t` 中后期滚雪球 + 高盈余期提前入列 2 重工):
    const relocatedConYardNeedsRef =
        tick >= 7200 && hasUnservedExpansionAtConYard(game, playerData);
    const earlyWfStreamReady =
        tick >= 9300 &&
        factories === 1 &&
        refineries >= 2 &&
        ((s.harvesters >= 4 && playerData.credits >= 2000) || (s.harvesters >= 5 && playerData.credits >= 1650));
    if (tick < 10800 && !relocatedConYardNeedsRef && !earlyWfStreamReady) return;
    if (structStatus !== QueueStatus.Idle || admitted.has(QueueType.Structures)) return;
    if (holding || campaign.homeThreat || playerData.power?.isLowPower || factories < 1) return;

    const rawTop = queueStates.find((qs) => qs.queue === QueueType.Structures)?.topItem;
    if (!rawTop || rawTop.priority < 18) return;

    const candidate = rawTop.unit;
    if (tick < 10800) {
        const allowEarlyRef = relocatedConYardNeedsRef && Boolean(candidate.refinery);
        const allowEarlyWf = earlyWfStreamReady && Boolean(candidate.weaponsFactory);
        if (!allowEarlyRef && !allowEarlyWf) return;
    }

    const visEnemyTanks = game.getVisibleUnits(
        playerData.name,
        "enemy",
        (r) => r.type === ObjectType.Vehicle && r.isSelectableCombatant && !r.harvester,
    ).length;

    let allowStream = false;
    if (candidate.refinery && refineries === 1) {
        allowStream = playerData.credits >= 420;
    } else if (candidate.refinery && refineries >= 2 && refineries < 5) {
        const { totalSafeValue, targetMiners } = computeVisibleSafeResourcePool(game, playerData);
        const waitForSecondFactory =
            !relocatedConYardNeedsRef && factories === 1 && s.harvesters >= 4 && playerData.credits < 3600;
        const minCredits = relocatedConYardNeedsRef
            ? 450
            : refineries === 2
              ? 780
              : factories === 2 && s.harvesters < 6
                ? 650
                : factories >= 2
                  ? 720
                  : 1000;
        allowStream =
            !waitForSecondFactory &&
            (relocatedConYardNeedsRef || s.harvesters < targetMiners) &&
            totalSafeValue >= 1800 &&
            core >= (relocatedConYardNeedsRef ? 4 : 5) &&
            core >= visEnemyTanks &&
            playerData.credits >= minCredits;
    } else if (candidate.weaponsFactory && factories >= 1 && factories < 5) {
        const knownEnemyTanks = evaluateOpponentDoctrine(game, playerData.name).enemyTankCount;
        const upfrontFundedSecondWf =
            tick >= 9300 && factories === 1 && s.harvesters >= 4 && playerData.credits >= 2100 && core >= 5;
        const overflowSecondWf =
            tick >= 10800 && factories === 1 && s.harvesters >= 5 && playerData.credits >= 1300 && core >= 4;
        const parityOk =
            (factories === 2 && s.harvesters <= 5
                ? core >= visEnemyTanks || playerData.credits >= 2000
                : factories >= 2) ||
            core >= Math.max(visEnemyTanks, knownEnemyTanks) ||
            upfrontFundedSecondWf ||
            overflowSecondWf;
        const allowByMiners =
            factories === 1
                ? tick >= 10800
                    ? s.harvesters >= 4 || (s.harvesters >= 3 && playerData.credits >= 1650)
                    : (s.harvesters >= 4 && playerData.credits >= 2000) || (s.harvesters >= 5 && playerData.credits >= 1650)
                : factories === 2
                  ? s.harvesters >= 5
                  : s.harvesters >= 7;
        const minCash =
            factories === 1
                ? tick < 10800
                    ? s.harvesters >= 5
                        ? 1650
                        : 2000
                    : 850
                : factories === 2
                  ? s.harvesters >= 6
                      ? 1150
                      : 1500
                  : 1250;
        const minCore = overflowSecondWf ? 4 : 5;
        allowStream = refineries >= 2 && parityOk && allowByMiners && core >= minCore && playerData.credits >= minCash;
    } else if (candidate.name === "GADEPT" || candidate.name === "NADEPT") {
        const parasiteEmergency = hasActiveParasiteEmergency(game, playerData.name);
        allowStream = parasiteEmergency
            ? refineries >= 2 && factories >= 1 && playerData.credits >= 650
            : tick >= 12000 && refineries >= 2 && factories >= 2 && s.harvesters >= 5 && core >= 7 && playerData.credits >= 1500;
    } else if (["AMRADR", "GAAIRC", "NARADR", "GATECH", "NATECH", "GAOREP"].includes(candidate.name)) {
        const isHeavyTech = candidate.name === "GATECH" || candidate.name === "NATECH" || candidate.name === "GAOREP";
        allowStream =
            refineries >= 2 &&
            s.harvesters >= 3 &&
            core >= 5 &&
            playerData.credits >= (isHeavyTech ? 950 : 750);
    }

    if (!allowStream) return;

    // Green-Power Pre-Check: if placing `candidate` would exceed spare power, stream a Power Plant FIRST!
    const power = playerData.power;
    const spare = (power?.total ?? 0) - (power?.drain ?? 0);
    const drainNeeded = Math.max(0, -(candidate.power ?? 0));
    if (power && power.total > 0 && drainNeeded > spare) {
        const plant = production
            .getAvailableObjects(QueueType.Structures)
            .find((p) => isDemandManagedPowerPlant(p) && (p.power ?? 0) >= drainNeeded - spare && !!findPlacement(p));
        if (plant) {
            structOrder.decision = { unit: plant, priority: Math.max(64, rawTop.priority) };
            admitted.add(QueueType.Structures);
            return;
        }
        return;
    }

    if (!findPlacement(candidate)) return;
    structOrder.decision = rawTop;
    admitted.add(QueueType.Structures);
}

/** Enemy main-tank lead at which the base digs in behind bunkers instead of matching armor. */
const BUNKER_LEAD_MARGIN = 1;
const BUNKER_MAX_COUNT = 3;
const BUNKER_MATCH_CAP = 6;
const BUNKER_COOLDOWN_TICKS = 270;
const BUNKER_CREDIT_FLOOR = 450;
const BUNKER_DOWN_PRIORITY = 100;
interface BunkerDownState {
    lastStartTick: number;
    totalBuilds: number;
    activeCommit: boolean;
}
const bunkerStateByGame = new WeakMap<GameApi, Map<string, BunkerDownState>>();

/**
 * Digging in behind bunkers instead of matching a bigger armor budget (`下低保后面`):
 * a known enemy tank lead plus an active invasion triggers up to `BUNKER_MAX_COUNT` defensive
 * structures on a cooldown and match cap, priced above armor so they actually land before the next tank.
 * The return value is the build priority when bunkering is due, or `undefined` when it isn't.
 */
export function getBunkerDownDefensePriority(game: GameApi, player: PlayerData, ownCoreTanks: number,
    currentDefenseCount: number, credits: number, currentTick: number, committed: boolean): number | undefined {
    let perGame = bunkerStateByGame.get(game);
    if (!perGame) {
        perGame = new Map();
        bunkerStateByGame.set(game, perGame);
    }
    let state = perGame.get(player.name);
    if (!state) {
        state = { lastStartTick: -Infinity, totalBuilds: 0, activeCommit: false };
        perGame.set(player.name, state);
    }
    if (currentTick < state.lastStartTick) {
        state.lastStartTick = -Infinity;
        state.totalBuilds = 0;
        state.activeCommit = false;
    }
    if (!committed) state.activeCommit = false;
    if (committed && state.activeCommit) return BUNKER_DOWN_PRIORITY;

    const enemyArmorKnown = evaluateOpponentDoctrine(game, player.name).enemyTankCount;
    if (enemyArmorKnown < ownCoreTanks + BUNKER_LEAD_MARGIN) return undefined;
    if (committed) {
        state.activeCommit = true;
        state.lastStartTick = currentTick;
        state.totalBuilds += 1;
        return BUNKER_DOWN_PRIORITY;
    }
    if (currentDefenseCount >= BUNKER_MAX_COUNT || state.totalBuilds >= BUNKER_MATCH_CAP) return 0;
    if (credits < BUNKER_CREDIT_FLOOR) return 0;
    if (currentTick - state.lastStartTick < BUNKER_COOLDOWN_TICKS) return 0;
    return BUNKER_DOWN_PRIORITY;
}
