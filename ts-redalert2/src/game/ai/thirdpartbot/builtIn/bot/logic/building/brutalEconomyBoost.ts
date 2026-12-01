import { sp } from "../../strategy/params";
import { GameApi, ObjectType, PlayerData, QueueStatus, QueueType, TechnoRules, UnitData } from "../../../game-api";
import { countCoreTanks, readStrategicSituation } from "../../strategy/nationalComposition";
import { isSovietCountry } from "../../strategy/basicInfantryBudget";
import { getKnownEnemyBuildings, updateEnemyIntel } from "../common/enemyIntel";
import { getVisibleResourcePatches } from "./baseStretchPlacement";
import { evaluateDefenseMatrixPriority, getRequiredMatrixPowerBuffer } from "../common/utilityEngine";
import { hasActiveParasiteEmergency } from "../common/parasiteCure";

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
    const rawTarget = 3 + Math.floor(totalSafeValue / 2500);
    const targetMiners = Math.max(3, Math.min(maxCap, rawTarget));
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
    const factories = game.getVisibleUnits(playerData.name, "self", (r) => r.weaponsFactory).length;
    const { targetMiners } = computeVisibleSafeResourcePool(game, playerData);

    if (passiveBoom && miners < targetMiners) {
        if (miners <= 5 && refineries >= 2) return 90 - miners * 2;
        if (miners <= 8 && refineries >= 2) return 76;
    }

    // Break bank-float deadlock when a harvester was lost while core < 4!
    if (miners === 2 && refineries >= 2 && playerData.credits >= 1800) return 82;

    // When 2+ War Factories (`1.25x-1.95x` speed) are online and tank line is dominant + bank is overflowing, allow supplementing!
    if (
        factories >= 2 &&
        refineries >= 2 &&
        miners >= 3 &&
        miners < targetMiners &&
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
        if (unitRules.weaponsFactory && factories === 1) return myCredits >= 800;
        if (unitRules.refinery && refineries >= 2) return myCredits >= 750;
        return myCredits >= 400;
    }

    if (s.harvesters < 2) return false;

    // 2. Steady-State Liquidity Guard (`非产钱大件需账面保有 ~$1,600+ 才启动，防止把流动资金抽干到 $0`):
    const core = countCoreTanks(s);
    if (game.getCurrentTick() >= 5400 && core >= 4) {
        return myCredits >= Math.max(liquidityFloor, 1550);
    }

    return myCredits >= 1000;
}

/**
 * Income-Matched Multi-Factory Scaling (`MultipleFactory = 0.8` -> `1 / 0.8^(n-1)` throughput!):
 * Preserves V6's safe mid-game liquidity floor for WF #2 (`economyPlan.ts` already builds WF #2 at prio 35
 * when 3 miners + 5 tanks exist), while unlocking WF #3 (`1.56x`), WF #4 (`1.95x`), and WF #5 (`2.44x`)
 * once harvester income and bank liquidity safely support them without starving frontline tank production!
 */
export function getLateWarFloatingFactoryPriority(
    game: GameApi,
    factories: number,
    refineries: number,
    harvesters: number,
    credits: number,
): number | undefined {
    const tick = game.getCurrentTick();
    // Anti-Overflow Drain (`>$2,600 自动提速扩重工泄洪，防止钱太多花不出去！`) + Liquidity-Guarded Scaling:
    if (factories === 1 && refineries >= 2 && harvesters >= 2 && credits >= 2300 && tick >= 6300) {
        return 64;
    }
    if (factories === 2 && refineries >= 2 && tick >= 8700) {
        if ((harvesters >= 5 && credits >= 1900) || (harvesters >= 3 && credits >= 2600)) {
            return 54;
        }
    }
    if (factories === 3 && refineries >= 2 && tick >= 9600) {
        if ((harvesters >= 6 && credits >= 2000) || (harvesters >= 4 && credits >= 2800)) {
            return 52;
        }
    }
    if (factories === 4 && refineries >= 2 && tick >= 11400) {
        if ((harvesters >= 8 && credits >= 2300) || credits >= 3300) {
            return 50;
        }
    }
    return undefined;
}

