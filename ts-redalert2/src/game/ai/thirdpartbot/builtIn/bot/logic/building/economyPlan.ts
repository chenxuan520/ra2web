import { sp } from "../../strategy/params";
import { GameApi, ObjectType, PlayerData, TechnoRules, UnitData } from "../../../game-api";
import { countCoreTanks, readStrategicSituation } from "../../strategy/nationalComposition";
import { isSovietCountry } from "../../strategy/basicInfantryBudget";
import { getOpeningAirBudget } from "../../strategy/openingAirBudget";
import { evaluateOpponentDoctrine } from "../common/opponentDoctrine";
import { getEnemyMovementSummary } from "../common/enemyIntel";
import { getBrutalMidLateRadarPriority, getBrutalThirdRefineryBoost, getLateWarFloatingFactoryPriority, getProactivePowerPriority, isConfirmedPassiveOpponent, shouldDeferTechForPassiveBoom, getBunkerDownDefensePriority } from "./brutalEconomyBoost";

const lastDefenseBuiltTick = new WeakMap<GameApi, Map<string, number>>();

/** Same-faction razor race (`势均力敌时不眨眼`): optional structures queued before the mining
 * lines carry the economy are measured as tanks missing from the mirror clash. */
export function isMirrorRace(game: GameApi, player: PlayerData): boolean {
    const soviet = isSovietCountry(player.country?.name);
    return !!game.getPlayers?.()?.some(name => name !== player.name &&
        !game.areAlliedPlayers(player.name, name) && isSovietCountry(game.getPlayerData(name).country?.name) === soviet);
}

/** Fund income before duplicating production capacity that the miners cannot supply. */
export function getEconomyBuildingPriority(game: GameApi, player: PlayerData, rules: TechnoRules, committed: boolean): number | undefined {
    const s = readStrategicSituation(game, player);
    const refineries = (s.own.GAREFN ?? 0) + (s.own.NAREFN ?? 0);
    const factories = (s.own.GAWEAP ?? 0) + (s.own.NAWEAP ?? 0);
    const count = s.own[rules.name] ?? 0;
    const powerPriority = getProactivePowerPriority(game, player, rules, refineries, factories);
    if (powerPriority !== undefined) return powerPriority;
    if (!committed && shouldDeferTechForPassiveBoom(game, player, rules, refineries, factories)) return 0;
    if (rules.refinery) {
        if (!refineries) return sp(game, player.name, 'economy.firstRefineryPriority');
        if (refineries === 1) {
            if (!committed) {
                const intruders = game.getVisibleUnits(player.name, "enemy", option => option.isSelectableCombatant)
                    .map(id => game.getUnitData(id)).filter(unit => unit &&
                        (unit.tile.rx - player.startLocation.x) ** 2 + (unit.tile.ry - player.startLocation.y) ** 2 <= sp(game, player.name, 'economy.secondRefineryIntruderRadius') ** 2);
                if (intruders.length >= sp(game, player.name, 'economy.secondRefineryIntruderCount') && s.credits < sp(game, player.name, 'economy.secondRefineryIntruderCreditsBelow')) return 0;
            }
            const earlyIncome = !committed && factories > 0 && s.harvesters > 0 &&
                sp(game, player.name, 'economy.enableEarlyIncomeRefinery') === 1 && (rules.freeUnit === "HARV" || rules.freeUnit === "CMIN") &&
                (game.mapApi.getAllTilesResourceData?.().some(resource => game.mapApi.isVisibleTile(resource.tile, player.name) && (resource.ore > 0 || resource.gems > 0)) ?? false);
            const core = (s.own.MTNK ?? 0) + (s.own.HTNK ?? 0);
            const canExpand = (s.harvesters >= sp(game, player.name, 'economy.secondRefineryMinHarvesters') && (s.credits >= sp(game, player.name, 'economy.secondRefineryCredits') || core >= sp(game, player.name, 'economy.secondRefineryCoreArmor'))) ||
                (s.harvesters === 1 && factories > 0 && core >= 1 && s.credits >= rules.cost + sp(game, player.name, 'economy.secondRefineryCostMargin') &&
                    (rules.freeUnit === "HARV" || rules.freeUnit === "CMIN")) || earlyIncome;
            return (committed || (factories > 0 && canExpand) ||
                (!factories && (s.own.JUMPJET ?? 0) >= 2 && getOpeningAirBudget(game, player) === 2)) ? sp(game, player.name, earlyIncome ? 'economy.secondMinerPriority' : 'economy.firstRefineryPriority') : 0;
        }
        if (!committed && player.startLocation) {
            const intruders = game.getVisibleUnits(player.name, "enemy", option => option.isSelectableCombatant && !option.harvester)
                .map(id => game.getUnitData?.(id)).filter(unit => unit &&
                    (unit.tile.rx - player.startLocation.x) ** 2 + (unit.tile.ry - player.startLocation.y) ** 2 <= sp(game, player.name, 'economy.secondRefineryIntruderRadius') ** 2);
            if (intruders.length >= sp(game, player.name, 'economy.secondRefineryIntruderCount')) return 0;
        }
        const curArmor = (s.own.MTNK ?? 0) + (s.own.HTNK ?? 0) + (s.own.MGTK ?? 0) + (s.own.APOC ?? 0) + (s.own.SREF ?? 0);
        // Mirror race: a third refinery before miners carry the feed costs the clash; queued/comitted work and
        // economies already past the valve keep streaming.
        if (!committed && isMirrorRace(game, player) &&
            s.harvesters < sp(game, player.name, 'economy.fourthMinerPreviousCount') + 1) return 0;
        const thirdRefBoost = getBrutalThirdRefineryBoost(game, refineries, factories, s.harvesters, curArmor, s.credits, committed, player);
        if (thirdRefBoost !== undefined) return thirdRefBoost;
        const passiveRefineryBoom = isConfirmedPassiveOpponent(game, player) && s.harvesters >= refineries;
        return refineries < sp(game, player.name, 'economy.maxRefineries') && (passiveRefineryBoom || s.harvesters >= refineries * sp(game, player.name, 'economy.harvestersPerRefinery')) ? sp(game, player.name, 'economy.extraRefineryPriority') : 0;
    }
    if (rules.name === "GAPILE" || rules.name === "NAHAND") return count ? 0 : sp(game, player.name, 'economy.barracksPriority');
    if ((rules.name === "GAAIRC" || rules.name === "AMRADR") && refineries && !count && !factories) {
        const allied = ["Americans", "Alliance", "French", "Germans", "British"].includes(s.country);
        // Nearby public starts need a funded ground production chain first.
        // Keep an already started radar, including after losing a factory.
        const groundFirst = allied && getOpeningAirBudget(game, player) > 2;
        return committed || !groundFirst ? sp(game, player.name, 'economy.openingAlliedRadarPriority') : 0;
    }
    const armor = (s.own.MTNK ?? 0) + (s.own.HTNK ?? 0) + (s.own.MGTK ?? 0) + (s.own.APOC ?? 0) + (s.own.SREF ?? 0);
    const midLateRadar = getBrutalMidLateRadarPriority(game, player, rules.name, count, refineries, factories, s.harvesters, armor, s.credits, committed);
    if (midLateRadar !== undefined) return midLateRadar;
    if (rules.name === "NARADR") {
        if (s.country === "Russians" && (refineries < sp(game, player.name, 'economy.russianRadarMinRefineries') || armor < sp(game, player.name, 'economy.russianRadarMinArmor') || s.credits < sp(game, player.name, 'economy.russianRadarMinCredits'))) return 0;
        if (!count && s.harvesters >= sp(game, player.name, 'economy.radarMinHarvesters') && armor >= sp(game, player.name, 'economy.radarMinArmor')) return sp(game, player.name, 'economy.radarPriority');
    }
    if (rules.name === "NATECH" && !count && s.harvesters >= sp(game, player.name, 'economy.techMinHarvesters') && armor >= sp(game, player.name, 'economy.techMinArmor')) return sp(game, player.name, 'economy.techPriority');
    // Preserve the priority of an existing project. New Allied labs go through strategic investment admission.
    if (rules.name === "GATECH" && committed && !count && s.harvesters >= sp(game, player.name, 'economy.techMinHarvesters') && armor >= sp(game, player.name, 'economy.techMinArmor')) return sp(game, player.name, 'economy.techPriority');
    if (rules.name === "GADEPT" || rules.name === "NADEPT") {
        if (isMirrorRace(game, player) && s.harvesters < sp(game, player.name, 'economy.fourthMinerPreviousCount') + 1) return 0;
        return s.credits >= sp(game, player.name, 'economy.depotMinCredits') && armor >= sp(game, player.name, 'economy.depotMinArmor') ? 1 : 0;
    }
    if (["GAAIRC", "AMRADR", "NARADR"].includes(rules.name) &&
        (!factories || s.harvesters < sp(game, player.name, 'economy.radarIncomeFloor') || (s.harvesters < sp(game, player.name, 'economy.radarMinHarvesters') && armor < sp(game, player.name, 'economy.radarMinArmor')))) return 0;
    if (rules.name === "GAPILL" || rules.name === "NALASR") {
        const currentTick = game.getCurrentTick();
        let playerCooldowns = lastDefenseBuiltTick.get(game);
        if (!playerCooldowns) {
            playerCooldowns = new Map();
            lastDefenseBuiltTick.set(game, playerCooldowns);
        }
        const lastTick = playerCooldowns.get(player.name) ?? -Infinity;
        if (currentTick < lastTick) playerCooldowns.set(player.name, -Infinity); // game reset
        if (currentTick - (playerCooldowns.get(player.name) ?? -Infinity) < sp(game, player.name, 'economy.defenseCooldownTicks')) return 0;

        // Spider-at-the-dump doctrine (`矿场倒矿附近插哨戒炮`): Soviet miners die to enemy spiders at
        // $1400 a latch while a $500 sentry denies it — bypass the defense reserve for SOVIET dumps
        // only (allied razor rushes are priced per-tank and measured: the window must not move).
        if (isSovietCountry(player.country?.name)) {
            const enemyDroneAlive = game.getVisibleUnits(player.name, "enemy", r => r.name === "DRON" || r.name === "TERROR").length > 0;
            const infected = game.getVisibleUnits(player.name, "self", r => r.refinery || r.harvester)
                .map(id => (game.getUnitData?.(id) ?? game.getGameObjectData?.(id)) as UnitData)
                .some(u => !!u && u.hasActiveParasite === true);
            if ((enemyDroneAlive || infected) && count < sp(game, player.name, 'economy.defenseMaxCount')) {
                if (committed) playerCooldowns.set(player.name, currentTick);
                return sp(game, player.name, 'economy.defensePriority');
            }
        }

        if (count >= sp(game, player.name, 'economy.defenseMaxCount') || s.credits < sp(game, player.name, 'economy.defenseMinCredits')) return 0;

        const anchors = game.getVisibleUnits(player.name, "self", r =>
            r.constructionYard || r.refinery || r.weaponsFactory)
            .map(id => (game.getUnitData?.(id) ?? game.getGameObjectData?.(id)) as UnitData).filter((u): u is UnitData => !!u);
        const start = player.startLocation;
        const intruders = game.getVisibleUnits(player.name, "enemy", option => option.isSelectableCombatant && !option.harvester)
            .map(id => (game.getUnitData?.(id) ?? game.getGameObjectData?.(id)) as UnitData).filter(unit => unit && (
                (unit.tile.rx - start.x) ** 2 + (unit.tile.ry - start.y) ** 2 <= sp(game, player.name, 'economy.defenseStartRadius') ** 2 ||
                anchors.some(a => (unit.tile.rx - a.tile.rx) ** 2 + (unit.tile.ry - a.tile.ry) ** 2 <= sp(game, player.name, 'economy.defenseAnchorRadius') ** 2)
            ));
        const hasVehicleIntruder = intruders.some(u => (u.type as any) === ObjectType.Vehicle);
        const bunkerDown = intruders.length >= 1 && hasVehicleIntruder && game.getPlayers
            ? getBunkerDownDefensePriority(game, player, countCoreTanks(s), count, s.credits, currentTick, committed)
            : undefined;
        if (bunkerDown !== undefined) return bunkerDown;
        // Only build defensively when enemy combatants are actively invading the base!
        if (intruders.length >= sp(game, player.name, 'economy.defenseInfantryIntruders') || (intruders.length >= 1 && hasVehicleIntruder)) {
            if (committed) playerCooldowns.set(player.name, currentTick);
            return sp(game, player.name, 'economy.defensePriority');
        }
        return 0;
    }
    if (rules.name === "TESLA" || rules.name === "ATESLA") {
        // High-tech static defenses cost $1500 and drain huge power.
        // Only the measured doctrine intercept keeps it from being free armor (`敌多一台, 光棱来兜`).
        const powerMargin = (player.power?.total ?? 0) - (player.power?.drain ?? 0);
        if (player.power?.isLowPower || count >= sp(game, player.name, 'economy.teslaMaxCount')) return 0;
        const start = player.startLocation;
        const intruders = game.getVisibleUnits(player.name, "enemy", option => option.isSelectableCombatant && !option.harvester)
            .map(id => (game.getUnitData?.(id) ?? game.getGameObjectData?.(id)) as UnitData).filter(unit => unit &&
                (unit.tile.rx - start.x) ** 2 + (unit.tile.ry - start.y) ** 2 <= sp(game, player.name, 'economy.teslaRadius') ** 2);
        const hasVehicleIntruder = intruders.some(u => (u.type as any) === ObjectType.Vehicle);
        // Allied-vs-Soviet prism line (`敌多一台, 光棱来兜`): since 灰熊压不过犀牛, the tower fights
        // from behind the wall where rhino range advantage dies before it opens — trigger it when
        // enemy armor is rolling toward us, radar is up, and our own armor is still a line.
        const enemyArmorKnown = evaluateOpponentDoctrine(game, player.name).enemyTankCount;
        const enemyAdvance = !!start && !!game.getPlayers &&
            ((): boolean => {
                const ball = getEnemyMovementSummary(game, player.name).mainArmy;
                return !!ball && ball.count >= 2 && ball.projectedPos.distanceTo(start) <= sp(game, player.name, 'pressure.armyApproachRadius');
            })();
        if (rules.name === "ATESLA" && !isSovietCountry(player.country?.name) && !isMirrorRace(game, player) &&
            ((s.own.AMRADR ?? 0) + (s.own.GAAIRC ?? 0) + (s.own.GASPYSAT ?? 0)) > 0 &&
            enemyArmorKnown >= armor + 1 &&
            armor >= sp(game, player.name, 'economy.thirdMinerDualRefineryCoreCount') &&
            s.credits >= sp(game, player.name, 'economy.defenseMinCredits') &&
            enemyAdvance) {
            return sp(game, player.name, 'economy.teslaPriority');
        }
        if (powerMargin < sp(game, player.name, 'economy.teslaMinPowerMargin')) return 0;
        if (hasVehicleIntruder && s.credits >= sp(game, player.name, 'economy.teslaMinCredits') && armor >= sp(game, player.name, 'economy.teslaMinArmor')) {
            return sp(game, player.name, 'economy.teslaPriority');
        }
        return 0;
    }
    if (rules.name === "GAWEAP" || rules.name === "NAWEAP") {
        if (!factories) {
            if (!refineries) return committed ? (rules.name === "NAWEAP" ? sp(game, player.name, 'economy.firstFactoryPrioritySoviet') : sp(game, player.name, 'economy.firstFactoryPriorityAllied')) : 0;
            if (sp(game, player.name, 'assault.tankOpening') === 1 && s.harvesters > 0 && game.getCurrentTick() < sp(game, player.name, 'assault.tankOpeningUntil'))
                return sp(game, player.name, 'assault.tankOpeningFactoryPriority');
            return rules.name === "NAWEAP" ? sp(game, player.name, 'economy.firstFactoryPrioritySoviet') : sp(game, player.name, 'economy.firstFactoryPriorityAllied');
        }
        // Mirror race valve: a second war factory before the mining lines carry the feed is a tank
        // missing from the clash (measured big-map A:A autopsy: second factory queued at 2 miners
        // never returns in time). Committed work and economies past the valve keep streaming.
        if (!committed && isMirrorRace(game, player) &&
            s.harvesters < sp(game, player.name, 'economy.fourthMinerPreviousCount') + 1) return 0;
        const lateFloatPrio = getLateWarFloatingFactoryPriority(game, factories, refineries, s.harvesters, s.credits);
        if (lateFloatPrio !== undefined) return lateFloatPrio;
        if (factories === 1) {
            const hasIncomeForDual = (refineries >= sp(game, player.name, 'economy.secondFactoryMinRefineries') && s.harvesters >= sp(game, player.name, 'economy.secondFactoryMinHarvesters') && (s.credits >= sp(game, player.name, 'economy.secondFactoryMinCredits') || armor >= sp(game, player.name, 'economy.secondFactoryMinArmor'))) || s.harvesters >= sp(game, player.name, 'economy.secondFactoryHarvesterOverride');
            return (committed || hasIncomeForDual) ? sp(game, player.name, 'economy.extraFactoryPriority') : 0;
        }
        return factories < sp(game, player.name, 'economy.maxFactories') && s.harvesters >= sp(game, player.name, 'production.extraFactoryHarvesterFloor') + (factories - 1) * sp(game, player.name, 'production.extraFactoryHarvesterFactor') ? sp(game, player.name, 'economy.extraFactoryPriority') : 0;
    }
    return undefined;
}