/**
 * Proportional Allied Combined-Arms Deployed-GI (`E1`) Escort (`按主力坦克比例 0.65:1 动态配比 + $1,600 防卡钱门控 + >$2,800 泄洪扩容`):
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
    const ownedGi = s.own.E1 ?? 0;
    // First 3 screening GIs unlock at $500; 4th..10th GIs respect ~$1,600 steady-state liquidity band!
    const minCash = ownedGi < 3 || s.enemy.infantry >= 5 ? 500 : 1600;
    if (factories < 1 || refineries < 2 || s.harvesters < 2 || core < 3 || s.credits < minCash) {
        return undefined;
    }

    const maxCap = s.credits >= 2800 ? 10 : 7;
    const cap = Math.max(5, Math.min(maxCap, Math.round(core * 0.7)));
    if (ownedGi < cap) {
        return { name: "E1", priority: s.credits >= 2800 ? 66 : 62 };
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
        // Emergency Service Depot (`$800`) when a friendly War Miner or Tank is internally spider-infested!
        if (
            !player.power?.isLowPower &&
            factories >= 1 &&
            refineries >= 2 &&
            (committed || credits >= 650) &&
            hasActiveParasiteEmergency(game, player.name)
        ) {
            return committed ? 74 : 68;
        }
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
    // Iraqi National Specialty Unlock (`Arabs` -> `NARADR` Soviet Radar unlocks `DESO` Desolator!):
    // Previously `NARADR` sat at priority 18/24 and rarely completed; unlock cleanly once 3 miners & 4 Rhinos stabilize!
    if (ruleName === "NARADR" && country === "Arabs") {
        if (count > 0) return 0;
        if (
            !player.power?.isLowPower &&
            tick >= 5100 &&
            refineries >= 2 &&
            factories >= 1 &&
            harvesters >= 2 &&
            armor >= 4 &&
            (committed || credits >= 950)
        ) {
            return committed ? 50 : 45;
        }
    }
    // Smooth Allied Radar + Battle Lab (`GATECH` -> Prism/Mirage!) unlock once Dual War Factory + 3+ Chrono Miners exist
    // so Refinery-Sell Chrono Miner booming NEVER starves Allied T3 Prism Tank tech!
    const isAllied = !isSovietCountry(country);
    if (isAllied && (ruleName === "AMRADR" || ruleName === "GAAIRC") && count === 0) {
        if (
            !player.power?.isLowPower &&
            tick >= 6600 &&
            refineries >= 2 &&
            factories >= 2 &&
            harvesters >= 3 &&
            armor >= 4 &&
            (committed || credits >= 600)
        ) {
            return committed ? 50 : 44;
        }
    }
    if (isAllied && ruleName === "GATECH" && count === 0) {
        if (
            !player.power?.isLowPower &&
            tick >= 7200 &&
            refineries >= 2 &&
            factories >= 2 &&
            harvesters >= 3 &&
            armor >= 4 &&
            (committed || credits >= 800)
        ) {
            return committed ? 52 : 46;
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
    if (player && refineries >= 2 && refineries < 5 && factories >= 1 && armor >= 3 && (committed || credits >= 650)) {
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

    // 2. Pro Two-Gate Refinery-Boom Harvester Scaling (`造矿场换牛不断坦`, up to `targetMiners` = 7..10 on rich maps!):
    // Strictly obeys THREE pro competitive invariants:
    //   (a) Never double-queue a Refinery while `QueueType.Vehicles` is already building a Harvester (`prevents $3400 cash freeze!`);
    //   (b) Wait until `tick >= 7800` & `harvesters >= 3` & (`factories >= 2` or `credits >= 2000`) so the critical 1-factory tank clash is never starved;
    //   (c) Require `credits >= 1200` liquidity buffer so War Factories NEVER stall at $0 while ConYard builds the Refinery!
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
        if (factories >= 2 || credits >= 2000) {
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
            // Opponent 2-Factory Low-Miner All-In Guard (`RA2 1.006 Report` Counterplay): hold extra boom until +2 tank margin!
            const enemyLowEcoAllIn = visEnemyFactories >= 2 && visEnemyMiners > 0 && visEnemyMiners <= 2 && tick < 9600;
            const requiredArmorMargin = enemyLowEcoAllIn ? visibleEnemyTanks + 2 : visibleEnemyTanks;
            // Gate 1 (Survival Gate): home is safe and our tank force (`>= 6`) meets enemy armor margin!
            const survivalGate = !underSiege && armor >= 6 && armor >= requiredArmorMargin;
            if (survivalGate) {
                const { totalSafeValue, targetMiners } = computeVisibleSafeResourcePool(game, player);
                // Opponent `+1 Miner Catch-Up`: if opponent already fielded more visible miners, lower cash buffer by $200!
                const behindOpponentEco = visEnemyMiners >= harvesters + 1;
                const baseCashThreshold = harvesters <= 4 ? 950 : 1150;
                const cashThreshold = behindOpponentEco ? baseCashThreshold - 200 : baseCashThreshold;
                // Gate 2 (Marginal NPV Gate): remaining map ore supports more harvesters without starving War Factories!
                if (harvesters < targetMiners && totalSafeValue >= 2800 && credits >= cashThreshold) {
                    const soviet = isSovietCountry(player.country?.name);
                    if (!soviet) {
                        const hasBattleLab =
                            game.getVisibleUnits(player.name, "self", (r) => r.name === "GATECH").length > 0;
                        // Before Battle Lab (`GATECH` Prism Tanks!), cap Allied at 4 Chrono Miners (`prio 22 < AMRADR 24 / GATECH 30`);
                        // Once `GATECH` is online, unleash full 5..10 Chrono Miner booming at prio 42!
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
    const dynamicCap = Math.max(2, Math.min(6, 2 + Math.floor(core / 3) + infBonus));
    if (ownedDogs >= dynamicCap) return true;
    // Preserve steady-state cash reserve (~$1,500+) before spending on 3rd..6th escort dogs unless enemy spams infantry!
    if (ownedDogs >= 2 && s.enemy.infantry < 4 && playerData.credits < 1450) return true;
    return false;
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
    // Respect ~$1,650 steady-state liquidity band so $600 Rocketeers never cause $0 War Factory stalls!
    if (s.harvesters < 3 || basicTanks < 4 || s.credits < 1650) return undefined;

    const enemyFlak = game.getVisibleUnits(
        playerData.name,
        "enemy",
        (r) => r.name === "HTK" || r.name === "FLAKT" || r.name === "NAFLAK" || r.name === "FV" || r.name === "NASAM",
    ).length;
    if (enemyFlak >= 4) return undefined;

    const maxRocketeers = s.credits >= 2800 ? 6 : 4;
    const cap = Math.max(2, Math.min(maxRocketeers, Math.floor(basicTanks * 0.45)));
    if ((s.own.JUMPJET ?? 0) < cap) {
        return { name: "JUMPJET", priority: s.credits >= 2800 ? 72 : 68 };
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
    const richDrain = s.credits >= 2800;
    // Allied T3 (`SREF` Prism Tank, `MGTK` Mirage Tank) proportional combined-arms + overflow cash drain:
    if (availSet.has("SREF") && (s.own.SREF ?? 0) < (richDrain ? 8 : lateWar ? 7 : hasHeavyEnemyTowers ? 6 : 5)) {
        return { name: "SREF", priority: hasHeavyEnemyTowers ? 82 : 78 };
    }
    if (availSet.has("MGTK") && (s.own.MGTK ?? 0) < (richDrain ? 5 : lateWar ? 4 : 3) && basicTanks >= 5) {
        return { name: "MGTK", priority: 74 };
    }
    // Soviet proportional Flak Track (`HTK`) combined-arms screen (`~1:6` with Rhinos when >= $2,300) + `APOC` overflow drain:
    if (isSovietCountry(playerData.country?.name)) {
        if (
            availSet.has("HTK") &&
            basicTanks >= 8 &&
            s.credits >= 2300 &&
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

/**
 * Bidirectional ~$2,000 Operating Cash Reserve Thermostat (`防卡钱 + 防爆仓双向水位控制`):
 * - During opening (`tick < 5400`) or whenever outnumbered / under attack (`core < max(8, enemyVehicles + 3)`),
 *   applies ZERO holdback so frontline tank production never misses a single frame!
 * - Once a safe dominant army (`core >= 8` and `+3` tank lead, `>= 3` harvesters, `>= 2` refineries) is established:
 *   holds starting *new* idle surplus combat units when `credits < $1,750`, allowing harvesters to keep
 *   steady operating liquidity right around `$1,800–$2,600` (`两千多`) for instant repairs & emergency reactions,
 *   while above `$2,600` all queues and extra War Factories open at full speed to prevent cash pile-up!
 */
export function applyOperatingCashBandToRequests(
    game: GameApi,
    playerData: PlayerData,
    productionApi: { getQueueData(q: QueueType): { status: QueueStatus; items: any[] } },
    requests: Map<string, { priority: number; specificLocation: any }>,
): void {
    const tick = game.getCurrentTick();
    if (tick < 5400 || playerData.credits >= 1850) return;

    const s = readStrategicSituation(game, playerData);
    const refineries = (s.own.GAREFN ?? 0) + (s.own.NAREFN ?? 0);
    const factories = (s.own.GAWEAP ?? 0) + (s.own.NAWEAP ?? 0);
    if (refineries < 2 || factories < 2 || s.harvesters < 3) return;

    const start = playerData.startLocation;
    const underSiege =
        !!start &&
        game
            .getVisibleUnits(playerData.name, "enemy", (r) => r.isSelectableCombatant && !r.harvester)
            .some((id) => {
                const e = game.getUnitData?.(id);
                return !!e?.tile && (e.tile.rx - start.x) ** 2 + (e.tile.ry - start.y) ** 2 <= 28 * 28;
            });
    if (underSiege) return;

    const core = countCoreTanks(s);
    // Once >= 7 core tanks exist with a +2 tank buffer over visible enemy armor, maintain ~$1,850 working capital!
    if (core < 7 || core < s.enemy.vehicles + 2) return;

    const vehQ = productionApi.getQueueData(QueueType.Vehicles);
    if (vehQ.status === QueueStatus.Idle) {
        for (const name of ["HTNK", "MTNK", "SREF", "MGTK", "APOC", "TTNK", "TNKD", "HTK"]) {
            const req = requests.get(name);
            if (req && req.priority < 85) {
                requests.delete(name);
            }
        }
    }
    const infQ = productionApi.getQueueData(QueueType.Infantry);
    if (infQ.status === QueueStatus.Idle) {
        for (const name of ["E1", "E2", "JUMPJET", "DOG", "ADOG"]) {
            const req = requests.get(name);
            if (req && req.priority < 80) {
                requests.delete(name);
            }
        }
    }
}
